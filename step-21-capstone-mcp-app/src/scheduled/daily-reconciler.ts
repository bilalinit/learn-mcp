import { z } from "zod";
import { tenantEnvelopeSchema } from "../queues/types";
import { dispatchPoChanges } from "../workflows/dispatch";
import type { AuthEnv } from "../auth/auth";
import type { TenantContext } from "../auth/tenant";
import { enqueueSemanticOutboxEvent } from "../db/governance";
import { forSharedTenant } from "../db/router";
import { getCompanySettingsForTenant } from "../db/settings";
import { toFiniteInt } from "../db/format";
import { computeStockSummary } from "../domain/inventory-calc";
import { businessDateInTimezone } from "../domain/money-and-time";
import { EVENT_HINT_PAGE_SIZE, flushEventHints } from "../events/outbox-publisher";
import { reconcilePoWorkflowStep } from "../workflows/po-reconciler";

const continuation = z.discriminatedUnion("kind", [
  z.strictObject({kind:z.literal("daily-companies"), after:z.string(), time:z.number().int()}),
  z.strictObject({
    kind:z.literal("daily-tenant"), tenantEnvelope:tenantEnvelopeSchema, time:z.number().int(),
    product:z.string(), po:z.string(), page:z.number().int().min(0).max(128),
  }),
]);

type DailyJob = Extract<z.infer<typeof continuation>,{kind:"daily-tenant"}>;

export async function enqueueCompanies(env: AuthEnv, time: number, after = "") {
  if (!env.EVENTS_QUEUE) throw new Error("Missing reconciliation queue");
  const {results} = await env.DB.prepare("SELECT id FROM organization WHERE id>? ORDER BY id LIMIT 25")
    .bind(after).all<{id:string}>();
  if (results.length) {
    await env.EVENTS_QUEUE.sendBatch(results.map(({id}) => ({body:{
      kind:"daily-tenant",time,product:"",po:"",page:0,
      tenantEnvelope:{orgId:id,userId:"system_reconciler",requestId:"daily_"+time},
    }})));
  }
  if (results.length === 25) {
    await env.EVENTS_QUEUE.send({kind:"daily-companies",time,after:results[24]!.id});
  }
}

export async function processDailyMessage(env: AuthEnv, message: Message<unknown>, dlq: boolean) {
  const parsed = continuation.safeParse(message.body);
  if (!parsed.success) return false;
  const job = parsed.data;
  if (dlq) {
    console.error(JSON.stringify({action:"reconciliation_dead_letter",kind:job.kind,time:job.time}));
    message.ack();
    return true;
  }
  try {
    if (job.kind === "daily-companies") await enqueueCompanies(env,job.time,job.after);
    else {
      if (job.tenantEnvelope.userId !== "system_reconciler") throw new Error("Invalid service identity");
      const org = await env.DB.prepare("SELECT id FROM organization WHERE id=?").bind(job.tenantEnvelope.orgId).first();
      if (org) await runDailyWarehouseReconciliation(env,{now:new Date(job.time),job});
    }
    message.ack();
  } catch {
    console.error(JSON.stringify({action:"reconciliation_retry",kind:job.kind,time:job.time}));
    message.retry();
  }
  return true;
}

export interface DailyReconciliationSummary {
  companiesScanned: number;
  overdueAlertsEnqueued: number;
  shortageAlertsEnqueued: number;
  outboxPublished: number;
}

/**
 * Daily warehouse reconciliation (08:00 Asia/Karachi / 03:00 UTC).
 * Bounded per run, tenant-scoped via D1 org enumeration + PostgreSQL RLS,
 * never creates artificial stock movements for expired lots, and uses semantic
 * dedupe keys to avoid duplicate alert storms.
 */
