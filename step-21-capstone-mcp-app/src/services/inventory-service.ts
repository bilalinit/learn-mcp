import {
  appendApprovalHistory,
  appendBusinessAuditLog,
  enqueueSemanticOutboxEvent,
  executeIdempotentOperation,
  type DbClient as Client,
} from "../db/governance";
import { toFiniteInt } from "../db/format";
import { getCompanySettingsForTenant } from "../db/settings";
import { type TenantContext } from "../auth/tenant";
import {
  allocateFefoLots,
  computeStockSummary,
  type InventoryLotSnapshot,
  type StockSummary,
} from "../domain/inventory-calc";
import {
  assertNonNegativeInt,
  assertPositiveInt,
  businessDateInTimezone,
  isValidIsoDate,
  multiplyExactInt,
} from "../domain/money-and-time";
import {
  DomainConflictError,
  DomainNotFoundError,
  DomainValidationError,
  projectCustomerForRole,
  requireCapability,
} from "./authz";

export interface PackConversionSnapshot {
  packId: string;
  packName: string;
  baseUnitMultiplier: number;
  baseQty: number;
}

export async function resolvePackConversion(
  client: Client,
  orgId: string,
  productId: string,
  packIdOrName: string,
  enteredQty: number
): Promise<PackConversionSnapshot> {
  assertPositiveInt(enteredQty, "enteredQty");
  const res = await client.query<{
    id: string;
    pack_name: string;
    base_unit_multiplier: string | number;
    is_active: boolean;
  }>(
    `SELECT id, pack_name, base_unit_multiplier, is_active
     FROM public.product_packs
     WHERE org_id = $1 AND product_id = $2 AND (id = $3 OR LOWER(pack_name) = LOWER($3))
     ORDER BY (id = $3) DESC, id LIMIT 1 FOR SHARE`,
    [orgId, productId, packIdOrName.trim()]
  );
  const row = res.rows[0];
  if (!row || !row.is_active) {
    throw new DomainNotFoundError(
      `Active pack "${packIdOrName}" was not found for product "${productId}".`
    );
  }
  const multiplier = toFiniteInt(row.base_unit_multiplier, "base_unit_multiplier");
  return {
    packId: row.id,
    packName: row.pack_name,
    baseUnitMultiplier: multiplier,
    baseQty: multiplyExactInt(enteredQty, multiplier, "pack conversion"),
  };
}

export async function loadLockedLotsForProduct(
  client: Client,
  orgId: string,
  productId: string
): Promise<InventoryLotSnapshot[]> {
  const res = await client.query<{
    id: string;
    product_id: string;
    supplier_id: string | null;
    supplier_batch_no: string;
    expiry_date: Date | string | null;
    received_at: Date | string;
    physical_base_qty: string | number;
    quarantined_base_qty: string | number;
    version: number;
  }>(
    `SELECT
       id, product_id, supplier_id, supplier_batch_no,
       expiry_date::text AS expiry_date,
       received_at,
       physical_base_qty, quarantined_base_qty, version
     FROM public.inventory_lots
     WHERE org_id = $1 AND product_id = $2
     ORDER BY expiry_date ASC NULLS LAST, received_at ASC, id ASC
     FOR UPDATE`,
    [orgId, productId]
  );

  return res.rows.map((r) => ({
    id: r.id,
    productId: r.product_id,
    supplierId: r.supplier_id,
    supplierBatchNo: r.supplier_batch_no,
    expiryDate: r.expiry_date ? String(r.expiry_date).slice(0, 10) : null,
    receivedAt:
      r.received_at instanceof Date
        ? r.received_at.toISOString()
        : new Date(r.received_at).toISOString(),
    physicalBaseQty: toFiniteInt(r.physical_base_qty, "physical_base_qty"),
    quarantinedBaseQty: toFiniteInt(r.quarantined_base_qty, "quarantined_base_qty"),
    version: Number(r.version),
  }));
}

export async function getOpenReservedBaseQty(
  client: Client,
  orgId: string,
  productId: string
): Promise<number> {
  const res = await client.query<{ reserved_qty: string | number }>(
    `SELECT COALESCE(SUM(requested_base_qty - fulfilled_base_qty - cancelled_base_qty), 0) AS reserved_qty
     FROM public.reservations
     WHERE org_id = $1 AND product_id = $2 AND status IN ('open', 'partially_fulfilled')`,
    [orgId, productId]
  );
  return toFiniteInt(res.rows[0]?.reserved_qty ?? 0, "reserved_qty");
}

export async function getProductStockSummary(
  client: Client,
  tenant: TenantContext,
  productId: string,
  asOfDate?: Date
): Promise<StockSummary> {
  requireCapability(tenant, "inventory:read", "view stock summary");
  const settings = await getCompanySettingsForTenant(client, tenant);
  const businessDate = businessDateInTimezone(asOfDate ?? new Date(), settings.timezone);
  const lots = await loadLockedLotsForProduct(client, tenant.orgId, productId);
  const reserved = await getOpenReservedBaseQty(client, tenant.orgId, productId);
  return computeStockSummary(lots, reserved, businessDate);
}

export async function upsertCategory(
  client: Client,
  tenant: TenantContext,
  input: { id?: string; name: string }
) {
  requireCapability(tenant, "products_packs:write", "manage product categories");
  const name = input.name.trim();
  if (!name) throw new DomainValidationError("Category name is required.");
  const id = input.id?.trim() || `cat_${crypto.randomUUID()}`;
  const res = await client.query<{ id: string; name: string }>(
    `INSERT INTO public.product_categories (org_id, id, name)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, id) DO UPDATE SET name = EXCLUDED.name
     RETURNING id, name`,
    [tenant.orgId, id, name]
  );
  return res.rows[0]!;
}

