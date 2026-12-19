import { type TenantContext } from "../auth/tenant";
import { canViewSupplierPrices } from "../auth/permissions";
import {
  appendApprovalHistory,
  appendBusinessAuditLog,
  enqueueSemanticOutboxEvent,
  executeIdempotentOperation,
  type DbClient as Client,
} from "../db/governance";
import { toFiniteInt } from "../db/format";
import { getCompanySettingsForTenant } from "../db/settings";
import {
  addExactInt,
  assertNonNegativeInt,
  assertPositiveInt,
  businessDateInTimezone,
  isLotExpired,
  multiplyExactInt,
  multiplySignedDeltaInt,
  periodMonthInTimezone,
} from "../domain/money-and-time";
import {
  DomainAuthorizationError,
  DomainConflictError,
  DomainNotFoundError,
  DomainValidationError,
  projectPurchasingRecordForRole,
  requireCapability,
} from "./authz";
import {
  resolvePackConversion,
  validateExpiryInput,
} from "./inventory-service";

export class OverBudgetApprovalRequiredError extends DomainConflictError {
  readonly remainingBudgetPaisa: number;
  readonly purchaseAmountPaisa: number;
  readonly overrunPaisa: number;
  readonly budgetPeriodMonth: string;

  constructor(details: {
    remainingBudgetPaisa: number;
    purchaseAmountPaisa: number;
    overrunPaisa: number;
    budgetPeriodMonth: string;
    contextLabel?: string;
  }) {
    super(
      `Explicit owner over-budget authorization required for ${details.contextLabel ?? "purchase"}: ` +
        `amount ${details.purchaseAmountPaisa} paisa exceeds remaining ${details.budgetPeriodMonth} budget ` +
        `${details.remainingBudgetPaisa} paisa by ${details.overrunPaisa} paisa.`
    );
    this.name = "OverBudgetApprovalRequiredError";
    this.remainingBudgetPaisa = details.remainingBudgetPaisa;
    this.purchaseAmountPaisa = details.purchaseAmountPaisa;
    this.overrunPaisa = details.overrunPaisa;
    this.budgetPeriodMonth = details.budgetPeriodMonth;
  }
}

async function ensureBudgetPeriodLocked(
  client: Client,
  orgId: string,
  periodMonth: string,
  defaultLimitPaisa: number,
  preview = false
): Promise<{ budgetLimitPaisa: number; committedPaisa: number; spentPaisa: number }> {
  // Serialize a missing period without creating a row during confirmation.
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [orgId,"budget:"+periodMonth]);
  if (!preview) await client.query(
    `INSERT INTO public.purchasing_budget_periods (org_id, period_month, budget_limit_paisa)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, period_month) DO NOTHING`,
    [orgId, periodMonth, defaultLimitPaisa]
  );
  const res = await client.query<{
    budget_limit_paisa: string | number;
    committed_paisa: string | number;
    spent_paisa: string | number;
  }>(
    `SELECT budget_limit_paisa, committed_paisa, spent_paisa
     FROM public.purchasing_budget_periods
     WHERE org_id = $1 AND period_month = $2
     FOR UPDATE`,
    [orgId, periodMonth]
  );
  const row = res.rows[0];
  if (!row) {
    if (preview) return {budgetLimitPaisa:defaultLimitPaisa, committedPaisa:0, spentPaisa:0};
    throw new DomainConflictError("Budget unavailable.");
  }
  return {
    budgetLimitPaisa: toFiniteInt(row.budget_limit_paisa, "budget_limit_paisa"),
    committedPaisa: toFiniteInt(row.committed_paisa, "committed_paisa"),
    spentPaisa: toFiniteInt(row.spent_paisa, "spent_paisa"),
  };
}

export async function upsertSupplier(
  client: Client,
  tenant: TenantContext,
  input: { id?: string; name: string; defaultLeadTimeDays?: number; phone?: string; notes?: string }
) {
  requireCapability(tenant, "suppliers:write", "create or update suppliers");
  const name = input.name.trim();
  if (!name) throw new DomainValidationError("Supplier name is required.");
  const leadTime = input.defaultLeadTimeDays ?? 7;
  assertNonNegativeInt(leadTime, "defaultLeadTimeDays");
  const id = input.id?.trim() || `sup_${crypto.randomUUID()}`;

  const res = await client.query<{ id: string; name: string; is_established: boolean }>(
    `INSERT INTO public.suppliers (org_id, id, name, default_lead_time_days, phone, notes)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (org_id, id) DO UPDATE SET
       name = EXCLUDED.name,
       default_lead_time_days = EXCLUDED.default_lead_time_days,
       phone = EXCLUDED.phone,
       notes = EXCLUDED.notes,
       version = suppliers.version + 1,
       updated_at = now()
     RETURNING id, name, is_established`,
    [tenant.orgId, id, name, leadTime, input.phone?.trim() ?? "", input.notes?.trim() ?? ""]
  );
  return {
    id: res.rows[0]!.id,
    name: res.rows[0]!.name,
    isEstablished: res.rows[0]!.is_established,
  };
}

export async function approveEstablishedSupplier(
  client: Client,
  tenant: TenantContext,
  input: { supplierId: string; isEstablished: boolean; reason: string }
) {
  requireCapability(tenant, "suppliers:establish", "promote supplier to established status");
  const reason = input.reason.trim();
  if (!reason) throw new DomainValidationError("Reason is required.");

  const res = await client.query<{ id: string; name: string; is_established: boolean; version: number }>(
    `UPDATE public.suppliers
     SET is_established = $1,
         established_by = CASE WHEN $1 THEN $2 ELSE NULL END,
         established_at = CASE WHEN $1 THEN now() ELSE NULL END,
         version = version + 1,
         updated_at = now()
     WHERE org_id = $3 AND id = $4
     RETURNING id, name, is_established, version`,
    [input.isEstablished, tenant.userId, tenant.orgId, input.supplierId]
  );
  const row = res.rows[0];
  if (!row) throw new DomainNotFoundError(`Supplier "${input.supplierId}" not found.`);

  await appendBusinessAuditLog(client, tenant, {
    action: input.isEstablished ? "supplier_established" : "supplier_unestablished",
    entityType: "supplier",
    entityId: row.id,
    reason,
    after: { isEstablished: row.is_established },
  });
  return { id: row.id, name: row.name, isEstablished: row.is_established };
}

async function lockActiveSupplier(client: Client, orgId: string, supplierId: string) {
  const { rows } = await client.query<{ id: string; name: string; is_established: boolean }>(
    `SELECT id, name, is_established FROM public.suppliers
     WHERE org_id = $1 AND id = $2 AND is_active FOR UPDATE`,
    [orgId, supplierId]
  );
  if (!rows[0]) throw new DomainNotFoundError("Active supplier not found.");
  return rows[0];
}