export async function runDailyWarehouseReconciliation(
  env: Pick<AuthEnv, "DB" | "HYPERDRIVE" | "EVENTS_QUEUE" | "TENANT_SETTINGS" | "PURCHASE_ORDER_WORKFLOW">,
  options: { maxCompanies?: number; now?: Date; job?: DailyJob } = {}
): Promise<DailyReconciliationSummary> {
  const maxCompanies = options.maxCompanies ?? 25;
  const now = options.now ?? new Date();
  const job = options.job;
  const cursorStore = job ? undefined : env.TENANT_SETTINGS;
  const lastOrg = await cursorStore?.get("scheduler:org_cursor") ?? "";
  const orgRes = job ? {results:[{id:job.tenantEnvelope.orgId}]} : await env.DB.prepare(
    `SELECT id FROM organization ORDER BY CASE WHEN id > ?2 THEN 0 ELSE 1 END, id LIMIT ?1`
  )
    .bind(Math.max(1, Math.min(25,maxCompanies)),lastOrg)
    .all<{ id: string }>();

  const bindings = env;
  let companiesScanned = 0;
  let overdueAlertsEnqueued = 0;
  let shortageAlertsEnqueued = 0;
  let outboxPublished = 0;

  for (const org of orgRes.results) {
    companiesScanned += 1;
    const tenantScope = { orgId: org.id, dbBindingName: "HYPERDRIVE" as const };

    try {
      const cursorKey = `org:${org.id}:reconciliation_cursor`;
      const cursors = job ?? await cursorStore?.get<{po:string;product:string}>(cursorKey,"json");
      const page = await forSharedTenant(bindings, tenantScope, async (client) => {
        const settings = await getCompanySettingsForTenant(client, tenantScope);
        const businessDate = businessDateInTimezone(now, settings.timezone);

        // 1. Overdue PO reconciliation (bounded five POs)
        const poRes = await client.query<{ id: string }>(
          `SELECT id FROM public.purchase_orders
           WHERE org_id = $1 AND status IN ('placed', 'partially_received')
             AND expected_delivery_date IS NOT NULL
             AND expected_delivery_date < $2::date
           AND id > $3 ORDER BY id LIMIT 5`,
          [org.id, businessDate,cursors?.po ?? ""]
        );
        for (const po of poRes.rows) {
          const res = await reconcilePoWorkflowStep(client, org.id, po.id, now);
          if (res.action === "overdue_alerted") {
            overdueAlertsEnqueued += 1;
          }
        }

        // 2. Shortage detection (no artificial stock movements on expiry)
        const prodRes = await client.query<{
          id: string;
          sku: string;
          name: string;
          reorder_min_base_qty: string | number;
        }>(
          `SELECT id, sku, name, reorder_min_base_qty FROM public.products
           WHERE org_id = $1 AND is_active = true
           AND id > $2 ORDER BY id LIMIT 50`,
          [org.id,cursors?.product ?? ""]
        );
        const productIds = prodRes.rows.map(row => row.id);
        const lotRes = await client.query<{
          id: string;
          product_id: string;
          supplier_id: string | null;
          supplier_batch_no: string;
          expiry_date: string | null;
          received_at: string | Date;
          physical_base_qty: string | number;
          quarantined_base_qty: string | number;
          version: number;
        }>(
          `SELECT id, product_id, supplier_id, supplier_batch_no, expiry_date::text, received_at,
                  physical_base_qty, quarantined_base_qty, version
           FROM public.inventory_lots
           WHERE org_id = $1 AND product_id=ANY($2::text[]) AND physical_base_qty > 0`,
          [org.id,productIds]
        );
        const resvRes = await client.query<{ product_id: string; reserved: string | number }>(
          `SELECT product_id, COALESCE(SUM(requested_base_qty - fulfilled_base_qty), 0) AS reserved
           FROM public.reservations
           WHERE org_id = $1 AND product_id=ANY($2::text[]) AND status IN ('open', 'partially_fulfilled')
           GROUP BY product_id`,
          [org.id,productIds]
        );
        const reservedByProd = new Map(
          resvRes.rows.map((r) => [r.product_id, toFiniteInt(r.reserved, "reserved")])
        );
        const lotsByProd = new Map<string, typeof lotRes.rows>();
        for (const l of lotRes.rows) {
          const arr = lotsByProd.get(l.product_id) ?? [];
          arr.push(l);
          lotsByProd.set(l.product_id, arr);
        }

        for (const p of prodRes.rows) {
          const lots = (lotsByProd.get(p.id) ?? []).map((l) => ({
            id: l.id,
            productId: l.product_id,
            supplierId: l.supplier_id,
            supplierBatchNo: l.supplier_batch_no,
            version: l.version,
            expiryDate: l.expiry_date,
            receivedAt:
              l.received_at instanceof Date ? l.received_at.toISOString() : String(l.received_at),
            physicalBaseQty: toFiniteInt(l.physical_base_qty, "physical_base_qty"),
            quarantinedBaseQty: toFiniteInt(l.quarantined_base_qty, "quarantined_base_qty"),
          }));
          const sum = computeStockSummary(lots, reservedByProd.get(p.id) ?? 0, businessDate);
          const minQty = toFiniteInt(p.reorder_min_base_qty, "reorder_min_base_qty");
          if (sum.shortageBaseQty > 0 || sum.availableBaseQty <= minQty) {
            const seq = await enqueueSemanticOutboxEvent(
              client,
              org.id,
              "stock.shortage_risk",
              p.id,
              `shortage:${p.id}:${businessDate}`,
              {
                productId: p.id,
                sku: p.sku,
                productName: p.name,
                availableBaseQty: sum.availableBaseQty,
                reservedBaseQty: sum.reservedBaseQty,
                shortageBaseQty: sum.shortageBaseQty,
                reorderMinimumBaseQty: minQty,
                detectedAt: now.toISOString(),
              }
            );
            if (seq !== null) shortageAlertsEnqueued += 1;
          }
        }

        return {
          more: poRes.rows.length === 5 || productIds.length === 50,
          po: poRes.rows.at(-1)?.id ?? cursors?.po ?? "",
          product: productIds.at(-1) ?? cursors?.product ?? "", businessDate,
        };
      });
      await cursorStore?.put(cursorKey, JSON.stringify({po:page.po,product:page.product}));
      const queueTenant: TenantContext = {
        orgId:org.id, userId:"system_reconciler", authRole:"member", businessRole:"warehouse_staff",
        tier:"shared", dbBindingName:"HYPERDRIVE", requestId:`reconcile_${page.businessDate}`,
        userName:"system_reconciler", companyName:org.id,
      };
      const publication = await flushEventHints(bindings, queueTenant);
      outboxPublished += publication.queued;
      const dispatched = await dispatchPoChanges(bindings,org.id);
      if (job) {
        const more = page.more || publication.claimed === EVENT_HINT_PAGE_SIZE || dispatched === 3;
        console.info(JSON.stringify({action:"reconciliation_page",page:job.page,more,publication,shortageAlertsEnqueued,overdueAlertsEnqueued,outboxPublished}));
        if (more && job.page === 128) {
          console.warn(JSON.stringify({action:"reconciliation_limit",requestId:job.tenantEnvelope.requestId,page:job.page}));
        } else if (more) {
          await env.EVENTS_QUEUE!.send({...job,po:page.po,product:page.product,page:job.page+1});
        }
      }
    } catch (error) {
      if (job) throw error;
      console.error("Tenant reconciliation failed. Pending work remains eligible for retry.");
    }
  }
  const last = orgRes.results.at(-1);
  if (last) await cursorStore?.put("scheduler:org_cursor",last.id);

  return {
    companiesScanned,
    overdueAlertsEnqueued,
    shortageAlertsEnqueued,
    outboxPublished,
  };
}