export async function upsertProduct(
  client: Client,
  tenant: TenantContext,
  input: {
    id?: string;
    sku: string;
    name: string;
    categoryId: string;
    baseUnit: string;
    reorderMinBaseQty: number;
    isActive?: boolean;
  }
) {
  requireCapability(tenant, "products_packs:write", "manage products");
  const sku = input.sku.trim();
  const name = input.name.trim();
  const baseUnit = input.baseUnit.trim();
  if (!sku || !name || !baseUnit) {
    throw new DomainValidationError("SKU, product name, and base unit are required.");
  }
  assertNonNegativeInt(input.reorderMinBaseQty, "reorderMinBaseQty");
  const category = await client.query("SELECT id FROM public.product_categories WHERE org_id=$1 AND id=$2",[tenant.orgId,input.categoryId]);
  if (!category.rows.length) throw new DomainNotFoundError("Category not found. Check categoryId.");
  const id = input.id?.trim() || `prod_${crypto.randomUUID()}`;

  const res = await client.query<{ id: string; sku: string; name: string; version: number }>(
    `INSERT INTO public.products (
       org_id, id, sku, name, category_id, base_unit, reorder_min_base_qty, is_active
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (org_id, id) DO UPDATE SET
       sku = EXCLUDED.sku,
       name = EXCLUDED.name,
       category_id = EXCLUDED.category_id,
       base_unit = EXCLUDED.base_unit,
       reorder_min_base_qty = EXCLUDED.reorder_min_base_qty,
       is_active = EXCLUDED.is_active,
       version = products.version + 1,
       updated_at = now()
     RETURNING id, sku, name, version`,
    [
      tenant.orgId,
      id,
      sku,
      name,
      input.categoryId,
      baseUnit,
      input.reorderMinBaseQty,
      input.isActive ?? true,
    ]
  );
  return res.rows[0]!;
}

export async function upsertProductPack(
  client: Client,
  tenant: TenantContext,
  input: {
    id?: string;
    productId: string;
    packName: string;
    baseUnitMultiplier: number;
    isDefault?: boolean;
    isActive?: boolean;
  }
) {
  requireCapability(tenant, "products_packs:write", "manage product packs");
  const packName = input.packName.trim();
  if (!packName) throw new DomainValidationError("Pack name is required.");
  assertPositiveInt(input.baseUnitMultiplier, "baseUnitMultiplier");
  const product = await client.query("SELECT id FROM public.products WHERE org_id=$1 AND id=$2",[tenant.orgId,input.productId]);
  if (!product.rows.length) throw new DomainNotFoundError("Product not found. Check productId.");
  const id = input.id?.trim() || `pack_${crypto.randomUUID()}`;

  const res = await client.query<{
    id: string;
    product_id: string;
    pack_name: string;
    base_unit_multiplier: string | number;
  }>(
    `INSERT INTO public.product_packs (
       org_id, id, product_id, pack_name, base_unit_multiplier, is_default, is_active
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (org_id, id) DO UPDATE SET
       pack_name = EXCLUDED.pack_name,
       base_unit_multiplier = EXCLUDED.base_unit_multiplier,
       is_default = EXCLUDED.is_default,
       is_active = EXCLUDED.is_active,
       updated_at = now()
     WHERE product_packs.product_id = EXCLUDED.product_id
     RETURNING id, product_id, pack_name, base_unit_multiplier`,
    [
      tenant.orgId,
      id,
      input.productId,
      packName,
      input.baseUnitMultiplier,
      input.isDefault ?? false,
      input.isActive ?? true,
    ]
  );
  if (!res.rows[0]) throw new DomainConflictError("Pack belongs to another product.");
  return {
    id: res.rows[0]!.id,
    productId: res.rows[0]!.product_id,
    packName: res.rows[0]!.pack_name,
    baseUnitMultiplier: toFiniteInt(res.rows[0]!.base_unit_multiplier, "base_unit_multiplier"),
  };
}

export async function upsertCustomer(
  client: Client,
  tenant: TenantContext,
  input: { id?: string; name: string; area?: string; phone?: string }
) {
  requireCapability(tenant, "customers:write", "create or update customers");
  const name = input.name.trim();
  if (!name) throw new DomainValidationError("Customer name is required.");
  const id = input.id?.trim() || `cust_${crypto.randomUUID()}`;
  const res = await client.query<{
    id: string;
    name: string;
    area: string;
    phone: string;
    is_active: boolean;
  }>(
    `INSERT INTO public.customers (org_id, id, name, area, phone)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, id) DO UPDATE SET
       name = EXCLUDED.name,
       area = EXCLUDED.area,
       phone = EXCLUDED.phone,
       updated_at = now()
     RETURNING id, name, area, phone, is_active`,
    [tenant.orgId, id, name, input.area?.trim() ?? "", input.phone?.trim() ?? ""]
  );
  const r = res.rows[0]!;
  return projectCustomerForRole(
    { id: r.id, name: r.name, area: r.area, phone: r.phone, isActive: r.is_active },
    tenant
  );
}

export async function listCustomersForRole(client: Client, tenant: TenantContext, limit?: number, offset = 0) {
  // Export requests include one lookahead row. The existing directory call omits the limit.
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 501)) {
    throw new DomainValidationError("Invalid customer directory window.");
  }
  requireCapability(tenant, "customers:read_summary", "view customer directory");
  const res = await client.query<{
    id: string;
    name: string;
    area: string;
    phone: string;
    is_active: boolean;
  }>(
    `SELECT id, name, area, phone, is_active
     FROM public.customers
     WHERE org_id = $1
     ORDER BY name ASC, id ASC LIMIT $2 OFFSET $3`,
    [tenant.orgId, limit ?? null, offset]
  );
  return res.rows.map((r) =>
    projectCustomerForRole(
      { id: r.id, name: r.name, area: r.area, phone: r.phone, isActive: r.is_active },
      tenant
    )
  );
}