export async function createPurchaseOrderDraft(
  client: Client,
  tenant: TenantContext,
  input: {
    purchaseOrderId?: string;
    expectedVersion?: number;
    supplierId: string;
    expectedDeliveryDate?: string | null;
    lines: Array<{
      poLineId?: string;
      productId: string;
      packIdOrName: string;
      orderedPackQty: number;
      unitPackCostPaisa: number;
    }>;
  }
) {
  requireCapability(tenant, "purchase_orders:create_routine", "create or update purchase order drafts");
  if (input.lines.length === 0) {
    throw new DomainValidationError("Purchase order must contain at least one line.");
  }

  const poId = input.purchaseOrderId?.trim() || `po_${crypto.randomUUID()}`;
  if (input.expectedVersion !== undefined && !input.purchaseOrderId?.trim()) {
    throw new DomainValidationError("An existing purchase order ID is required to edit.");
  }
  const expectedDate = validateExpiryInput(input.expectedDeliveryDate);

  let oldLines: {id:string; product_id:string; pack_id:string; ordered_pack_qty:string; unit_pack_cost_paisa:string}[] = [];
  if (input.purchaseOrderId) {
    const existing = await client.query<{ status: string; version: number }>(
      `SELECT status, version FROM public.purchase_orders WHERE org_id = $1 AND id = $2 FOR UPDATE`,
      [tenant.orgId, poId]
    );
    if (!existing.rows[0] && input.expectedVersion !== undefined) {
      throw new DomainNotFoundError("Purchase order to edit does not exist.");
    }
    if (existing.rows[0]) {
      if (existing.rows[0].version !== input.expectedVersion) {
        throw new DomainConflictError("Stale purchase order. Review the current version and confirm again.");
      }
      if (
        existing.rows[0].status !== "draft" &&
        existing.rows[0].status !== "pending_approval" &&
        existing.rows[0].status !== "approved"
      ) {
        throw new DomainConflictError(`Cannot edit purchase order in status "${existing.rows[0].status}".`);
      }
      const lineRows = await client.query<typeof oldLines[number]>(
        `SELECT id, product_id, pack_id, ordered_pack_qty, unit_pack_cost_paisa FROM public.purchase_order_lines WHERE org_id = $1 AND purchase_order_id = $2 ORDER BY id`,
        [tenant.orgId, poId]
      );
      oldLines = lineRows.rows;
    }
  }

  const supplier = await lockActiveSupplier(client, tenant.orgId, input.supplierId);
  let totalPaisa = 0;
  const preparedLines: Array<{
    id: string;
    productId: string;
    packId: string;
    packName: string;
    multiplier: number;
    orderedPackQty: number;
    orderedBaseQty: number;
    unitPackCostPaisa: number;
    lineTotalPaisa: number;
  }> = [];

  for (const line of input.lines) {
    assertPositiveInt(line.orderedPackQty, "orderedPackQty");
    assertNonNegativeInt(line.unitPackCostPaisa, "unitPackCostPaisa");
    const conv = await resolvePackConversion(
      client,
      tenant.orgId,
      line.productId,
      line.packIdOrName,
      line.orderedPackQty
    );
    const lineTotal = multiplyExactInt(line.orderedPackQty, line.unitPackCostPaisa, "line total");
    totalPaisa = addExactInt(totalPaisa, lineTotal, "purchase order total");
    preparedLines.push({
      id: `pol_${crypto.randomUUID()}`,
      productId: line.productId,
      packId: conv.packId,
      packName: conv.packName,
      multiplier: conv.baseUnitMultiplier,
      orderedPackQty: line.orderedPackQty,
      orderedBaseQty: conv.baseQty,
      unitPackCostPaisa: line.unitPackCostPaisa,
      lineTotalPaisa: lineTotal,
    });
  }

  // Editing an approved/pending PO resets status back to 'draft' (invalidates stale approvals)
  const saved = await client.query(
    `INSERT INTO public.purchase_orders (
       org_id, id, supplier_id, status, supplier_is_established_snapshot, total_paisa,
       expected_delivery_date, created_by
     ) VALUES ($1, $2, $3, 'draft', $4, $5, $6, $7)
     ON CONFLICT (org_id, id) DO UPDATE SET
       supplier_id = EXCLUDED.supplier_id,
       status = 'draft',
       supplier_is_established_snapshot = EXCLUDED.supplier_is_established_snapshot,
       total_paisa = EXCLUDED.total_paisa,
       expected_delivery_date = EXCLUDED.expected_delivery_date,
       requires_owner_approval = false,
       approval_reason = '',
       approved_by = NULL,
       approved_at = NULL,
       placed_business_date = NULL, budget_period_month = NULL,
       version = purchase_orders.version + 1,
       updated_at = now()
     WHERE purchase_orders.version = $8
     RETURNING version`,
    [
      tenant.orgId,
      poId,
      input.supplierId,
      supplier.is_established,
      totalPaisa,
      expectedDate,
      tenant.userId,
      input.expectedVersion ?? null,
    ]
  );

  if (!saved.rowCount) throw new DomainConflictError("Concurrent purchase order change. Review again.");

  if (preparedLines.length < oldLines.length) {
    throw new DomainConflictError(
      "Cannot remove lines from an existing purchase order; cancel the draft and create a new one."
    );
  }

  // Claim explicit identities first, then exact terms, then unambiguous edits.
  // A replacement receives a new key. Existing foreign keys protect history.
  const unused = new Map(oldLines.map(row => [row.id, row]));
  const matched = new Map<number, string>();
  function claim(i: number, id: string) {
    const old = unused.get(id);
    const line = preparedLines[i]!;
    if (!old || old.product_id !== line.productId || old.pack_id !== line.packId) {
      throw new DomainValidationError("poLineId must identify a unique matching product and pack on this order.");
    }
    matched.set(i,id);
    unused.delete(id);
  }
  input.lines.forEach((line,i) => { if (line.poLineId) claim(i,line.poLineId); });
  for (const exact of [true,false]) {
    preparedLines.forEach((line,i) => {
      if (matched.has(i)) return;
      const candidates = [...unused.values()].filter(o =>
        o.product_id === line.productId && o.pack_id === line.packId &&
        (!exact || (Number(o.ordered_pack_qty) === line.orderedPackQty &&
          Number(o.unit_pack_cost_paisa) === line.unitPackCostPaisa)));
      if (!exact && (candidates.length > 1 || (candidates.length && preparedLines.some((other,j) =>
          j !== i && !matched.has(j) && other.productId === line.productId && other.packId === line.packId)))) {
        throw new DomainValidationError("Specify poLineId for ambiguous repeated product and pack edits.");
      }
      if (candidates[0]) claim(i,candidates[0].id);
    });
  }
  const replacements = [...unused.keys()];
  for (const [i,l] of preparedLines.entries()) {
    const existingLineId = matched.get(i) ?? replacements.shift();
    if (existingLineId) {
      await client.query(
        `UPDATE public.purchase_order_lines
         SET product_id = $3,
             pack_id = $4,
             pack_name_snapshot = $5,
             pack_multiplier_snapshot = $6,
             ordered_pack_qty = $7,
             ordered_base_qty = $8,
             unit_pack_cost_paisa = $9,
             line_total_paisa = $10, id = $11
         WHERE org_id = $1 AND id = $2 AND purchase_order_id = $12`,
        [
          tenant.orgId,
          existingLineId,
          l.productId,
          l.packId,
          l.packName,
          l.multiplier,
          l.orderedPackQty,
          l.orderedBaseQty,
          l.unitPackCostPaisa,
          l.lineTotalPaisa,
          matched.get(i) ?? l.id, poId,
        ]
      );
    } else {
      await client.query(
        `INSERT INTO public.purchase_order_lines (
           org_id, id, purchase_order_id, product_id, pack_id,
           pack_name_snapshot, pack_multiplier_snapshot,
           ordered_pack_qty, ordered_base_qty, unit_pack_cost_paisa, line_total_paisa
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          tenant.orgId,
          l.id,
          poId,
          l.productId,
          l.packId,
          l.packName,
          l.multiplier,
          l.orderedPackQty,
          l.orderedBaseQty,
          l.unitPackCostPaisa,
          l.lineTotalPaisa,
        ]
      );
    }
  }

  return projectPurchasingRecordForRole(
    {
      purchaseOrderId: poId,
      version: saved.rows[0].version,
      status: "draft",
      totalPaisa,
      lineCount: preparedLines.length,
    },
    tenant
  );
}

export async function placePurchaseOrder(
  client: Client,
  tenant: TenantContext,
  input: { purchaseOrderId: string; expectedVersion: number; idempotencyKey?: string; placedAt?: Date }
) {
  requireCapability(tenant, "purchase_orders:create_routine", "place purchase orders");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "place_purchase_order",
    args: { purchaseOrderId: input.purchaseOrderId, expectedVersion: input.expectedVersion },
    run: async () => {
      const settings = await getCompanySettingsForTenant(client, tenant);
      const now = input.placedAt ?? new Date();
      const placedDate = businessDateInTimezone(now, settings.timezone);
      const periodMonth = periodMonthInTimezone(now, settings.timezone);

      const poRes = await client.query<{
        id: string;
        supplier_id: string;
        status: string;
        total_paisa: string | number;
        version: number;
      }>(
        `SELECT id, supplier_id, status, total_paisa, version
         FROM public.purchase_orders
         WHERE org_id = $1 AND id = $2
         FOR UPDATE`,
        [tenant.orgId, input.purchaseOrderId]
      );
      const po = poRes.rows[0];
      if (!po) throw new DomainNotFoundError(`Purchase order "${input.purchaseOrderId}" not found.`);
      if (po.version !== input.expectedVersion) {
        throw new DomainConflictError("Stale purchase order. Review the current terms and confirm again.");
      }
      if (po.status !== "draft") {
        throw new DomainConflictError(`Purchase order "${po.id}" cannot be placed from status "${po.status}".`);
      }

      const supplier = await lockActiveSupplier(client, tenant.orgId, po.supplier_id);
      const sameDayExisting = await supplierDay(client, tenant.orgId, po.supplier_id, placedDate, po.id);
      // Receipts and cancellations lock an existing order before its budget.
      const budget = await ensureBudgetPeriodLocked(
        client,
        tenant.orgId,
        periodMonth,
        settings.monthlyBudgetPaisa
      );

      const totalPaisa = toFiniteInt(po.total_paisa, "total_paisa");
      const reasons: string[] = [];
      if (!supplier.is_established) {
        reasons.push("New or unestablished supplier requires owner approval.");
      }
      if (totalPaisa > settings.routinePoLimitPaisa) {
        reasons.push(
          `Order total (${totalPaisa} paisa) exceeds routine limit (${settings.routinePoLimitPaisa} paisa).`
        );
      }
      const dailyTotal = addExactInt(sameDayExisting, totalPaisa, "daily purchases");
      if (dailyTotal > settings.routinePoLimitPaisa) {
        reasons.push(
          `Cumulative same-day supplier total (${dailyTotal} paisa) exceeds routine limit (${settings.routinePoLimitPaisa} paisa).`
        );
      }
      const remainingBudget = addExactInt(budget.budgetLimitPaisa - budget.committedPaisa,-budget.spentPaisa,"remaining budget");
      if (totalPaisa > remainingBudget) {
        reasons.push(
          `Order total (${totalPaisa} paisa) exceeds remaining monthly budget (${remainingBudget} paisa) for ${periodMonth}.`
        );
      }

      await appendBusinessAuditLog(client, tenant, {
        action: reasons.length ? "purchase_order_submitted" : "purchase_order_placed",
        entityType: "purchase_order", entityId: po.id,
        after: { version: po.version + 1, totalPaisa, supplierId: po.supplier_id,
          submittedAt: now.toISOString(), businessDate: placedDate, dailyTotalPaisa:dailyTotal,
          remainingBudgetPaisa:remainingBudget, committed: !reasons.length },
      });
      if (reasons.length > 0) {
        const approvalReason = reasons.join(" ");
        await client.query(
          `UPDATE public.purchase_orders
           SET status = 'pending_approval',
               supplier_is_established_snapshot = $1,
               requires_owner_approval = true,
               approval_reason = $2,
               budget_period_month = $3,
               placed_business_date = $4::date,
               version = version + 1,
               updated_at = now()
           WHERE org_id = $5 AND id = $6`,
          [supplier.is_established, approvalReason, periodMonth, placedDate, tenant.orgId, po.id]
        );

        await enqueueSemanticOutboxEvent(
          client,
          tenant.orgId,
          "po.approval_required",
          po.id,
          `po_approval:${po.id}:v${po.version + 1}`,
          {
            purchaseOrderId: po.id,
            supplierId: supplier.id,
            supplierName: supplier.name,
            totalPaisa,
            reason: approvalReason,
            requestedBy: tenant.userId,
            requestedAt: now.toISOString(),
          }
        );

        return projectPurchasingRecordForRole(
          {
            purchaseOrderId: po.id,
            status: "pending_approval",
            requiresOwnerApproval: true,
            approvalReason,
            totalPaisa,
            submissionDate: placedDate, provisionalPeriod: periodMonth,
          },
          tenant
        );
      }

      // Routine placement succeeds immediately and allocates budget commitment
      await client.query(
        `UPDATE public.purchasing_budget_periods
         SET committed_paisa = committed_paisa + $1, updated_at = now()
         WHERE org_id = $2 AND period_month = $3`,
        [totalPaisa, tenant.orgId, periodMonth]
      );

      await client.query(
        `UPDATE public.purchase_orders
         SET status = 'placed',
             supplier_is_established_snapshot = $1,
             committed_paisa = $2,
             budget_period_month = $3,
             placed_business_date = $4::date,
             placed_at = $5,
             version = version + 1,
             updated_at = now()
         WHERE org_id = $6 AND id = $7`,
        [supplier.is_established, totalPaisa, periodMonth, placedDate, now.toISOString(), tenant.orgId, po.id]
      );

      return projectPurchasingRecordForRole(
        {
          purchaseOrderId: po.id,
          status: "placed",
          requiresOwnerApproval: false,
          totalPaisa,
          committedPaisa: totalPaisa,
          budgetPeriodMonth: periodMonth,
        },
        tenant
      );
    },
  });
}

export async function reviewPurchaseOrder(
  client: Client,
  tenant: TenantContext,
  input: {
    purchaseOrderId: string;
    expectedVersion: number;
    decision: "approved" | "rejected";
    reason: string;
    approveOverBudget?: boolean;
    approvedOverrunPaisa?: number;
    idempotencyKey?: string;
    reviewedAt?: Date;
  }
) {
  requireCapability(tenant, "purchase_orders:approve_exception", "approve or reject exceptional purchase orders");
  const reason = input.reason.trim();
  if (!reason) throw new DomainValidationError("Approval decision reason is required.");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "review_purchase_order",
    args: input,
    run: async () => {
      const settings = await getCompanySettingsForTenant(client, tenant);
      const now = input.reviewedAt ?? new Date();
      const placedDate = businessDateInTimezone(now, settings.timezone);
      const periodMonth = periodMonthInTimezone(now, settings.timezone);

      const poRes = await client.query<{
        id: string;
        supplier_id: string;
        status: string;
        total_paisa: string | number;
        created_by: string;
        submitted_date: string; approval_reason: string;
        version: number;
      }>(
        `SELECT id, supplier_id, status, total_paisa, created_by, version, placed_business_date::text AS submitted_date, approval_reason
         FROM public.purchase_orders
         WHERE org_id = $1 AND id = $2
         FOR UPDATE`,
        [tenant.orgId, input.purchaseOrderId]
      );
      const po = poRes.rows[0];
      if (!po) throw new DomainNotFoundError(`Purchase order "${input.purchaseOrderId}" not found.`);
      if (po.status !== "pending_approval") {
        throw new DomainConflictError(`Purchase order "${po.id}" is not pending approval (status: ${po.status}).`);
      }
      if (po.version !== input.expectedVersion) {
        throw new DomainConflictError(
          `Stale purchase order version: expected v${input.expectedVersion}, actual v${po.version}.`
        );
      }

      const selfApproved = po.created_by === tenant.userId;
      const totalPaisa = toFiniteInt(po.total_paisa, "total_paisa");

      if (input.decision === "rejected") {
        await client.query(
          `UPDATE public.purchase_orders
           SET status = 'rejected', approved_by = $1, self_approved = $2, version = version + 1, updated_at = now()
           WHERE org_id = $3 AND id = $4`,
          [tenant.userId, selfApproved, tenant.orgId, po.id]
        );
        await appendApprovalHistory(client, tenant, {
          entityType: "purchase_order",
          entityId: po.id,
          entityVersion: po.version,
          decision: "rejected",
          selfApproved,
          reason,
          snapshot: { totalPaisa },
        });
        return { purchaseOrderId: po.id, status: "rejected" as const, selfApproved };
      }

      await lockActiveSupplier(client, tenant.orgId, po.supplier_id);
      const dailyTotal = addExactInt(totalPaisa,
        await supplierDay(client, tenant.orgId, po.supplier_id, placedDate, po.id), "daily purchases");
      const budget = await ensureBudgetPeriodLocked(
        client,
        tenant.orgId,
        periodMonth,
        settings.monthlyBudgetPaisa
      );

      const remaining = addExactInt(budget.budgetLimitPaisa - budget.committedPaisa,-budget.spentPaisa,"remaining budget");
      const overrunPaisa = authorizeOverrun(input, totalPaisa, remaining, periodMonth, "purchase order " + po.id);
      const overBudget = overrunPaisa > 0;

      await client.query(
        `UPDATE public.purchasing_budget_periods
         SET committed_paisa = committed_paisa + $1, updated_at = now()
         WHERE org_id = $2 AND period_month = $3`,
        [totalPaisa, tenant.orgId, periodMonth]
      );

      await client.query(
        `UPDATE public.purchase_orders
         SET status = 'placed',
             committed_paisa = $1,
             budget_period_month = $2,
             placed_business_date = $3::date,
             over_budget_approved = $4,
             over_budget_authorized_paisa = $5,
             approved_by = $6,
             self_approved = $7,
             approved_at = $8,
             placed_at = $8,
             version = version + 1,
             updated_at = now()
         WHERE org_id = $9 AND id = $10`,
        [
          totalPaisa,
          periodMonth,
          placedDate,
          overBudget,
          overrunPaisa,
          tenant.userId,
          selfApproved,
          now.toISOString(),
          tenant.orgId,
          po.id,
        ]
      );

      await appendApprovalHistory(client, tenant, {
        entityType: "purchase_order",
        entityId: po.id,
        entityVersion: po.version,
        decision: "approved",
        selfApproved,
        reason,
        snapshot: {
          totalPaisa,
          overBudget,
          overrunPaisa,
          remainingBudgetPaisa: remaining,
          submittedDate: po.submitted_date, submissionReason: po.approval_reason,
          approvedAt: now.toISOString(), placedDate, dailyTotal, routineLimit: settings.routinePoLimitPaisa,
          periodMonth,
        },
      });

      return {
        purchaseOrderId: po.id,
        status: "placed" as const,
        overBudgetApproved: overBudget,
        overrunPaisa,
        remainingBudgetPaisa: remaining,
        selfApproved,
        budgetPeriodMonth: periodMonth,
      };
    },
  });
}

/**
 * Operational goods receipt: NO price fields are accepted.
 * Records accepted + damaged base quantities, creates supplier-aware lots,
 * quarantines damaged goods immediately, and moves proportional commitment -> spent.
 */
export async function recordGoodsReceipt(
  client: Client,
  tenant: TenantContext,
  input: {
    purchaseOrderId: string;
    notes?: string;
    idempotencyKey?: string;
    receivedAt?: Date;
    lines: Array<{
      poLineId: string;
      acceptedPackQty: number;
      damagedPackQty: number;
      supplierBatchNo: string;
      expiryDate?: string | null;
      storageAreaId?: string | null;
    }>;
  }
) {
  requireCapability(tenant, "receipts:write", "record goods receipts");
  if (input.lines.length === 0) {
    throw new DomainValidationError("Receipt must include at least one line.");
  }

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "record_goods_receipt",
    args: input,
    run: async (operationId) => {
      const settings = await getCompanySettingsForTenant(client, tenant);
      const now = input.receivedAt ?? new Date();
      const businessDate = businessDateInTimezone(now, settings.timezone);

      const poRes = await client.query<{
        id: string;
        supplier_id: string;
        status: string;
        budget_period_month: string | null;
      }>(
        `SELECT id, supplier_id, status, budget_period_month
         FROM public.purchase_orders
         WHERE org_id = $1 AND id = $2
         FOR UPDATE`,
        [tenant.orgId, input.purchaseOrderId]
      );
      const po = poRes.rows[0];
      if (!po) throw new DomainNotFoundError(`Purchase order "${input.purchaseOrderId}" not found.`);
      if (po.status !== "placed" && po.status !== "partially_received") {
        throw new DomainConflictError(`Cannot receive against purchase order in status "${po.status}".`);
      }

      const supRes = await client.query<{ name: string }>(
        `SELECT name FROM public.suppliers WHERE org_id = $1 AND id = $2`,
        [tenant.orgId, po.supplier_id]
      );
      const supplierName = supRes.rows[0]?.name ?? po.supplier_id;

      if (po.budget_period_month) {
        await ensureBudgetPeriodLocked(
          client,
          tenant.orgId,
          po.budget_period_month,
          settings.monthlyBudgetPaisa
        );
      }

      const receiptId = `rcp_${crypto.randomUUID()}`;
      await client.query(
        `INSERT INTO public.goods_receipts (
           org_id, id, purchase_order_id, received_by, notes, operation_id, received_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          tenant.orgId,
          receiptId,
          po.id,
          tenant.userId,
          input.notes?.trim() ?? "",
          operationId,
          now.toISOString(),
        ]
      );

      let totalCommittedMovedToSpent = 0;
      let totalDamagedBase = 0;
      let totalExpiredBase = 0;

      for (const lineInput of input.lines) {
        assertNonNegativeInt(lineInput.acceptedPackQty, "acceptedPackQty");
        assertNonNegativeInt(lineInput.damagedPackQty, "damagedPackQty");
        if (lineInput.acceptedPackQty + lineInput.damagedPackQty <= 0) {
          throw new DomainValidationError("Each receipt line must receive at least 1 pack.");
        }
        const expiryDate = validateExpiryInput(lineInput.expiryDate);

        const polRes = await client.query<{
          id: string;
          product_id: string;
          pack_id: string | null;
          pack_name_snapshot: string;
          pack_multiplier_snapshot: string | number;
          ordered_pack_qty: string | number;
          ordered_base_qty: string | number;
          received_accepted_base_qty: string | number;
          received_damaged_base_qty: string | number;
          cancelled_base_qty: string | number;
          unit_pack_cost_paisa: string | number;
        }>(
          `SELECT * FROM public.purchase_order_lines
           WHERE org_id = $1 AND id = $2 AND purchase_order_id = $3
           FOR UPDATE`,
          [tenant.orgId, lineInput.poLineId, po.id]
        );
        const pol = polRes.rows[0];
        if (!pol) throw new DomainNotFoundError(`PO line "${lineInput.poLineId}" not found.`);

        const mult = toFiniteInt(pol.pack_multiplier_snapshot, "pack_multiplier_snapshot");
        const orderedBase = toFiniteInt(pol.ordered_base_qty, "ordered_base_qty");
        const alreadyAccepted = toFiniteInt(pol.received_accepted_base_qty, "received_accepted_base_qty");
        const alreadyDamaged = toFiniteInt(pol.received_damaged_base_qty, "received_damaged_base_qty");
        const cancelledBase = toFiniteInt(pol.cancelled_base_qty, "cancelled_base_qty");
        const outstandingBase = orderedBase - alreadyAccepted - alreadyDamaged - cancelledBase;

        const acceptedBase = multiplyExactInt(lineInput.acceptedPackQty, mult, "accepted base");
        const damagedBase = multiplyExactInt(lineInput.damagedPackQty, mult, "damaged base");
        const receivedBase = acceptedBase + damagedBase;
        if (receivedBase > outstandingBase) {
          throw new DomainConflictError(
            `Cannot receive ${receivedBase} base unit(s) on PO line "${pol.id}": only ${outstandingBase} outstanding.`
          );
        }

        const expiredFlag = isLotExpired(expiryDate, businessDate);
        if (expiredFlag) {
          totalExpiredBase += acceptedBase;
        }
        totalDamagedBase += damagedBase;

        const lotId = `lot_${crypto.randomUUID()}`;
        await client.query(
          `INSERT INTO public.inventory_lots (
             org_id, id, product_id, supplier_id, storage_area_id,
             supplier_batch_no, expiry_date, received_at,
             physical_base_qty, quarantined_base_qty
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, $10)`,
          [
            tenant.orgId,
            lotId,
            pol.product_id,
            po.supplier_id,
            lineInput.storageAreaId ?? null,
            lineInput.supplierBatchNo.trim(),
            expiryDate,
            now.toISOString(),
            receivedBase,
            damagedBase,
          ]
        );

        const unitPackCost = toFiniteInt(pol.unit_pack_cost_paisa, "unit_pack_cost_paisa");
        const receivedPacks = lineInput.acceptedPackQty + lineInput.damagedPackQty;
        const receiptLineTotal = multiplyExactInt(receivedPacks, unitPackCost, "receipt value");
        totalCommittedMovedToSpent = addExactInt(totalCommittedMovedToSpent, receiptLineTotal, "receipt total");

        await client.query(
          `INSERT INTO public.goods_receipt_lines (
             org_id, id, receipt_id, po_line_id, product_id, lot_id,
             accepted_base_qty, damaged_base_qty, expired_base_qty,
             pack_name_snapshot, pack_multiplier_snapshot,
             unit_pack_cost_paisa, line_total_paisa
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            tenant.orgId,
            `rcpl_${crypto.randomUUID()}`,
            receiptId,
            pol.id,
            pol.product_id,
            lotId,
            acceptedBase,
            damagedBase,
            expiredFlag ? acceptedBase : 0,
            pol.pack_name_snapshot,
            mult,
            unitPackCost,
            receiptLineTotal,
          ]
        );

        await client.query(
          `INSERT INTO public.stock_movements (
             org_id, id, product_id, lot_id, pack_id, movement_type, base_qty_delta,
             entered_qty, pack_name_snapshot, pack_multiplier_snapshot,
             reference_type, reference_id, reason, actor_user_id, operation_id
           ) VALUES ($1, $2, $3, $4, $5, 'receipt', $6, $7, $8, $9, 'goods_receipt', $10, $11, $12, $13)`,
          [
            tenant.orgId,
            `mov_${crypto.randomUUID()}`,
            pol.product_id,
            lotId,
            pol.pack_id,
            receivedBase,
            lineInput.acceptedPackQty + lineInput.damagedPackQty,
            pol.pack_name_snapshot,
            mult,
            receiptId,
            `Receipt against PO ${po.id}`,
            tenant.userId,
            operationId,
          ]
        );

        if (damagedBase > 0) {
          await client.query(
            `INSERT INTO public.quarantine_records (
               org_id, id, product_id, lot_id, quarantined_base_qty, status, reason, reported_by
             ) VALUES ($1, $2, $3, $4, $5, 'open', $6, $7)`,
            [
              tenant.orgId,
              `qur_${crypto.randomUUID()}`,
              pol.product_id,
              lotId,
              damagedBase,
              `Damaged on delivery against PO ${po.id}`,
              tenant.userId,
            ]
          );
        }

        await client.query(
          `UPDATE public.purchase_order_lines
           SET received_accepted_base_qty = received_accepted_base_qty + $1,
               received_damaged_base_qty = received_damaged_base_qty + $2
           WHERE org_id = $3 AND id = $4`,
          [acceptedBase, damagedBase, tenant.orgId, pol.id]
        );

        // Receipt cost/spent accounting recorded atomically above.
      }

      // Check remaining outstanding across all PO lines
      const remRes = await client.query<{ rem: string | number }>(
        `SELECT COALESCE(SUM(ordered_base_qty - received_accepted_base_qty - received_damaged_base_qty - cancelled_base_qty), 0) AS rem
         FROM public.purchase_order_lines
         WHERE org_id = $1 AND purchase_order_id = $2`,
        [tenant.orgId, po.id]
      );
      const remainingTotal = toFiniteInt(remRes.rows[0]?.rem ?? 0, "remaining");
      const nextStatus = remainingTotal === 0 ? "received" : "partially_received";

      if (po.budget_period_month && totalCommittedMovedToSpent > 0) {
        await client.query(
          `UPDATE public.purchasing_budget_periods
           SET committed_paisa = GREATEST(0, committed_paisa - $1),
               spent_paisa = spent_paisa + $1,
               updated_at = now()
           WHERE org_id = $2 AND period_month = $3`,
          [totalCommittedMovedToSpent, tenant.orgId, po.budget_period_month]
        );
      }

      await client.query(
        `UPDATE public.purchase_orders
         SET status = $1,
             committed_paisa = GREATEST(0, committed_paisa - $2),
             spent_paisa = spent_paisa + $2,
             version = version + 1,
             updated_at = now()
         WHERE org_id = $3 AND id = $4`,
        [nextStatus, totalCommittedMovedToSpent, tenant.orgId, po.id]
      );

      if (totalDamagedBase > 0 || totalExpiredBase > 0) {
        await enqueueSemanticOutboxEvent(
          client,
          tenant.orgId,
          "delivery.discrepancy",
          receiptId,
          `discrepancy:${receiptId}`,
          {
            purchaseOrderId: po.id,
            receiptId,
            supplierId: po.supplier_id,
            supplierName,
            damagedBaseQty: totalDamagedBase,
            expiredBaseQty: totalExpiredBase,
            shortfallBaseQty: remainingTotal,
            detectedAt: now.toISOString(),
          }
        );
      }

      return {
        receiptId,
        purchaseOrderId: po.id,
        status: nextStatus,
        outstandingBaseQty: remainingTotal,
        damagedBaseQty: totalDamagedBase,
      };
    },
  });
}

export async function cancelPurchaseOrder(
  client: Client,
  tenant: TenantContext,
  input: { purchaseOrderId: string; expectedVersion: number; reason: string; idempotencyKey?: string }
) {
  const reason = input.reason.trim();
  if (!reason) throw new DomainValidationError("Cancellation reason is required.");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "cancel_purchase_order",
    args: input,
    run: async () => {
      const poRes = await client.query<{
        id: string;
        status: string;
        version: number;
        requires_owner_approval: boolean;
        committed_paisa: string | number;
        spent_paisa: string | number;
        budget_period_month: string | null;
      }>(
        `SELECT id, version, status, requires_owner_approval, committed_paisa, spent_paisa, budget_period_month
         FROM public.purchase_orders
         WHERE org_id = $1 AND id = $2
         FOR UPDATE`,
        [tenant.orgId, input.purchaseOrderId]
      );
      const po = poRes.rows[0];
      if (!po) throw new DomainNotFoundError(`Purchase order "${input.purchaseOrderId}" not found.`);

      if (po.version !== input.expectedVersion) {
        throw new DomainConflictError("Stale purchase order. Review the current terms and confirm again.");
      }
      const isPartiallyReceived = po.status === "partially_received";
      const isApprovedException = po.requires_owner_approval;
      if (isPartiallyReceived || isApprovedException) {
        requireCapability(
          tenant,
          "purchase_orders:cancel_approved_or_partial",
          "cancel an owner-approved or partially received purchase order"
        );
      } else {
        requireCapability(
          tenant,
          "purchase_orders:cancel_routine",
          "cancel a routine unreceived purchase order"
        );
      }

      if (
        po.status === "received" ||
        po.status === "cancelled" ||
        po.status === "partially_received_cancelled" ||
        po.status === "rejected"
      ) {
        throw new DomainConflictError(`Purchase order "${po.id}" is already closed (${po.status}).`);
      }

      const committedToRelease = toFiniteInt(po.committed_paisa, "committed_paisa");
      if (po.budget_period_month && committedToRelease > 0) {
        const settings = await getCompanySettingsForTenant(client, tenant);
        await ensureBudgetPeriodLocked(
          client,
          tenant.orgId,
          po.budget_period_month,
          settings.monthlyBudgetPaisa
        );
        await client.query(
          `UPDATE public.purchasing_budget_periods
           SET committed_paisa = GREATEST(0, committed_paisa - $1), updated_at = now()
           WHERE org_id = $2 AND period_month = $3`,
          [committedToRelease, tenant.orgId, po.budget_period_month]
        );
      }

      await client.query(
        `UPDATE public.purchase_order_lines
         SET cancelled_base_qty = ordered_base_qty - received_accepted_base_qty - received_damaged_base_qty
         WHERE org_id = $1 AND purchase_order_id = $2`,
        [tenant.orgId, po.id]
      );

      const nextStatus = isPartiallyReceived
        ? "partially_received_cancelled"
        : "cancelled";

      await client.query(
        `UPDATE public.purchase_orders
         SET status = $1,
             committed_paisa = 0,
             cancelled_paisa = cancelled_paisa + $2,
             version = version + 1,
             updated_at = now()
         WHERE org_id = $3 AND id = $4`,
        [nextStatus, committedToRelease, tenant.orgId, po.id]
      );

      await appendBusinessAuditLog(client, tenant, {
        action: "purchase_order_cancelled",
        entityType: "purchase_order",
        entityId: po.id,
        reason,
        before: { status: po.status, committedPaisa: committedToRelease },
        after: { status: nextStatus, releasedCommitmentPaisa: committedToRelease },
      });

      return projectPurchasingRecordForRole(
        {
          purchaseOrderId: po.id,
          status: nextStatus,
          releasedCommitmentPaisa: committedToRelease,
          spentPaisaPreserved: toFiniteInt(po.spent_paisa, "spent_paisa"),
        },
        tenant
      );
    },
  });
}

// Draft pricing belongs to the edit flow. A revision moves committed or
// spent money, so the order must already have entered an accounting period.
function requireRevisionLedger(po: {status: string; budget_period_month: string | null}) {
  if (!po.budget_period_month ||
      !["placed", "partially_received", "received", "partially_received_cancelled"].includes(po.status)) {
    throw new DomainConflictError("Price revisions require a placed order with a budget period.");
  }
}

export async function proposeSupplierPriceRevision(
  client: Client,
  tenant: TenantContext,
  input: {
    purchaseOrderId: string;
    poLineId: string;
    receiptId?: string | null;
    receiptLineId?: string;
    scope: "remaining_quantity" | "specific_receipt" | "entire_line";
    proposedUnitPackCostPaisa: number;
    reason: string;
  }
) {
  requireCapability(tenant, "price_revisions:propose", "propose supplier price revisions");
  assertNonNegativeInt(input.proposedUnitPackCostPaisa, "proposedUnitPackCostPaisa");
  const reason = input.reason.trim();
  if (!reason) throw new DomainValidationError("Price revision reason is required.");

  // Read authoritative PO version for stale-proposal detection
  const poHeaderRes = await client.query<{ version: number; status: string; budget_period_month: string | null }>(
    `SELECT version, status, budget_period_month FROM public.purchase_orders WHERE org_id = $1 AND id = $2`,
    [tenant.orgId, input.purchaseOrderId]
  );
  const poHeader = poHeaderRes.rows[0];
  if (!poHeader) throw new DomainNotFoundError(`Purchase order "${input.purchaseOrderId}" not found.`);

  requireRevisionLedger(poHeader);
  const polRes = await client.query<{
    id: string;
    unit_pack_cost_paisa: string | number;
    ordered_pack_qty: string | number;
    ordered_base_qty: string | number;
    received_accepted_base_qty: string | number;
    received_damaged_base_qty: string | number;
    cancelled_base_qty: string | number;
    pack_multiplier_snapshot: string | number;
  }>(
    `SELECT * FROM public.purchase_order_lines
     WHERE org_id = $1 AND id = $2 AND purchase_order_id = $3`,
    [tenant.orgId, input.poLineId, input.purchaseOrderId]
  );
  const pol = polRes.rows[0];
  if (!pol) throw new DomainNotFoundError(`PO line "${input.poLineId}" not found.`);

  const polCost = toFiniteInt(pol.unit_pack_cost_paisa, "unit_pack_cost_paisa");
  const mult = toFiniteInt(pol.pack_multiplier_snapshot, "pack_multiplier_snapshot");
  const orderedPackQty = toFiniteInt(pol.ordered_pack_qty, "ordered_pack_qty");
  const receivedPacks = Math.trunc(
    (toFiniteInt(pol.received_accepted_base_qty, "acc") +
      toFiniteInt(pol.received_damaged_base_qty, "dmg")) /
      mult
  );
  const cancelledPacks = Math.trunc(toFiniteInt(pol.cancelled_base_qty, "can") / mult);
  const remainingPacks = orderedPackQty - receivedPacks - cancelledPacks;

  let origCost = polCost;
  let affectedPackQty = 0;
  let spentDeltaPaisa = 0;
  let committedDeltaPaisa = 0;
  let receiptIdToStore: string | null = null;
  let receiptLineIdToStore: string | null = null;

  let receiptLineCostSnapshot: number | null = null;
  if (input.receiptLineId && input.scope !== "specific_receipt") throw new DomainValidationError("receiptLineId requires specific_receipt scope.");
  if (input.scope === "specific_receipt") {
    const receiptId = input.receiptId?.trim() ?? "";
    if (!receiptId) {
      throw new DomainValidationError("receiptId is required when scope is specific_receipt.");
    }
    const rcpRes = await client.query<{ id: string; purchase_order_id: string }>(
      `SELECT id, purchase_order_id FROM public.goods_receipts WHERE org_id = $1 AND id = $2`,
      [tenant.orgId, receiptId]
    );
    const rcp = rcpRes.rows[0];
    if (!rcp) {
      throw new DomainNotFoundError(`Goods receipt "${receiptId}" not found.`);
    }
    if (rcp.purchase_order_id !== input.purchaseOrderId) {
      throw new DomainConflictError(
        `Goods receipt "${receiptId}" belongs to purchase order "${rcp.purchase_order_id}", not "${input.purchaseOrderId}".`
      );
    }

    const grlRes = await client.query<{
      id: string;
      accepted_base_qty: string | number;
      damaged_base_qty: string | number;
      pack_multiplier_snapshot: string | number;
      unit_pack_cost_paisa: string | number;
    }>(
      `SELECT id, accepted_base_qty, damaged_base_qty, pack_multiplier_snapshot, unit_pack_cost_paisa
       FROM public.goods_receipt_lines
       WHERE org_id = $1 AND receipt_id = $2 AND po_line_id = $3 AND ($4::text IS NULL OR id = $4)`,
      [tenant.orgId, receiptId, input.poLineId, input.receiptLineId ?? null]
    );
    if (grlRes.rows.length > 1) {
      throw new DomainConflictError("This receipt has multiple batches for the same PO line. Specify receiptLineId.");
    }
    const grl = grlRes.rows[0];
    if (!grl) {
      throw new DomainNotFoundError(
        `Goods receipt "${receiptId}" has no line matching PO line "${input.poLineId}".`
      );
    }

    const grlMult = toFiniteInt(grl.pack_multiplier_snapshot, "grl.pack_multiplier_snapshot");
    origCost = toFiniteInt(grl.unit_pack_cost_paisa, "grl.unit_pack_cost_paisa");
    affectedPackQty = Math.trunc(
      (toFiniteInt(grl.accepted_base_qty, "grl.accepted_base_qty") +
        toFiniteInt(grl.damaged_base_qty, "grl.damaged_base_qty")) /
        grlMult
    );
    spentDeltaPaisa = multiplySignedDeltaInt(
      input.proposedUnitPackCostPaisa - origCost,
      affectedPackQty,
      "specific_receipt delta"
    );
    committedDeltaPaisa = 0;
    receiptIdToStore = receiptId;
    receiptLineIdToStore = grl.id;
    receiptLineCostSnapshot = origCost;
  } else if (input.scope === "remaining_quantity") {
    if (input.receiptId?.trim()) {
      throw new DomainValidationError("receiptId must not be set for remaining_quantity scope.");
    }
    affectedPackQty = remainingPacks;
    spentDeltaPaisa = 0;
    committedDeltaPaisa = multiplySignedDeltaInt(
      input.proposedUnitPackCostPaisa - polCost,
      remainingPacks,
      "remaining_quantity delta"
    );
  } else {
    if (input.receiptId?.trim()) {
      throw new DomainValidationError("receiptId must not be set for entire_line scope.");
    }
    const grlsRes = await client.query<{
      accepted_base_qty: string | number;
      damaged_base_qty: string | number;
      pack_multiplier_snapshot: string | number;
      unit_pack_cost_paisa: string | number;
    }>(
      `SELECT accepted_base_qty, damaged_base_qty, pack_multiplier_snapshot, unit_pack_cost_paisa
       FROM public.goods_receipt_lines
       WHERE org_id = $1 AND po_line_id = $2`,
      [tenant.orgId, input.poLineId]
    );
    for (const grl of grlsRes.rows) {
      const grlMult = toFiniteInt(grl.pack_multiplier_snapshot, "grl.pack_multiplier_snapshot");
      const grlPacks = Math.trunc(
        (toFiniteInt(grl.accepted_base_qty, "grl_acc") +
          toFiniteInt(grl.damaged_base_qty, "grl_dmg")) /
          grlMult
      );
      const grlCost = toFiniteInt(grl.unit_pack_cost_paisa, "grl_cost");
      const part = multiplySignedDeltaInt(
        input.proposedUnitPackCostPaisa - grlCost,
        grlPacks,
        "entire_line receipt delta"
      );
      spentDeltaPaisa += part;
      if (!Number.isSafeInteger(spentDeltaPaisa)) {
        throw new DomainValidationError("Integer overflow in entire_line spent delta.");
      }
    }
    committedDeltaPaisa = multiplySignedDeltaInt(
      input.proposedUnitPackCostPaisa - polCost,
      remainingPacks,
      "entire_line remaining delta"
    );
    affectedPackQty = receivedPacks + remainingPacks;
  }

  if (affectedPackQty <= 0) {
    throw new DomainConflictError("No affected packs remain for this revision scope.");
  }

  const deltaPaisa = spentDeltaPaisa + committedDeltaPaisa;
  if (!Number.isSafeInteger(deltaPaisa)) {
    throw new DomainValidationError("Integer overflow in total price revision delta.");
  }
  const revId = `rev_${crypto.randomUUID()}`;

  await client.query(
    `INSERT INTO public.supplier_price_revisions (
       org_id, id, purchase_order_id, po_line_id, receipt_id, receipt_line_id, scope,
       original_unit_pack_cost_paisa, proposed_unit_pack_cost_paisa,
       affected_pack_qty, delta_paisa, spent_delta_paisa, committed_delta_paisa,
       po_version_snapshot, effective_unit_cost_snapshot, received_packs_snapshot,
       remaining_packs_snapshot, receipt_line_cost_snapshot,
       reason, status, proposed_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, 'pending', $20)`,
    [
      tenant.orgId,
      revId,
      input.purchaseOrderId,
      input.poLineId,
      receiptIdToStore,
      receiptLineIdToStore,
      input.scope,
      origCost,
      input.proposedUnitPackCostPaisa,
      affectedPackQty,
      deltaPaisa,
      spentDeltaPaisa,
      committedDeltaPaisa,
      poHeader.version,
      polCost,
      receivedPacks,
      remainingPacks,
      receiptLineCostSnapshot,
      reason,
      tenant.userId,
    ]
  );

  return {
    revisionId: revId,
    status: "pending" as const,
    deltaPaisa,
    spentDeltaPaisa,
    committedDeltaPaisa,
    affectedPackQty,
  };
}

export async function reviewSupplierPriceRevision(
  client: Client,
  tenant: TenantContext,
  input: {
    revisionId: string;
    decision: "approved" | "rejected";
    reason: string;
    approveOverBudget?: boolean;
    approvedOverrunPaisa?: number;
    idempotencyKey?: string;
  }
) {
  requireCapability(tenant, "price_revisions:approve", "approve or reject supplier price revisions");
  const reason = input.reason.trim();
  if (!reason) throw new DomainValidationError("Decision reason is required.");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "review_price_revision",
    args: input,
    run: async () => {
      const revRes = await client.query<{
        id: string;
        purchase_order_id: string;
        po_line_id: string;
        receipt_id: string | null;
        receipt_line_id: string | null;
        scope: "remaining_quantity" | "specific_receipt" | "entire_line";
        proposed_unit_pack_cost_paisa: string | number;
        delta_paisa: string | number;
        po_version_snapshot: number;
        effective_unit_cost_snapshot: string | number;
        received_packs_snapshot: string | number;
        remaining_packs_snapshot: string | number;
        receipt_line_cost_snapshot: string | number | null;
        status: string;
        proposed_by: string;
        version: number;
      }>(
        `SELECT * FROM public.supplier_price_revisions WHERE org_id = $1 AND id = $2 FOR UPDATE`,
        [tenant.orgId, input.revisionId]
      );
      const rev = revRes.rows[0];
      if (!rev) throw new DomainNotFoundError(`Price revision "${input.revisionId}" not found.`);
      if (rev.status !== "pending") {
        throw new DomainConflictError(`Price revision "${rev.id}" is already ${rev.status}.`);
      }

      const selfApproved = rev.proposed_by === tenant.userId;

      if (input.decision === "rejected") {
        await client.query(
          `UPDATE public.supplier_price_revisions
           SET status = 'rejected', reviewed_by = $1, self_approved = $2, version = version + 1, reviewed_at = now()
           WHERE org_id = $3 AND id = $4`,
          [tenant.userId, selfApproved, tenant.orgId, rev.id]
        );
        await appendApprovalHistory(client, tenant, {
          entityType: "price_revision",
          entityId: rev.id,
          entityVersion: rev.version,
          decision: "rejected",
          selfApproved,
          reason,
          snapshot: { deltaPaisa: toFiniteInt(rev.delta_paisa, "delta_paisa") },
        });
        return { revisionId: rev.id, status: "rejected" as const };
      }

      // Consistent lock order: purchase_orders -> purchase_order_lines -> purchasing_budget_periods
      const poRes = await client.query<{
        id: string;
        version: number;
        status: string;
        total_paisa: string | number;
        spent_paisa: string | number;
        committed_paisa: string | number;
        budget_period_month: string | null;
      }>(
        `SELECT id, version, status, total_paisa, spent_paisa, committed_paisa, budget_period_month
         FROM public.purchase_orders
         WHERE org_id = $1 AND id = $2
         FOR UPDATE`,
        [tenant.orgId, rev.purchase_order_id]
      );
      const po = poRes.rows[0];
      if (!po) throw new DomainNotFoundError(`Purchase order "${rev.purchase_order_id}" not found.`);

      requireRevisionLedger(po);
      const polRes = await client.query<{
        id: string;
        unit_pack_cost_paisa: string | number;
        line_total_paisa: string | number;
        ordered_pack_qty: string | number;
        received_accepted_base_qty: string | number;
        received_damaged_base_qty: string | number;
        cancelled_base_qty: string | number;
        pack_multiplier_snapshot: string | number;
      }>(
        `SELECT * FROM public.purchase_order_lines
         WHERE org_id = $1 AND id = $2 AND purchase_order_id = $3
         FOR UPDATE`,
        [tenant.orgId, rev.po_line_id, rev.purchase_order_id]
      );
      const pol = polRes.rows[0];
      if (!pol) throw new DomainNotFoundError(`PO line "${rev.po_line_id}" not found.`);

      const newCost = toFiniteInt(rev.proposed_unit_pack_cost_paisa, "proposed_unit_pack_cost_paisa");
      const polCost = toFiniteInt(pol.unit_pack_cost_paisa, "unit_pack_cost_paisa");
      const mult = toFiniteInt(pol.pack_multiplier_snapshot, "pack_multiplier_snapshot");
      const orderedPackQty = toFiniteInt(pol.ordered_pack_qty, "ordered_pack_qty");
      const receivedPacks = Math.trunc(
        (toFiniteInt(pol.received_accepted_base_qty, "acc") +
          toFiniteInt(pol.received_damaged_base_qty, "dmg")) /
          mult
      );
      const cancelledPacks = Math.trunc(toFiniteInt(pol.cancelled_base_qty, "can") / mult);
      const remainingPacks = orderedPackQty - receivedPacks - cancelledPacks;

      // Reject stale proposals whose PO version, unit price, received qty, or remaining qty changed
      const snapPoVersion = toFiniteInt(rev.po_version_snapshot, "po_version_snapshot");
      const snapPolCost = toFiniteInt(rev.effective_unit_cost_snapshot, "effective_unit_cost_snapshot");
      const snapRcvd = toFiniteInt(rev.received_packs_snapshot, "received_packs_snapshot");
      const snapRem = toFiniteInt(rev.remaining_packs_snapshot, "remaining_packs_snapshot");
      if (
        po.version !== snapPoVersion ||
        polCost !== snapPolCost ||
        receivedPacks !== snapRcvd ||
        remainingPacks !== snapRem
      ) {
        throw new DomainConflictError(
          `Stale price revision "${rev.id}": purchase order or line state changed since proposal ` +
            `(expected PO v${snapPoVersion}, cost ${snapPolCost}, rcvd ${snapRcvd}, rem ${snapRem}; ` +
            `actual PO v${po.version}, cost ${polCost}, rcvd ${receivedPacks}, rem ${remainingPacks}). ` +
            `Prepare a fresh price revision from the current state.`
        );
      }

      let spentDeltaPaisa = 0;
      let committedDeltaPaisa = 0;

      if (rev.scope === "specific_receipt") {
        if (!rev.receipt_id || !rev.receipt_line_id) {
          throw new DomainConflictError("Specific-receipt revision is missing receipt linkage.");
        }
        const grlRes = await client.query<{
          id: string;
          accepted_base_qty: string | number;
          damaged_base_qty: string | number;
          pack_multiplier_snapshot: string | number;
          unit_pack_cost_paisa: string | number;
        }>(
          `SELECT id, accepted_base_qty, damaged_base_qty, pack_multiplier_snapshot, unit_pack_cost_paisa
           FROM public.goods_receipt_lines
           WHERE org_id = $1 AND id = $2 AND receipt_id = $3 AND po_line_id = $4
           FOR UPDATE`,
          [tenant.orgId, rev.receipt_line_id, rev.receipt_id, rev.po_line_id]
        );
        const grl = grlRes.rows[0];
        if (!grl) throw new DomainNotFoundError(`Receipt line "${rev.receipt_line_id}" not found.`);
        const grlMult = toFiniteInt(grl.pack_multiplier_snapshot, "grl_mult");
        const grlPacks = Math.trunc(
          (toFiniteInt(grl.accepted_base_qty, "grl_acc") +
            toFiniteInt(grl.damaged_base_qty, "grl_dmg")) /
            grlMult
        );
        const grlCost = toFiniteInt(grl.unit_pack_cost_paisa, "grl_cost");
        if (
          rev.receipt_line_cost_snapshot !== null &&
          grlCost !== toFiniteInt(rev.receipt_line_cost_snapshot, "receipt_line_cost_snapshot")
        ) {
          throw new DomainConflictError(
            `Stale specific_receipt revision "${rev.id}": receipt line unit cost changed since proposal. Prepare a fresh revision.`
          );
        }
        spentDeltaPaisa = multiplySignedDeltaInt(newCost - grlCost, grlPacks, "specific_receipt delta");
      } else if (rev.scope === "remaining_quantity") {
        if (remainingPacks <= 0) {
          throw new DomainConflictError("No remaining unreceived packs remain for remaining_quantity revision.");
        }
        committedDeltaPaisa = multiplySignedDeltaInt(
          newCost - polCost,
          remainingPacks,
          "remaining_quantity delta"
        );
      } else {
        const grlsRes = await client.query<{
          id: string;
          accepted_base_qty: string | number;
          damaged_base_qty: string | number;
          pack_multiplier_snapshot: string | number;
          unit_pack_cost_paisa: string | number;
        }>(
          `SELECT id, accepted_base_qty, damaged_base_qty, pack_multiplier_snapshot, unit_pack_cost_paisa
           FROM public.goods_receipt_lines
           WHERE org_id = $1 AND po_line_id = $2
           ORDER BY id
           FOR UPDATE`,
          [tenant.orgId, rev.po_line_id]
        );
        for (const grl of grlsRes.rows) {
          const grlMult = toFiniteInt(grl.pack_multiplier_snapshot, "grl_mult");
          const grlPacks = Math.trunc(
            (toFiniteInt(grl.accepted_base_qty, "grl_acc") +
              toFiniteInt(grl.damaged_base_qty, "grl_dmg")) /
              grlMult
          );
          const grlCost = toFiniteInt(grl.unit_pack_cost_paisa, "grl_cost");
          const part = multiplySignedDeltaInt(newCost - grlCost, grlPacks, "entire_line receipt delta");
          spentDeltaPaisa += part;
          if (!Number.isSafeInteger(spentDeltaPaisa)) {
            throw new DomainValidationError("Integer overflow in entire_line spent delta.");
          }
        }
        committedDeltaPaisa = multiplySignedDeltaInt(
          newCost - polCost,
          remainingPacks,
          "entire_line remaining delta"
        );
      }

      const deltaPaisa = spentDeltaPaisa + committedDeltaPaisa;
      if (!Number.isSafeInteger(deltaPaisa)) {
        throw new DomainValidationError("Integer overflow in price revision delta.");
      }

      if (deltaPaisa !== toFiniteInt(rev.delta_paisa,"reviewed delta")) throw new DomainConflictError("Revision amount changed. Prepare a fresh proposal.");
      const polLineTotal = toFiniteInt(pol.line_total_paisa, "line_total_paisa");
      const poTotal = toFiniteInt(po.total_paisa, "po.total_paisa");
      const poSpent = toFiniteInt(po.spent_paisa, "po.spent_paisa");
      const poCommitted = toFiniteInt(po.committed_paisa, "po.committed_paisa");

      if (
        addExactInt(polLineTotal, deltaPaisa, "revised balance") < 0 ||
        addExactInt(poTotal, deltaPaisa, "revised balance") < 0 ||
        addExactInt(poSpent, spentDeltaPaisa, "revised balance") < 0 ||
        addExactInt(poCommitted, committedDeltaPaisa, "revised balance") < 0
      ) {
        throw new DomainConflictError(
          "Price revision rejected: resulting purchase order balance would be negative."
        );
      }

      let overBudgetApproved = false;
      const periodMonth = po.budget_period_month;
      if (periodMonth) {
        const bRes = await client.query<{
          budget_limit_paisa: string | number;
          committed_paisa: string | number;
          spent_paisa: string | number;
        }>(
          `SELECT budget_limit_paisa, committed_paisa, spent_paisa
           FROM public.purchasing_budget_periods
           WHERE org_id = $1 AND period_month = $2
           FOR UPDATE`,
          [tenant.orgId, periodMonth]
        );
        const b = bRes.rows[0];
        if (!b) {
          throw new DomainConflictError(`Budget period "${periodMonth}" not found.`);
        }
        const bLimit = toFiniteInt(b.budget_limit_paisa, "budget_limit_paisa");
        const bCommitted = toFiniteInt(b.committed_paisa, "budget.committed_paisa");
        const bSpent = toFiniteInt(b.spent_paisa, "budget.spent_paisa");

        if (addExactInt(bCommitted, committedDeltaPaisa, "revised balance") < 0 || addExactInt(bSpent, spentDeltaPaisa, "revised balance") < 0) {
          throw new DomainConflictError(
            "Price revision rejected: resulting monthly budget balance would be negative."
          );
        }

        const remaining = addExactInt(bLimit - bCommitted, -bSpent, "remaining budget");
        overBudgetApproved = authorizeOverrun(input, deltaPaisa, remaining, periodMonth, "price revision " + rev.id) > 0;

        await client.query(
          `UPDATE public.purchasing_budget_periods
           SET committed_paisa = committed_paisa + $1,
               spent_paisa = spent_paisa + $2,
               updated_at = now()
           WHERE org_id = $3 AND period_month = $4`,
          [committedDeltaPaisa, spentDeltaPaisa, tenant.orgId, periodMonth]
        );
      }

      if (rev.scope === "specific_receipt") {
        await client.query(
          `UPDATE public.goods_receipt_lines
           SET unit_pack_cost_paisa = $1,
               line_total_paisa = line_total_paisa + $2
           WHERE org_id = $3 AND id = $4`,
          [newCost, spentDeltaPaisa, tenant.orgId, rev.receipt_line_id]
        );
        // Preserve pol.unit_pack_cost_paisa for future deliveries!
        await client.query(
          `UPDATE public.purchase_order_lines
           SET line_total_paisa = line_total_paisa + $1
           WHERE org_id = $2 AND id = $3`,
          [deltaPaisa, tenant.orgId, rev.po_line_id]
        );
      } else if (rev.scope === "remaining_quantity") {
        await client.query(
          `UPDATE public.purchase_order_lines
           SET unit_pack_cost_paisa = $1,
               line_total_paisa = line_total_paisa + $2
           WHERE org_id = $3 AND id = $4`,
          [newCost, deltaPaisa, tenant.orgId, rev.po_line_id]
        );
      } else {
        await client.query(
          `UPDATE public.goods_receipt_lines
           SET unit_pack_cost_paisa = $1,
               line_total_paisa = ((accepted_base_qty + damaged_base_qty) / pack_multiplier_snapshot) * $1
           WHERE org_id = $2 AND po_line_id = $3`,
          [newCost, tenant.orgId, rev.po_line_id]
        );
        await client.query(
          `UPDATE public.purchase_order_lines
           SET unit_pack_cost_paisa = $1,
               line_total_paisa = line_total_paisa + $2
           WHERE org_id = $3 AND id = $4`,
          [newCost, deltaPaisa, tenant.orgId, rev.po_line_id]
        );
      }

      await client.query(
        `UPDATE public.purchase_orders
         SET total_paisa = total_paisa + $1,
             spent_paisa = spent_paisa + $2,
             committed_paisa = committed_paisa + $3,
             over_budget_approved = over_budget_approved OR $4,
             version = version + 1,
             updated_at = now()
         WHERE org_id = $5 AND id = $6`,
        [deltaPaisa, spentDeltaPaisa, committedDeltaPaisa, overBudgetApproved, tenant.orgId, rev.purchase_order_id]
      );

      await client.query(
        `UPDATE public.supplier_price_revisions
         SET status = 'approved',
             delta_paisa = $1,
             spent_delta_paisa = $2,
             committed_delta_paisa = $3,
             over_budget_approved = $4,
             reviewed_by = $5,
             self_approved = $6,
             version = version + 1,
             reviewed_at = now()
         WHERE org_id = $7 AND id = $8`,
        [
          deltaPaisa,
          spentDeltaPaisa,
          committedDeltaPaisa,
          overBudgetApproved,
          tenant.userId,
          selfApproved,
          tenant.orgId,
          rev.id,
        ]
      );

      await appendApprovalHistory(client, tenant, {
        entityType: "price_revision",
        entityId: rev.id,
        entityVersion: rev.version,
        decision: "approved",
        selfApproved,
        reason,
        snapshot: {
          deltaPaisa,
          spentDeltaPaisa,
          committedDeltaPaisa,
          scope: rev.scope,
          newUnitPackCostPaisa: newCost, receiptLineId:rev.receipt_line_id,
          periodMonth, authorizedOverrunPaisa:input.approvedOverrunPaisa ?? 0,
          overBudgetApproved,
        },
      });

      return {
        revisionId: rev.id,
        status: "approved" as const,
        deltaPaisa,
        spentDeltaPaisa,
        committedDeltaPaisa,
        overBudgetApproved,
        selfApproved,
      };
    },
  });
}

export function assertCanReadPurchasingBudget(tenant: TenantContext): void {
  if (!canViewSupplierPrices(tenant)) {
    throw new DomainAuthorizationError(
      `Forbidden: role "${tenant.businessRole}" cannot view supplier prices or purchasing budgets.`
    );
  }
}


function currentOverrun(amount:number, remaining:number) {
  // A reduction never requires additional funds, even in an overdrawn period.
  if (amount <= 0) return 0;
  return Math.max(0, addExactInt(amount, -remaining, "overrun"));
}

function authorizeOverrun(
  input: { approveOverBudget?: boolean; approvedOverrunPaisa?: number },
  purchaseAmountPaisa:number, remainingBudgetPaisa:number, budgetPeriodMonth:string, contextLabel:string
) {
  const overrunPaisa = currentOverrun(purchaseAmountPaisa,remainingBudgetPaisa);
  if (overrunPaisa === 0) {
    if (input.approveOverBudget || input.approvedOverrunPaisa !== undefined) {
      throw new DomainConflictError("No overrun applies. Remove the authorization and review again.");
    }
    return 0;
  }
  if (!input.approveOverBudget || input.approvedOverrunPaisa !== overrunPaisa) {
    throw new OverBudgetApprovalRequiredError({
      remainingBudgetPaisa,purchaseAmountPaisa,overrunPaisa,budgetPeriodMonth,contextLabel
    });
  }
  return overrunPaisa;
}

async function supplierDay(client: Client, orgId: string, supplierId: string, placedDate: string, id: string) {
  // Lock all same-day placed/received orders for this supplier to prevent split-order bypass
  const sameDayRes = await client.query<{ total_paisa: string | number }>(
    `SELECT total_paisa
     FROM public.purchase_orders
     WHERE org_id = $1
       AND supplier_id = $2
       AND placed_business_date = $3::date
       AND id <> $4
       AND status IN ('placed', 'partially_received', 'received', 'partially_received_cancelled')
     ORDER BY id ASC
     FOR UPDATE`,
    [orgId, supplierId, placedDate, id]
  );
  return sameDayRes.rows.reduce(
    (acc, r) => addExactInt(acc, toFiniteInt(r.total_paisa, "total_paisa"), "daily purchases"),
    0
  );

}

export async function financialReview(client: Client, tenant: TenantContext,
  input: {purchaseOrderId?:string; revisionId?:string}, now:Date) {
  await client.query("SELECT pg_advisory_xact_lock_shared(hashtext($1),hashtext('purchasing_policy'))",[tenant.orgId]);
  const settings = await getCompanySettingsForTenant(client,tenant);
  const day = businessDateInTimezone(now,settings.timezone);
  const revision = input.revisionId ? (await client.query(
    `SELECT purchase_order_id,version,status,scope,po_line_id,receipt_line_id,delta_paisa,proposed_unit_pack_cost_paisa
     FROM public.supplier_price_revisions WHERE org_id=$1 AND id=$2 FOR UPDATE`,
    [tenant.orgId,input.revisionId])).rows[0] : undefined;
  if (input.revisionId && !revision) throw new DomainNotFoundError("Price revision unavailable.");
  const po = (await client.query(
    `SELECT id,version,supplier_id,total_paisa,budget_period_month,placed_business_date::text AS submitted,approval_reason
     FROM public.purchase_orders WHERE org_id=$1 AND id=$2 FOR UPDATE`,
    [tenant.orgId,revision?.purchase_order_id ?? input.purchaseOrderId])).rows[0];
  if (!po) throw new DomainNotFoundError("Order unavailable.");
  const amount = toFiniteInt(revision?.delta_paisa ?? po.total_paisa,"decision amount");
  const period = revision ? po.budget_period_month : periodMonthInTimezone(now,settings.timezone);
  let context: string;
  if (revision) {
    context = `PO ${po.id} v${po.version}, revision ${JSON.stringify(revision)}.`;
  } else {
    const supplier = await lockActiveSupplier(client,tenant.orgId,po.supplier_id);
    const daily = await supplierDay(client,tenant.orgId,po.supplier_id,day,po.id);
    context = `Original submission: ${po.submitted ?? "draft"} ${po.approval_reason}. Placement if authorized: ${day} (${settings.timezone}). Established: ${supplier.is_established}. Supplier day: ${daily} + ${amount} = ${addExactInt(daily,amount,"daily total")}, routine limit ${settings.routinePoLimitPaisa}.`;
  }
  const b = await ensureBudgetPeriodLocked(client,tenant.orgId,period,settings.monthlyBudgetPaisa,true);
  const remaining = addExactInt(b.budgetLimitPaisa-b.committedPaisa,-b.spentPaisa,"remaining");
  const overrun = currentOverrun(amount,remaining);
  return context + ` Budget ${period} in paisa: limit ${b.budgetLimitPaisa}, spent ${b.spentPaisa}, committed ${b.committedPaisa}, remaining ${remaining}, change ${amount}, exact overrun ${overrun}.`;
}

export async function receiptReview(client:Client, tenant:TenantContext, input:{
  purchaseOrderId:string; expectedVersion?:number;
  lines:{poLineId:string;acceptedPackQty:number;damagedPackQty:number;supplierBatchNo:string;expiryDate?:string;storageAreaId?:string}[]
}, now:Date) {
  const ids = [tenant.orgId,input.purchaseOrderId];
  const order = (await client.query(
    "SELECT version,status FROM public.purchase_orders WHERE org_id=$1 AND id=$2 FOR UPDATE",ids)).rows[0];
  if (!order) throw new DomainNotFoundError("Purchase order unavailable.");
  if ((input.expectedVersion !== undefined && input.expectedVersion !== order.version) ||
      !["placed","partially_received"].includes(order.status))
    throw new DomainConflictError("Stale or closed order. Review current order before receiving.");
  const settings = await getCompanySettingsForTenant(client,tenant);
  const day = businessDateInTimezone(now,settings.timezone);
  const {rows} = await client.query(
    `SELECT l.id,p.sku,l.pack_name_snapshot AS pack,l.pack_multiplier_snapshot AS multiplier,
     l.ordered_base_qty-l.received_accepted_base_qty-l.received_damaged_base_qty-l.cancelled_base_qty AS outstanding
     FROM public.purchase_order_lines l JOIN public.products p ON p.org_id=l.org_id AND p.id=l.product_id
     WHERE l.org_id=$1 AND l.purchase_order_id=$2 AND l.id=ANY($3::text[]) ORDER BY l.id FOR UPDATE OF l`,
    [...ids,input.lines.map(l=>l.poLineId)]);
  const areas = [...new Set(input.lines.flatMap(l=>l.storageAreaId === undefined ? [] : [l.storageAreaId]))];
  if (areas.length) {
    const valid = await client.query("SELECT id FROM public.storage_areas WHERE org_id=$1 AND id=ANY($2::text[]) FOR SHARE",[tenant.orgId,areas]);
    if (valid.rows.length !== areas.length) throw new DomainNotFoundError("Storage area not found. Check storageAreaId.");
  }
  const lines = input.lines.map(line=>{
    const row = rows.find(r=>r.id===line.poLineId);
    if (!row) throw new DomainNotFoundError("Order line unavailable.");
    const expiry = validateExpiryInput(line.expiryDate);
    const accepted = multiplyExactInt(line.acceptedPackQty,Number(row.multiplier),"accepted");
    const damaged = multiplyExactInt(line.damagedPackQty,Number(row.multiplier),"damaged");
    const total = addExactInt(accepted,damaged,"receipt");
    if (!total || !line.supplierBatchNo.trim()) throw new DomainValidationError("Provide batch and positive receipt quantity.");
    if (total > Number(row.outstanding)) throw new DomainConflictError("Quantity exceeds outstanding order.");
    const details = {...line,...row,acceptedBase:accepted,quarantinedBase:damaged,expired:isLotExpired(expiry,day)};
    row.outstanding = Number(row.outstanding) - total;
    return details;
  });
  return "Receipt details (business data only): " + JSON.stringify({day,order,lines});
}
