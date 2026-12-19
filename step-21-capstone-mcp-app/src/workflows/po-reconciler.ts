import { createHash } from "node:crypto";
import { enqueueSemanticOutboxEvent, type DbClient as Client } from "../db/governance";
import { getCompanySettingsForTenant } from "../db/settings";
import { businessDateInTimezone } from "../domain/money-and-time";

export interface PurchaseOrderWorkflowParams {
  orgId: string;
  purchaseOrderId: string;
  triggeredByUserId: string;
}

export type PoLifecycleSnapshot = {
  status: string;
  supplierId: string;
  expectedDeliveryDate: string | null;
  version: number;
};

export function poWorkflowInstanceId(orgId: string, purchaseOrderId: string): string {
  return "po-" + createHash("sha256").update(JSON.stringify([orgId, purchaseOrderId])).digest("hex");
}

/**
 * Authoritative PostgreSQL state reconciliation for a purchase order lifecycle.
 * Safe to invoke from PurchaseOrderWorkflow steps, scheduled recovery, or unit tests.
 */
export async function reconcilePoWorkflowStep(
  client: Client,
  orgId: string,
  purchaseOrderId: string,
  now = new Date()
): Promise<{
  action: "await_approval" | "await_delivery" | "overdue_alerted" | "terminal";
  snapshot: PoLifecycleSnapshot | null;
}> {
  const poRes = await client.query<{
    status: string;
    supplier_id: string;
    expected_delivery_date: string | null;
    version: number;
    supplier_name: string;
  }>(
    `SELECT po.status, po.supplier_id, po.expected_delivery_date::text, po.version, s.name AS supplier_name
     FROM public.purchase_orders po
     JOIN public.suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
     WHERE po.org_id = $1 AND po.id = $2`,
    [orgId, purchaseOrderId]
  );
  const po = poRes.rows[0];
  if (!po) {
    return { action: "terminal", snapshot: null };
  }

  // Calendar dates must not shift with the database client timezone.
  const expectedDate = po.expected_delivery_date;

  const snapshot: PoLifecycleSnapshot = {
    status: po.status,
    supplierId: po.supplier_id,
    expectedDeliveryDate: expectedDate,
    version: po.version,
  };

  if (
    po.status === "received" ||
    po.status === "rejected" ||
    po.status === "cancelled" ||
    po.status === "partially_received_cancelled"
  ) {
    await client.query(
      `INSERT INTO public.workflow_dispatch_state (org_id, workflow_type, entity_id, workflow_instance_id, status, updated_at)
       VALUES ($1, 'purchase_order', $2, $3, 'completed', now())
       ON CONFLICT (org_id, workflow_type, entity_id) DO UPDATE SET
         workflow_instance_id = EXCLUDED.workflow_instance_id,
         status = 'completed',
         updated_at = now()`,
      [orgId, purchaseOrderId, poWorkflowInstanceId(orgId, purchaseOrderId)]
    );
    return { action: "terminal", snapshot };
  }

  if (po.status === "draft" || po.status === "pending_approval" || po.status === "approved") {
    return { action: "await_approval", snapshot };
  }

  const settings = await getCompanySettingsForTenant(client, { orgId });
  const businessDate = businessDateInTimezone(now, settings.timezone);
  if (expectedDate && expectedDate < businessDate) {
    const outRes = await client.query<{ rem: string | number }>(
      `SELECT COALESCE(SUM(ordered_base_qty - received_accepted_base_qty - received_damaged_base_qty - cancelled_base_qty), 0) AS rem
       FROM public.purchase_order_lines
       WHERE org_id = $1 AND purchase_order_id = $2`,
      [orgId, purchaseOrderId]
    );
    const outstandingBaseQty = Math.max(1, Number(outRes.rows[0]?.rem ?? 1));
    await enqueueSemanticOutboxEvent(
      client,
      orgId,
      "delivery.overdue",
      purchaseOrderId,
      `overdue:${purchaseOrderId}:${businessDate}`,
      {
        purchaseOrderId,
        supplierId: po.supplier_id,
        supplierName: po.supplier_name,
        expectedDeliveryDate: expectedDate,
        outstandingBaseQty,
        detectedAt: now.toISOString(),
      }
    );
    return { action: "overdue_alerted", snapshot };
  }

  return { action: "await_delivery", snapshot };
}