export async function upsertStorageArea(
  client: Client,
  tenant: TenantContext,
  input: { id?: string; name: string; description?: string }
) {
  requireCapability(tenant, "products_packs:write", "manage storage areas");
  const name = input.name.trim();
  if (!name) throw new DomainValidationError("Storage area name is required.");
  const id = input.id?.trim() || `area_${crypto.randomUUID()}`;
  const res = await client.query<{ id: string; name: string; description: string }>(
    `INSERT INTO public.storage_areas (org_id, id, name, description)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, id) DO UPDATE SET
       name = EXCLUDED.name,
       description = EXCLUDED.description
     RETURNING id, name, description`,
    [tenant.orgId, id, name, input.description?.trim() ?? ""]
  );
  return res.rows[0]!;
}

export async function createReservation(
  client: Client,
  tenant: TenantContext,
  input: {
    customerId: string;
    productId: string;
    packIdOrName: string;
    quantity: number;
    orderRef: string;
    idempotencyKey?: string;
    asOfDate?: Date;
  }
) {
  requireCapability(tenant, "reservations:write", "create stock reservations");
  const orderRef = input.orderRef.trim();
  if (!orderRef) throw new DomainValidationError("orderRef is required for a reservation.");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "create_reservation",
    args: input,
    run: async () => {
      // Deterministic lock order: product -> lots -> reservations
      const prodRes = await client.query<{ id: string; is_active: boolean }>(
        `SELECT id, is_active FROM public.products WHERE org_id = $1 AND id = $2 FOR UPDATE`,
        [tenant.orgId, input.productId]
      );
      if (!prodRes.rows[0] || !prodRes.rows[0].is_active) {
        throw new DomainNotFoundError(`Active product "${input.productId}" not found.`);
      }

      const custRes = await client.query<{ id: string; is_active: boolean }>(
        `SELECT id, is_active FROM public.customers WHERE org_id = $1 AND id = $2`,
        [tenant.orgId, input.customerId]
      );
      if (!custRes.rows[0] || !custRes.rows[0].is_active) {
        throw new DomainNotFoundError(`Active customer "${input.customerId}" not found.`);
      }

      const conv = await resolvePackConversion(
        client,
        tenant.orgId,
        input.productId,
        input.packIdOrName,
        input.quantity
      );
      const settings = await getCompanySettingsForTenant(client, tenant);
      const businessDate = businessDateInTimezone(input.asOfDate ?? new Date(), settings.timezone);
      const lots = await loadLockedLotsForProduct(client, tenant.orgId, input.productId);
      const openReserved = await getOpenReservedBaseQty(client, tenant.orgId, input.productId);
      const summary = computeStockSummary(lots, openReserved, businessDate);

      if (summary.availableBaseQty < conv.baseQty) {
        throw new DomainConflictError(
          `Insufficient available stock: requested ${conv.baseQty} base unit(s), only ${summary.availableBaseQty} available.`
        );
      }

      const reservationId = `res_${crypto.randomUUID()}`;
      await client.query(
        `INSERT INTO public.reservations (
           org_id, id, customer_id, product_id, order_ref, status, requested_base_qty, created_by
         ) VALUES ($1, $2, $3, $4, $5, 'open', $6, $7)`,
        [
          tenant.orgId,
          reservationId,
          input.customerId,
          input.productId,
          orderRef,
          conv.baseQty,
          tenant.userId,
        ]
      );

      await appendBusinessAuditLog(client, tenant, {
        action: "reservation_created",
        entityType: "reservation",
        entityId: reservationId,
        after: { productId: input.productId, customerId: input.customerId, requestedBaseQty: conv.baseQty },
      });

      return {
        reservationId,
        status: "open" as const,
        requestedBaseQty: conv.baseQty,
        availableAfterBaseQty: summary.availableBaseQty - conv.baseQty,
      };
    },
  });
}

export async function cancelReservation(
  client: Client,
  tenant: TenantContext,
  input: { reservationId: string; reason: string; idempotencyKey?: string }
) {
  requireCapability(tenant, "reservations:write", "cancel reservations");
  const reason = input.reason.trim();
  if (!reason) throw new DomainValidationError("Cancellation reason is required.");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "cancel_reservation",
    args: input,
    run: async () => {
      const res = await client.query<{
        id: string;
        status: string;
        requested_base_qty: string | number;
        fulfilled_base_qty: string | number;
        cancelled_base_qty: string | number;
        version: number;
      }>(
        `SELECT id, status, requested_base_qty, fulfilled_base_qty, cancelled_base_qty, version
         FROM public.reservations
         WHERE org_id = $1 AND id = $2
         FOR UPDATE`,
        [tenant.orgId, input.reservationId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new DomainNotFoundError(`Reservation "${input.reservationId}" not found.`);
      }
      if (row.status !== "open" && row.status !== "partially_fulfilled") {
        throw new DomainConflictError(
          `Reservation "${input.reservationId}" cannot be cancelled from status "${row.status}".`
        );
      }

      const requested = toFiniteInt(row.requested_base_qty, "requested_base_qty");
      const fulfilled = toFiniteInt(row.fulfilled_base_qty, "fulfilled_base_qty");
      const alreadyCancelled = toFiniteInt(row.cancelled_base_qty, "cancelled_base_qty");
      const remaining = requested - fulfilled - alreadyCancelled;
      const nextStatus =
        fulfilled > 0 ? "partially_fulfilled_cancelled" : "cancelled";

      await client.query(
        `UPDATE public.reservations
         SET status = $1,
             cancelled_base_qty = cancelled_base_qty + $2,
             version = version + 1,
             updated_at = now()
         WHERE org_id = $3 AND id = $4`,
        [nextStatus, remaining, tenant.orgId, input.reservationId]
      );

      await appendBusinessAuditLog(client, tenant, {
        action: "reservation_cancelled",
        entityType: "reservation",
        entityId: input.reservationId,
        reason,
        before: { status: row.status, fulfilledBaseQty: fulfilled },
        after: { status: nextStatus, cancelledBaseQty: remaining },
      });

      return {
        reservationId: input.reservationId,
        status: nextStatus,
        releasedBaseQty: remaining,
        fulfilledBaseQty: fulfilled,
      };
    },
  });
}

export async function recordDispatch(
  client: Client,
  tenant: TenantContext,
  input: {
    productId: string;
    packIdOrName: string;
    quantity: number;
    reservationId?: string;
    customerId?: string;
    referenceNo: string;
    reason?: string;
    idempotencyKey?: string;
    asOfDate?: Date;
  }
) {
  requireCapability(tenant, "dispatches:write", "record stock dispatches");
  const referenceNo = input.referenceNo.trim();
  if (!referenceNo) throw new DomainValidationError("referenceNo is required for dispatch.");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "record_dispatch",
    args: input,
    run: async (operationId) => {
      const prodRes = await client.query<{ id: string; sku: string; name: string; reorder_min_base_qty: string | number }>(
        `SELECT id, sku, name, reorder_min_base_qty
         FROM public.products
         WHERE org_id = $1 AND id = $2
         FOR UPDATE`,
        [tenant.orgId, input.productId]
      );
      const product = prodRes.rows[0];
      if (!product) throw new DomainNotFoundError(`Product "${input.productId}" not found.`);

      const conv = await resolvePackConversion(
        client,
        tenant.orgId,
        input.productId,
        input.packIdOrName,
        input.quantity
      );
      const settings = await getCompanySettingsForTenant(client, tenant);
      const businessDate = businessDateInTimezone(input.asOfDate ?? new Date(), settings.timezone);
      const lots = await loadLockedLotsForProduct(client, tenant.orgId, input.productId);
      const openReserved = await getOpenReservedBaseQty(client, tenant.orgId, input.productId);
      const summaryBefore = computeStockSummary(lots, openReserved, businessDate);

      let effectiveCustomerId = input.customerId ?? null;

      if (input.reservationId) {
        const resRow = await client.query<{
          id: string;
          customer_id: string;
          product_id: string;
          status: string;
          requested_base_qty: string | number;
          fulfilled_base_qty: string | number;
          cancelled_base_qty: string | number;
        }>(
          `SELECT id, customer_id, product_id, status, requested_base_qty, fulfilled_base_qty, cancelled_base_qty
           FROM public.reservations
           WHERE org_id = $1 AND id = $2
           FOR UPDATE`,
          [tenant.orgId, input.reservationId]
        );
        const reservation = resRow.rows[0];
        if (!reservation) {
          throw new DomainNotFoundError(`Reservation "${input.reservationId}" not found.`);
        }
        if (reservation.product_id !== input.productId) {
          throw new DomainConflictError("Reservation belongs to a different product.");
        }
        if (input.customerId && reservation.customer_id !== input.customerId) {
          throw new DomainConflictError("Cannot consume another customer's reservation.");
        }
        if (reservation.status !== "open" && reservation.status !== "partially_fulfilled") {
          throw new DomainConflictError(`Reservation is not open (status: ${reservation.status}).`);
        }
        const remaining =
          toFiniteInt(reservation.requested_base_qty, "requested_base_qty") -
          toFiniteInt(reservation.fulfilled_base_qty, "fulfilled_base_qty") -
          toFiniteInt(reservation.cancelled_base_qty, "cancelled_base_qty");
        if (conv.baseQty > remaining) {
          throw new DomainConflictError(
            `Dispatch quantity (${conv.baseQty}) exceeds remaining reserved quantity (${remaining}).`
          );
        }
        effectiveCustomerId = reservation.customer_id;

        const nextFulfilled = toFiniteInt(reservation.fulfilled_base_qty, "fulfilled_base_qty") + conv.baseQty;
        const nextStatus =
          nextFulfilled === toFiniteInt(reservation.requested_base_qty, "requested_base_qty")
            ? "fulfilled"
            : "partially_fulfilled";
        await client.query(
          `UPDATE public.reservations
           SET fulfilled_base_qty = $1, status = $2, version = version + 1, updated_at = now()
           WHERE org_id = $3 AND id = $4`,
          [nextFulfilled, nextStatus, tenant.orgId, input.reservationId]
        );
      } else {
        // Unreserved dispatch requires explicit reason and sufficient uncommitted available stock
        if (!input.reason?.trim()) {
          throw new DomainValidationError("Unreserved dispatch requires an operational reason.");
        }
        if (summaryBefore.availableBaseQty < conv.baseQty) {
          throw new DomainConflictError(
            `Insufficient unreserved available stock: need ${conv.baseQty}, only ${summaryBefore.availableBaseQty} available (${openReserved} reserved).`
          );
        }
      }

      const allocations = allocateFefoLots(lots, conv.baseQty, businessDate);
      const dispatchId = `dsp_${crypto.randomUUID()}`;

      await client.query(
        `INSERT INTO public.dispatches (
           org_id, id, reservation_id, customer_id, reference_no, reason, dispatched_by, operation_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          tenant.orgId,
          dispatchId,
          input.reservationId ?? null,
          effectiveCustomerId,
          referenceNo,
          input.reason?.trim() ?? (input.reservationId ? "Reserved dispatch" : ""),
          tenant.userId,
          operationId,
        ]
      );

      for (const alloc of allocations) {
        await client.query(
          `UPDATE public.inventory_lots
           SET physical_base_qty = physical_base_qty - $1,
               version = version + 1
           WHERE org_id = $2 AND id = $3 AND version = $4`,
          [alloc.allocatedBaseQty, tenant.orgId, alloc.lotId, alloc.version]
        );

        await client.query(
          `INSERT INTO public.dispatch_lines (
             org_id, id, dispatch_id, product_id, lot_id, base_qty, entered_qty, pack_name_snapshot, pack_multiplier_snapshot
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            tenant.orgId,
            `dspl_${crypto.randomUUID()}`,
            dispatchId,
            input.productId,
            alloc.lotId,
            alloc.allocatedBaseQty,
            input.quantity,
            conv.packName,
            conv.baseUnitMultiplier,
          ]
        );

        await client.query(
          `INSERT INTO public.stock_movements (
             org_id, id, product_id, lot_id, pack_id, movement_type, base_qty_delta,
             entered_qty, pack_name_snapshot, pack_multiplier_snapshot,
             reference_type, reference_id, reason, actor_user_id, operation_id
           ) VALUES ($1, $2, $3, $4, $5, 'dispatch', $6, $7, $8, $9, 'dispatch', $10, $11, $12, $13)`,
          [
            tenant.orgId,
            `mov_${crypto.randomUUID()}`,
            input.productId,
            alloc.lotId,
            conv.packId,
            -alloc.allocatedBaseQty,
            -input.quantity,
            conv.packName,
            conv.baseUnitMultiplier,
            dispatchId,
            input.reason?.trim() ?? referenceNo,
            tenant.userId,
            operationId,
          ]
        );
      }

      const lotsAfter = await loadLockedLotsForProduct(client, tenant.orgId, input.productId);
      const reservedAfter = await getOpenReservedBaseQty(client, tenant.orgId, input.productId);
      const summaryAfter = computeStockSummary(lotsAfter, reservedAfter, businessDate);
      const reorderMin = toFiniteInt(product.reorder_min_base_qty, "reorder_min_base_qty");

      if (summaryAfter.availableBaseQty <= reorderMin || summaryAfter.shortageBaseQty > 0) {
        await enqueueSemanticOutboxEvent(
          client,
          tenant.orgId,
          "stock.shortage_risk",
          input.productId,
          `shortage:${input.productId}:${operationId}`,
          {
            productId: input.productId,
            sku: product.sku,
            productName: product.name,
            availableBaseQty: summaryAfter.availableBaseQty,
            reservedBaseQty: summaryAfter.reservedBaseQty,
            shortageBaseQty: summaryAfter.shortageBaseQty,
            reorderMinimumBaseQty: reorderMin,
            detectedAt: new Date().toISOString(),
          }
        );
      }

      return {
        dispatchId,
        dispatchedBaseQty: conv.baseQty,
        allocations,
        stockAfter: summaryAfter,
      };
    },
  });
}

export async function flagDamagedQuarantine(
  client: Client,
  tenant: TenantContext,
  input: {
    productId: string;
    lotId: string;
    quantityBaseUnits: number;
    reason: string;
    idempotencyKey?: string;
  }
) {
  requireCapability(tenant, "quarantine:flag", "flag damaged stock for quarantine");
  assertPositiveInt(input.quantityBaseUnits, "quantityBaseUnits");
  const reason = input.reason.trim();
  if (!reason) throw new DomainValidationError("Damage reason is required.");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "flag_quarantine",
    args: input,
    run: async (operationId) => {
      const lotRes = await client.query<{
        id: string;
        product_id: string;
        physical_base_qty: string | number;
        quarantined_base_qty: string | number;
        version: number;
      }>(
        `SELECT id, product_id, physical_base_qty, quarantined_base_qty, version
         FROM public.inventory_lots
         WHERE org_id = $1 AND id = $2 AND product_id = $3
         FOR UPDATE`,
        [tenant.orgId, input.lotId, input.productId]
      );
      const lot = lotRes.rows[0];
      if (!lot) throw new DomainNotFoundError(`Lot "${input.lotId}" not found.`);

      const physical = toFiniteInt(lot.physical_base_qty, "physical_base_qty");
      const quarantined = toFiniteInt(lot.quarantined_base_qty, "quarantined_base_qty");
      if (quarantined + input.quantityBaseUnits > physical) {
        throw new DomainConflictError(
          `Cannot quarantine ${input.quantityBaseUnits} unit(s): only ${physical - quarantined} unquarantined unit(s) remain in lot.`
        );
      }

      await client.query(
        `UPDATE public.inventory_lots
         SET quarantined_base_qty = quarantined_base_qty + $1,
             version = version + 1
         WHERE org_id = $2 AND id = $3`,
        [input.quantityBaseUnits, tenant.orgId, input.lotId]
      );

      const quarantineId = `qur_${crypto.randomUUID()}`;
      await client.query(
        `INSERT INTO public.quarantine_records (
           org_id, id, product_id, lot_id, quarantined_base_qty, status, reason, reported_by
         ) VALUES ($1, $2, $3, $4, $5, 'open', $6, $7)`,
        [
          tenant.orgId,
          quarantineId,
          input.productId,
          input.lotId,
          input.quantityBaseUnits,
          reason,
          tenant.userId,
        ]
      );

      await appendBusinessAuditLog(client, tenant, {
        action: "stock_quarantined",
        entityType: "quarantine_record",
        entityId: quarantineId,
        reason,
        after: { lotId: input.lotId, quarantinedBaseQty: input.quantityBaseUnits, operationId },
      });

      return {
        quarantineId,
        lotId: input.lotId,
        quarantinedBaseQty: quarantined + input.quantityBaseUnits,
      };
    },
  });
}

export async function disposeQuarantinedStock(
  client: Client,
  tenant: TenantContext,
  input: { quarantineId: string; quantityBaseUnits: number; reason: string; idempotencyKey?: string }
) {
  requireCapability(tenant, "quarantine:dispose", "dispose quarantined stock");
  assertPositiveInt(input.quantityBaseUnits, "quantityBaseUnits");
  const reason = input.reason.trim();
  if (!reason) throw new DomainValidationError("Disposal reason is required.");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "dispose_quarantine",
    args: input,
    run: async (operationId) => {
      const qRes = await client.query<{
        id: string;
        product_id: string;
        lot_id: string;
        quarantined_base_qty: string | number;
        disposed_base_qty: string | number;
        released_base_qty: string | number;
        status: string;
      }>(
        `SELECT id, product_id, lot_id, quarantined_base_qty, disposed_base_qty, released_base_qty, status
         FROM public.quarantine_records
         WHERE org_id = $1 AND id = $2
         FOR UPDATE`,
        [tenant.orgId, input.quarantineId]
      );
      const rec = qRes.rows[0];
      if (!rec) throw new DomainNotFoundError(`Quarantine record "${input.quarantineId}" not found.`);

      const total = toFiniteInt(rec.quarantined_base_qty, "quarantined_base_qty");
      const disposed = toFiniteInt(rec.disposed_base_qty, "disposed_base_qty");
      const released = toFiniteInt(rec.released_base_qty, "released_base_qty");
      const remaining = total - disposed - released;
      if (input.quantityBaseUnits > remaining) {
        throw new DomainConflictError(
          `Cannot dispose ${input.quantityBaseUnits} unit(s): only ${remaining} unresolved quarantined unit(s) remain.`
        );
      }

      const disposedLot = await client.query(
        `UPDATE public.inventory_lots
         SET physical_base_qty = physical_base_qty - $1,
             quarantined_base_qty = quarantined_base_qty - $1,
             version = version + 1
         WHERE org_id = $2 AND id = $3 AND product_id = $4
           AND quarantined_base_qty >= $1 AND physical_base_qty >= quarantined_base_qty`,
        [input.quantityBaseUnits, tenant.orgId, rec.lot_id, rec.product_id]
      );
      if (disposedLot.rowCount !== 1) {
        throw new DomainConflictError("Lot or quarantined balance changed. Review stock before disposal.");
      }

      const nextDisposed = disposed + input.quantityBaseUnits;
      const nextStatus =
        nextDisposed + released === total ? "disposed" : "partially_resolved";

      await client.query(
        `UPDATE public.quarantine_records
         SET disposed_base_qty = $1, status = $2, version = version + 1, updated_at = now()
         WHERE org_id = $3 AND id = $4`,
        [nextDisposed, nextStatus, tenant.orgId, input.quarantineId]
      );

      const disposalId = `dspq_${crypto.randomUUID()}`;
      await client.query(
        `INSERT INTO public.quarantine_disposals (
           org_id, id, quarantine_id, disposed_base_qty, reason, approved_by, operation_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          tenant.orgId,
          disposalId,
          input.quarantineId,
          input.quantityBaseUnits,
          reason,
          tenant.userId,
          operationId,
        ]
      );

      await client.query(
        `INSERT INTO public.stock_movements (
           org_id, id, product_id, lot_id, pack_id, movement_type, base_qty_delta,
           entered_qty, pack_name_snapshot, pack_multiplier_snapshot,
           reference_type, reference_id, reason, actor_user_id, operation_id
         ) VALUES ($1, $2, $3, $4, NULL, 'disposal', $5, $5, 'base_unit', 1, 'quarantine_disposal', $6, $7, $8, $9)`,
        [
          tenant.orgId,
          `mov_${crypto.randomUUID()}`,
          rec.product_id,
          rec.lot_id,
          -input.quantityBaseUnits,
          disposalId,
          reason,
          tenant.userId,
          operationId,
        ]
      );

      return {
        disposalId,
        quarantineId: input.quarantineId,
        status: nextStatus,
        disposedBaseQty: input.quantityBaseUnits,
      };
    },
  });
}

export async function requestStockAdjustment(
  client: Client,
  tenant: TenantContext,
  input: {
    productId: string;
    lotId: string;
    countedAfterBaseQty: number;
    reason: string;
    idempotencyKey?: string;
  }
) {
  requireCapability(tenant, "adjustments:request", "request stock adjustments");
  assertNonNegativeInt(input.countedAfterBaseQty, "countedAfterBaseQty");
  const reason = input.reason.trim();
  if (!reason) throw new DomainValidationError("Adjustment reason is required.");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "request_stock_adjustment",
    args: input,
    run: async () => {
      const prodRes = await client.query<{ id: string; sku: string; version: number }>(
        `SELECT id, sku, version FROM public.products WHERE org_id = $1 AND id = $2 FOR UPDATE`,
        [tenant.orgId, input.productId]
      );
      const product = prodRes.rows[0];
      if (!product) throw new DomainNotFoundError(`Product "${input.productId}" not found.`);

      const lotRes = await client.query<{
        id: string;
        physical_base_qty: string | number;
        quarantined_base_qty: string | number;
        version: number;
      }>(
        `SELECT id, physical_base_qty, quarantined_base_qty, version
         FROM public.inventory_lots
         WHERE org_id = $1 AND id = $2 AND product_id = $3
         FOR UPDATE`,
        [tenant.orgId, input.lotId, input.productId]
      );
      const lot = lotRes.rows[0];
      if (!lot) throw new DomainNotFoundError(`Lot "${input.lotId}" not found.`);

      const expectedBefore = toFiniteInt(lot.physical_base_qty, "physical_base_qty");
      if (input.countedAfterBaseQty === expectedBefore) {
        throw new DomainValidationError("Counted quantity equals current recorded quantity.");
      }
      const quarantined = toFiniteInt(lot.quarantined_base_qty, "quarantined_base_qty");
      if (input.countedAfterBaseQty < quarantined) {
        throw new DomainConflictError(
          `Counted physical quantity (${input.countedAfterBaseQty}) cannot be below quarantined quantity (${quarantined}).`
        );
      }

      const adjustmentId = `adj_${crypto.randomUUID()}`;
      await client.query(
        `INSERT INTO public.stock_adjustments (
           org_id, id, product_id, lot_id, expected_before_base_qty, counted_after_base_qty,
           expected_lot_version, expected_product_version, reason, status, requested_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10)`,
        [
          tenant.orgId,
          adjustmentId,
          input.productId,
          input.lotId,
          expectedBefore,
          input.countedAfterBaseQty,
          lot.version,
          product.version,
          reason,
          tenant.userId,
        ]
      );

      await enqueueSemanticOutboxEvent(
        client,
        tenant.orgId,
        "adjustment.approval_required",
        adjustmentId,
        `adj_approval:${adjustmentId}`,
        {
          adjustmentId,
          productId: input.productId,
          sku: product.sku,
          deltaBaseQty: input.countedAfterBaseQty - expectedBefore,
          reason,
          requestedBy: tenant.userId,
          requestedAt: new Date().toISOString(),
        }
      );

      return {
        adjustmentId,
        status: "pending" as const,
        expectedBeforeBaseQty: expectedBefore,
        countedAfterBaseQty: input.countedAfterBaseQty,
        expectedLotVersion: lot.version,
      };
    },
  });
}

export async function reviewStockAdjustment(
  client: Client,
  tenant: TenantContext,
  input: {
    adjustmentId: string;
    decision: "approved" | "rejected";
    decisionReason: string;
    idempotencyKey?: string;
  }
) {
  requireCapability(tenant, "adjustments:approve", "approve or reject stock adjustments");
  const decisionReason = input.decisionReason.trim();
  if (!decisionReason) throw new DomainValidationError("Decision reason is required.");

  return executeIdempotentOperation(client, tenant, {
    idempotencyKey: input.idempotencyKey,
    operationType: "review_stock_adjustment",
    args: input,
    run: async (operationId) => {
      const adjRes = await client.query<{
        id: string;
        product_id: string;
        lot_id: string;
        expected_before_base_qty: string | number;
        counted_after_base_qty: string | number;
        expected_lot_version: number;
        expected_product_version: number;
        reason: string;
        status: string;
        requested_by: string;
        version: number;
      }>(
        `SELECT * FROM public.stock_adjustments WHERE org_id = $1 AND id = $2 FOR UPDATE`,
        [tenant.orgId, input.adjustmentId]
      );
      const adj = adjRes.rows[0];
      if (!adj) throw new DomainNotFoundError(`Adjustment "${input.adjustmentId}" not found.`);
      if (adj.status !== "pending") {
        throw new DomainConflictError(`Adjustment "${input.adjustmentId}" is already ${adj.status}.`);
      }

      const selfApproved = adj.requested_by === tenant.userId;

      if (input.decision === "rejected") {
        await client.query(
          `UPDATE public.stock_adjustments
           SET status = 'rejected', reviewed_by = $1, self_approved = $2, version = version + 1, reviewed_at = now()
           WHERE org_id = $3 AND id = $4`,
          [tenant.userId, selfApproved, tenant.orgId, adj.id]
        );
        await appendApprovalHistory(client, tenant, {
          entityType: "stock_adjustment",
          entityId: adj.id,
          entityVersion: adj.version,
          decision: "rejected",
          selfApproved,
          reason: decisionReason,
          snapshot: { lotId: adj.lot_id },
        });
        return { adjustmentId: adj.id, status: "rejected" as const, selfApproved };
      }

      // Lock product and lot to verify BOTH versions match (blocks 50 -> 40 -> 50 stale approvals!)
      const prodRes = await client.query<{ version: number }>(
        `SELECT version FROM public.products WHERE org_id = $1 AND id = $2 FOR UPDATE`,
        [tenant.orgId, adj.product_id]
      );
      const lotRes = await client.query<{
        physical_base_qty: string | number;
        quarantined_base_qty: string | number;
        version: number;
      }>(
        `SELECT physical_base_qty, quarantined_base_qty, version
         FROM public.inventory_lots
         WHERE org_id = $1 AND id = $2
         FOR UPDATE`,
        [tenant.orgId, adj.lot_id]
      );
      const prod = prodRes.rows[0];
      const lot = lotRes.rows[0];
      if (!prod || !lot) {
        throw new DomainNotFoundError("Target product or lot no longer exists.");
      }

      const currentQty = toFiniteInt(lot.physical_base_qty, "physical_base_qty");
      const expectedBefore = toFiniteInt(adj.expected_before_base_qty, "expected_before_base_qty");
      const countedAfter = toFiniteInt(adj.counted_after_base_qty, "counted_after_base_qty");

      if (
        lot.version !== adj.expected_lot_version ||
        prod.version !== adj.expected_product_version ||
        currentQty !== expectedBefore
      ) {
        throw new DomainConflictError(
          `Stale stock adjustment: lot/product state changed since request (expected qty=${expectedBefore} v${adj.expected_lot_version}, actual qty=${currentQty} v${lot.version}).`
        );
      }

      const delta = countedAfter - currentQty;
      await client.query(
        `UPDATE public.inventory_lots
         SET physical_base_qty = $1, version = version + 1
         WHERE org_id = $2 AND id = $3`,
        [countedAfter, tenant.orgId, adj.lot_id]
      );

      await client.query(
        `UPDATE public.stock_adjustments
         SET status = 'approved', reviewed_by = $1, self_approved = $2, version = version + 1, reviewed_at = now()
         WHERE org_id = $3 AND id = $4`,
        [tenant.userId, selfApproved, tenant.orgId, adj.id]
      );

      await client.query(
        `INSERT INTO public.stock_movements (
           org_id, id, product_id, lot_id, pack_id, movement_type, base_qty_delta,
           entered_qty, pack_name_snapshot, pack_multiplier_snapshot,
           reference_type, reference_id, reason, actor_user_id, operation_id
         ) VALUES ($1, $2, $3, $4, NULL, 'adjustment', $5, $5, 'base_unit', 1, 'stock_adjustment', $6, $7, $8, $9)`,
        [
          tenant.orgId,
          `mov_${crypto.randomUUID()}`,
          adj.product_id,
          adj.lot_id,
          delta,
          adj.id,
          adj.reason,
          tenant.userId,
          operationId,
        ]
      );

      await appendApprovalHistory(client, tenant, {
        entityType: "stock_adjustment",
        entityId: adj.id,
        entityVersion: adj.version,
        decision: "approved",
        selfApproved,
        reason: decisionReason,
        snapshot: {
          lotId: adj.lot_id,
          beforeBaseQty: currentQty,
          afterBaseQty: countedAfter,
          deltaBaseQty: delta,
        },
      });

      await appendBusinessAuditLog(client, tenant, {
        action: "stock_adjustment_approved",
        entityType: "stock_adjustment",
        entityId: adj.id,
        reason: decisionReason,
        before: { physicalBaseQty: currentQty, lotVersion: lot.version },
        after: { physicalBaseQty: countedAfter, lotVersion: lot.version + 1, selfApproved },
      });

      return {
        adjustmentId: adj.id,
        status: "approved" as const,
        beforeBaseQty: currentQty,
        afterBaseQty: countedAfter,
        selfApproved,
      };
    },
  });
}

export async function reconcileProductStockMovements(
  client: Client,
  tenant: TenantContext,
  productId: string
): Promise<{
  lotsPhysicalBaseQty: number;
  movementsNetBaseQty: number;
  balanced: boolean;
}> {
  requireCapability(tenant, "inventory:read", "reconcile stock movements");
  const lotsRes = await client.query<{ total: string | number }>(
    `SELECT COALESCE(SUM(physical_base_qty), 0) AS total
     FROM public.inventory_lots
     WHERE org_id = $1 AND product_id = $2`,
    [tenant.orgId, productId]
  );
  const movRes = await client.query<{ total: string | number }>(
    `SELECT COALESCE(SUM(base_qty_delta), 0) AS total
     FROM public.stock_movements
     WHERE org_id = $1 AND product_id = $2`,
    [tenant.orgId, productId]
  );
  const lotsPhysicalBaseQty = toFiniteInt(lotsRes.rows[0]?.total ?? 0, "lotsPhysicalBaseQty");
  const movementsNetBaseQty = toFiniteInt(movRes.rows[0]?.total ?? 0, "movementsNetBaseQty");
  return {
    lotsPhysicalBaseQty,
    movementsNetBaseQty,
    balanced: lotsPhysicalBaseQty === movementsNetBaseQty,
  };
}

export function validateExpiryInput(expiryDate: string | null | undefined): string | null {
  if (expiryDate === undefined || expiryDate === null || expiryDate.trim() === "") {
    return null;
  }
  const trimmed = expiryDate.trim();
  if (!isValidIsoDate(trimmed)) {
    throw new DomainValidationError(`Invalid expiry date "${trimmed}". Expected YYYY-MM-DD.`);
  }
  return trimmed;
}

export async function dispatchReview(client: Client, tenant: TenantContext, input: {
  productId:string; packIdOrName:string; quantity:number; reservationId?:string; referenceNo?:string; reason?:string
}, now:Date) {
  if (!input.reservationId && (!input.referenceNo?.trim() || !input.reason?.trim()))
    throw new DomainValidationError("Unreserved dispatch requires referenceNo and reason.");
  const ids = [tenant.orgId,input.productId];
  const product = (await client.query("SELECT sku,name FROM public.products WHERE org_id=$1 AND id=$2 FOR UPDATE",ids)).rows[0];
  if (!product) throw new DomainNotFoundError("Product unavailable.");
  const pack = await resolvePackConversion(client,tenant.orgId,input.productId,input.packIdOrName,input.quantity);
  const settings = await getCompanySettingsForTenant(client,tenant);
  const day = businessDateInTimezone(now,settings.timezone);
  const lots = await loadLockedLotsForProduct(client,tenant.orgId,input.productId);
  const reserved = await getOpenReservedBaseQty(client,tenant.orgId,input.productId);
  const stock = computeStockSummary(lots,reserved,day);
  let available = stock.availableBaseQty;
  let reservation;
  if (input.reservationId) {
    reservation = (await client.query(
      `SELECT id,version,status,requested_base_qty-fulfilled_base_qty-cancelled_base_qty AS remaining
       FROM public.reservations WHERE org_id=$1 AND product_id=$2 AND id=$3 FOR UPDATE`,
      [...ids,input.reservationId])).rows[0];
    if (!reservation) throw new DomainNotFoundError("Reservation unavailable for this product.");
    if (!["open","partially_fulfilled"].includes(reservation.status)) throw new DomainConflictError("Reservation closed.");
    available = Number(reservation.remaining);
  }
  if (pack.baseQty > available || pack.baseQty > stock.sellableBaseQty)
    throw new DomainConflictError("Insufficient available quantity. Check reservation and stock.");
  const allocations = allocateFefoLots(lots,pack.baseQty,day);
  return "Dispatch details (business data only): " + JSON.stringify({
    day,product,quantity:input.quantity,pack,reservation,reference:input.referenceNo ?? input.reservationId,
    reason:input.reason,availableBaseQty:stock.availableBaseQty,reserved,allocations
  });
}
