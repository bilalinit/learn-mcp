import { listCustomersForRole } from "./inventory-service";
import { EVENT_NAMES, EVENT_PAYLOAD_SCHEMAS, isKnownEventName, projectEventForTenant } from "../events/payloads";
import { canReceiveEvent, hasCapability, canViewCustomerIdentity, canViewSupplierPrices } from "../auth/permissions";
import { type TenantContext } from "../auth/tenant";
import { toFiniteInt } from "../db/format";
import { type DbClient as Client } from "../db/governance";
import { getCompanySettingsForTenant } from "../db/settings";
import {
  computeReorderRecommendation,
} from "../domain/inventory-calc";
import { businessDateInTimezone, periodMonthInTimezone } from "../domain/money-and-time";
import {
  DomainNotFoundError,
  DomainValidationError,
  canViewCustomerPhone,
  projectCustomerForRole,
  projectPurchasingRecordForRole,
  requireCapability,
} from "./authz";

export function sanitizeCsvCell(value: unknown): string {
  const raw = value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  const safe = /^(?:[\t\r\n]|\s*[=+\-@])/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function clampLimit(limit: number | undefined, fallback = 25, max = 50): number {
  if (limit === undefined) return fallback;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new DomainValidationError(`limit must be an integer between 1 and ${max}.`);
  }
  return limit;
}

function clampOffset(cursor: string | undefined): number {
  if (!cursor) return 0;
  const n = Number(cursor);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new DomainValidationError("Invalid pagination cursor.");
  }
  return n;
}

const exportWindow = Symbol("bounded export");

type StockQuery = {
  productId?: string; lotCursor?: string; movementCursor?: string; expiredOnly?: boolean;
  search?: string; lowStockOnly?: boolean; shortageOnly?: boolean; expiringWithinDays?: number;
  quarantinedOnly?: boolean; storageAreaId?: string; categoryId?: string; limit?: number; cursor?: string;
};

export async function listStock(client: Client, tenant: TenantContext, input: StockQuery = {}, window?: typeof exportWindow) {
  const { items, businessDate, categories } = await stockCatalog(client, tenant, input);
  const offset = clampOffset(input.cursor);
  const limit = clampLimit(input.limit,25,window === exportWindow ? 501 : 50);
  const start = clampOffset(input.lotCursor);
  const detailId = input.productId || (input.search?.trim() && items.length === 1 ? items[0].productId : undefined);
  const movementStart = clampOffset(input.movementCursor);
  const lots = detailId && items.length ? (await client.query<{
    id:string; supplier_batch_no:string; expiry_date:string|null; storage_area_id:string|null;
    storage_area_name:string|null; physical_base_qty:string; quarantined_base_qty:string
  }>(`SELECT l.id,l.supplier_batch_no,l.expiry_date::text,l.storage_area_id,sa.name AS storage_area_name,
       l.physical_base_qty,l.quarantined_base_qty FROM public.inventory_lots l
       LEFT JOIN public.storage_areas sa ON sa.org_id=l.org_id AND sa.id=l.storage_area_id
       WHERE l.org_id=$1 AND l.product_id=$2 AND l.physical_base_qty>0
       ORDER BY l.expiry_date NULLS LAST,l.received_at,l.id LIMIT 16 OFFSET $3`,
    [tenant.orgId,detailId,start])).rows.map(l=>({
      lotId:l.id,supplierBatchNo:l.supplier_batch_no,expiryDate:l.expiry_date,
      storageAreaId:l.storage_area_id,storageAreaName:l.storage_area_name,
      physicalBaseQty:Number(l.physical_base_qty),quarantinedBaseQty:Number(l.quarantined_base_qty)
    })) : [];
  const history = detailId && items.length ? (await client.query<{
    movement_type:string; base_qty_delta:string; created_at:string
  }>(`SELECT movement_type, base_qty_delta, created_at::text FROM public.stock_movements
      WHERE org_id=$1 AND product_id=$2 ORDER BY created_at DESC, id DESC LIMIT 6 OFFSET $3`,
      [tenant.orgId,detailId,movementStart])).rows.map(m=>({
        type:m.movement_type, delta:Number(m.base_qty_delta), at:m.created_at
      })) : [];
  return { businessDate, categories, totalCount: items.length,
    nextCursor: offset+limit < items.length ? String(offset+limit) : null,
    items: items.slice(offset,offset+limit).map(item=>({
      ...item, ...(detailId ? { lots:lots.slice(0,15), history:history.slice(0,5),
        nextMovementCursor: history.length>5 ? String(movementStart+5) : null,
        nextLotCursor:lots.length>15 ? String(start+15) : null } : {})
    }))
  };
}

async function stockCatalog(
  client: Client,
  tenant: TenantContext,
  input: StockQuery = {}
) {
  requireCapability(tenant, "inventory:read", "list stock");
  const settings = await getCompanySettingsForTenant(client, tenant);
  const businessDate = businessDateInTimezone(new Date(), settings.timezone);

  if (
    input.expiringWithinDays !== undefined &&
    (!Number.isSafeInteger(input.expiringWithinDays) ||
      input.expiringWithinDays < 1 ||
      input.expiringWithinDays > 365)
  ) {
    throw new DomainValidationError("expiringWithinDays must be between 1 and 365.");
  }

  const [prodRes, packRes, lotRes, resvRes] = [
    await client.query<{
      id: string;
      sku: string;
      name: string;
      category_id: string | null;
      category_name: string | null;
      base_unit: string;
      reorder_min_base_qty: string | number;
      is_active: boolean;
    }>(
      `SELECT p.id, p.sku, p.name, p.category_id, c.name AS category_name,
              p.base_unit, p.reorder_min_base_qty, p.is_active
       FROM public.products p
       LEFT JOIN public.product_categories c ON c.org_id = p.org_id AND c.id = p.category_id
       WHERE p.org_id = $1 AND p.is_active = true
       ORDER BY p.name ASC, p.id ASC`,
      [tenant.orgId]
    ),
    await client.query<{
      id: string;
      product_id: string;
      pack_name: string;
      base_unit_multiplier: string | number;
    }>(
      `SELECT id, product_id, pack_name, base_unit_multiplier
       FROM public.product_packs
       WHERE org_id = $1 AND is_active = true
       ORDER BY base_unit_multiplier DESC, id`,
      [tenant.orgId]
    ),
    await client.query<{
      product_id:string; physical:string; held:string; expired:string; expiring:boolean; in_area:boolean
    }>(
      `SELECT product_id, SUM(physical_base_qty) AS physical, SUM(quarantined_base_qty) AS held,
         COALESCE(SUM(physical_base_qty-quarantined_base_qty) FILTER (WHERE expiry_date<$2::date),0) AS expired,
         bool_or(expiry_date BETWEEN $2::date AND $2::date+$3::integer) AS expiring,
         bool_or(storage_area_id=$4::text) AS in_area
       FROM public.inventory_lots WHERE org_id=$1 AND physical_base_qty>0 GROUP BY product_id`,
      [tenant.orgId,businessDate,input.expiringWithinDays??null,input.storageAreaId??null]
    ),
    await client.query<{
      product_id: string;
      reserved: string | number;
    }>(
      `SELECT product_id, COALESCE(SUM(requested_base_qty - fulfilled_base_qty - cancelled_base_qty), 0) AS reserved
       FROM public.reservations
       WHERE org_id = $1 AND status IN ('open', 'partially_fulfilled')
       GROUP BY product_id`,
      [tenant.orgId]
    ),
  ];

  const reservedByProduct = new Map(
    resvRes.rows.map((r) => [r.product_id, toFiniteInt(r.reserved, "reserved")])
  );
  const packsByProduct = new Map<
    string,
    Array<{ id: string; packName: string; baseUnitMultiplier: number }>
  >();
  for (const pk of packRes.rows) {
    const arr = packsByProduct.get(pk.product_id) ?? [];
    arr.push({
      id: pk.id,
      packName: pk.pack_name,
      baseUnitMultiplier: toFiniteInt(pk.base_unit_multiplier, "base_unit_multiplier"),
    });
    packsByProduct.set(pk.product_id, arr);
  }

  // Mirror computeStockSummary using grouped quantities. Never transfer the warehouse lot ledger.
  const totals = new Map(lotRes.rows.map(l=>[l.product_id,l]));
  const searchLower = input.search?.trim().toLowerCase() ?? "";
  const items = prodRes.rows.map(p=>{
      const row = totals.get(p.id);
      const physicalBaseQty=toFiniteInt(row?.physical??0,"physical");
      const quarantinedBaseQty=toFiniteInt(row?.held??0,"held");
      const expiredBaseQty=toFiniteInt(row?.expired??0,"expired");
      const sellableBaseQty=physicalBaseQty-quarantinedBaseQty-expiredBaseQty;
      const reservedBaseQty=reservedByProduct.get(p.id)??0;
      const summary={physicalBaseQty,quarantinedBaseQty,expiredBaseQty,sellableBaseQty,reservedBaseQty,
        availableBaseQty:Math.max(0,sellableBaseQty-reservedBaseQty),
        shortageBaseQty:Math.max(0,reservedBaseQty-sellableBaseQty)};
      const reorderMinBaseQty = toFiniteInt(p.reorder_min_base_qty, "reorder_min_base_qty");
      const reorderStatus: "shortage" | "low" | "ok" =
        summary.shortageBaseQty > 0
          ? "shortage"
          : summary.availableBaseQty <= reorderMinBaseQty
            ? "low"
            : "ok";

      const expiringSoon = !!row?.expiring;
      return {
        productId: p.id,
        sku: p.sku,
        name: p.name,
        categoryId: p.category_id,
        categoryName: p.category_name,
        baseUnit: p.base_unit,
        reorderMinBaseQty,
        reorderStatus,
        ...summary,
        expiringSoon,
        packs: packsByProduct.get(p.id) ?? [],
      };
    })
    .filter((item) => {
      if (
        searchLower &&
        !item.name.toLowerCase().includes(searchLower) &&
        !item.sku.toLowerCase().includes(searchLower)
      ) {
        return false;
      }
      if (input.productId && item.productId !== input.productId) return false;
      if (input.expiredOnly && !item.expiredBaseQty) return false;
      if (input.categoryId && item.categoryId !== input.categoryId) return false;
      if (input.storageAreaId && !totals.get(item.productId)?.in_area) {
        return false;
      }
      if (input.lowStockOnly && item.reorderStatus === "ok") return false;
      if (input.shortageOnly && item.shortageBaseQty === 0) return false;
      if (input.quarantinedOnly && item.quarantinedBaseQty === 0) return false;
      if (input.expiringWithinDays !== undefined && !item.expiringSoon) return false;
      return true;
    });

  const categories = Array.from(new Map(prodRes.rows.flatMap(p => p.category_id && p.category_name
    ? [[p.category_id,p.category_name] as const] : [])), ([id,name])=>({id,name}));
  return { businessDate, items, categories };
}

export async function listReservationsForRole(
  client: Client,
  tenant: TenantContext,
  input: {
    status?: "open" | "partially_fulfilled" | "fulfilled" | "cancelled" | "partially_fulfilled_cancelled";
    productId?: string;
    orderRef?: string;
    limit?: number;
    cursor?: string;
  } = {}, window?: typeof exportWindow) {
  requireCapability(tenant, "reservations:read", "list reservations");
  const limit = clampLimit(input.limit,25,window === exportWindow ? 501 : 50);
  const offset = clampOffset(input.cursor);

  const res = await client.query<{
    id: string;
    customer_id: string;
    customer_name: string;
    customer_area: string;
    customer_phone: string;
    customer_active: boolean;
    product_id: string;
    sku: string;
    product_name: string;
    order_ref: string;
    status: string;
    requested_base_qty: string | number;
    fulfilled_base_qty: string | number;
    cancelled_base_qty: string | number;
    version: number;
    created_at: string | Date;
  }>(
    `SELECT r.id, r.customer_id, c.name AS customer_name, c.area AS customer_area,
            c.phone AS customer_phone, c.is_active AS customer_active,
            r.product_id, p.sku, p.name AS product_name, r.order_ref, r.status,
            r.requested_base_qty, r.fulfilled_base_qty, r.cancelled_base_qty, r.version, r.created_at
     FROM public.reservations r
     JOIN public.customers c ON c.org_id = r.org_id AND c.id = r.customer_id
     JOIN public.products p ON p.org_id = r.org_id AND p.id = r.product_id
     WHERE r.org_id = $1
       AND ($2::text IS NULL OR r.status = $2)
       AND ($3::text IS NULL OR r.product_id = $3)
       AND ($4::text IS NULL OR LOWER(r.order_ref) LIKE '%' || LOWER($4) || '%')
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT $5 OFFSET $6`,
    [
      tenant.orgId,
      input.status ?? null,
      input.productId ?? null,
      input.orderRef?.trim() || null,
      limit + 1,
      offset,
    ]
  );

  const hasMore = res.rows.length > limit;
  const rows = res.rows.slice(0, limit).map((r) => {
    const requested = toFiniteInt(r.requested_base_qty, "requested_base_qty");
    const fulfilled = toFiniteInt(r.fulfilled_base_qty, "fulfilled_base_qty");
    const base = {
      reservationId: r.id,
      orderRef: r.order_ref,
      productId: r.product_id,
      sku: r.sku,
      productName: r.product_name,
      status: r.status,
      requestedBaseQty: requested,
      fulfilledBaseQty: fulfilled,
      remainingBaseQty: requested - fulfilled - toFiniteInt(r.cancelled_base_qty, "cancelled_base_qty"),
      version: r.version,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    };
    if (canViewCustomerIdentity(tenant)) {
      return {
        ...base,
        customer: projectCustomerForRole(
          { id: r.customer_id, name: r.customer_name, area: r.customer_area, phone: r.customer_phone, isActive: r.customer_active },
          tenant
        ),
      };
    }
    return base;
  });

  return {
    nextCursor: hasMore ? String(offset + limit) : null,
    items: rows,
  };
}

export async function listSuppliersForRole(
  client: Client,
  tenant: TenantContext,
  input: { search?: string; establishedOnly?: boolean; cursor?: string; limit?: number } = {}, window?: typeof exportWindow) {
  requireCapability(tenant, "purchase_orders:read", "list suppliers");
  const limit = clampLimit(input.limit,25,window === exportWindow ? 501 : 50);
  const canPrices = canViewSupplierPrices(tenant);
  const offset = clampOffset(input.cursor);

  const supRes = await client.query<{
    id: string;
    name: string;
    notes: string;
    phone: string;
    is_established: boolean;
    default_lead_time_days: number;
    is_active: boolean;
  }>(
    `SELECT id, name, notes, phone, is_established, default_lead_time_days, is_active
     FROM public.suppliers
     WHERE org_id = $1
       AND ($2::boolean IS NULL OR is_established = $2)
       AND ($3::text IS NULL OR LOWER(name) LIKE '%' || LOWER($3) || '%')
     ORDER BY is_established DESC, name ASC, id
     LIMIT $4 OFFSET $5`,
    [
      tenant.orgId,
      input.establishedOnly === undefined ? null : input.establishedOnly,
      input.search?.trim() || null,
      limit+1, offset,
    ]
  );

  const psRes = await client.query<{
    supplier_id: string;
    product_id: string;
    sku: string;
    product_name: string;
    lead_time_days: number;
    last_unit_cost_paisa: string | number;
  }>(
    `SELECT ps.supplier_id, ps.product_id, p.sku, p.name AS product_name,
            ps.lead_time_days, ps.last_unit_cost_paisa
     FROM public.product_suppliers ps
     JOIN public.products p ON p.org_id = ps.org_id AND p.id = ps.product_id
     WHERE ps.org_id = $1 AND ps.supplier_id=ANY($2::text[]) ORDER BY ps.supplier_id,ps.product_id`,
    [tenant.orgId,window === exportWindow ? [] : supRes.rows.map(s=>s.id)]
  );

  const linksBySup = new Map<string, Array<Record<string, unknown>>>();
  for (const ps of psRes.rows) {
    const arr = linksBySup.get(ps.supplier_id) ?? [];
    const entry: Record<string, unknown> = {
      productId: ps.product_id,
      sku: ps.sku,
      productName: ps.product_name,
      leadTimeDays: ps.lead_time_days,
    };
    if (canPrices) {
      entry.lastUnitCostPaisa = toFiniteInt(ps.last_unit_cost_paisa, "last_unit_cost_paisa");
    }
    arr.push(entry);
    linksBySup.set(ps.supplier_id, arr);
  }

  return {
    nextCursor: supRes.rows.length>limit ? String(offset+limit) : null,
    items: supRes.rows.slice(0,limit).map((s) => ({
      supplierId: s.id,
      name: s.name,
      contactName: canPrices ? s.notes : "",
      phone: s.phone,
      isEstablished: s.is_established,
      defaultLeadTimeDays: s.default_lead_time_days,
      isActive: s.is_active,
      products: linksBySup.get(s.id) ?? [],
    })),
  };
}

async function pendingPurchases(client: Client, tenant: TenantContext) {
  requireCapability(tenant,"budgets:read","read pending purchases");
  const {rows} = await client.query<{count:string;name:string;total_paisa:string}>(
    `SELECT count(*) OVER () AS count, s.name, po.total_paisa
     FROM public.purchase_orders po JOIN public.suppliers s
       ON s.org_id=po.org_id AND s.id=po.supplier_id
     WHERE po.org_id=$1 AND po.status='pending_approval'
     ORDER BY po.created_at,po.id LIMIT 1`, [tenant.orgId]);
  const count = Number(rows[0]?.count ?? 0);
  return {count, ...(count===1 ? {pendingOrder: {
    supplierName:rows[0].name, totalPaisa:toFiniteInt(rows[0].total_paisa,"total_paisa")
  }} : {})};
}

export async function openPurchasingWorkspace(
  client: Client,
  tenant: TenantContext,
  input: { productId?: string; search?:string; catalog?:boolean; cursor?:string; limit?:number; supplierCursor?:string; supplierSearch?:string } = {}
) {
  requireCapability(tenant, "budgets:read", "open purchasing workspace");
  const settings = await getCompanySettingsForTenant(client, tenant);
  const now = new Date();
  const businessDate = businessDateInTimezone(now, settings.timezone);
  const periodMonth = periodMonthInTimezone(now, settings.timezone);

  const {items:catalog} = await stockCatalog(client,tenant,{productId:input.productId,search:input.search});
  const offset = clampOffset(input.cursor), limit = clampLimit(input.limit);
  // Use completed local days so a partial day never biases the rate.
  const demand = await client.query<{product_id:string;units:string;days:number;lead:number;name:string}>(
    `WITH choice AS (
       SELECT DISTINCT ON (ps.product_id) ps.product_id,ps.lead_time_days AS lead,s.name
       FROM public.product_suppliers ps JOIN public.suppliers s ON s.org_id=ps.org_id AND s.id=ps.supplier_id
       WHERE ps.org_id=$1 AND s.is_active
       ORDER BY ps.product_id,s.is_established DESC,ps.lead_time_days,s.id)
     SELECT c.product_id,-sum(m.base_qty_delta) AS units,
       count(DISTINCT (m.created_at AT TIME ZONE $3)::date)::int AS days,c.lead,c.name
     FROM choice c LEFT JOIN public.stock_movements m ON c.product_id=m.product_id
       AND m.org_id=$1 AND m.movement_type='dispatch' AND m.base_qty_delta<0
       AND m.created_at >= (($2::date-28)::timestamp AT TIME ZONE $3)
       AND m.created_at < ($2::date::timestamp AT TIME ZONE $3)
     GROUP BY c.product_id,c.lead,c.name`,[tenant.orgId,businessDate,settings.timezone]);
  const history = new Map(demand.rows.map(r=>[r.product_id,r]));
  const inboundRes = await client.query<{
    product_id: string;
    inbound_base_qty: string | number;
  }>(
    `SELECT pol.product_id,
            COALESCE(SUM(pol.ordered_base_qty - pol.received_accepted_base_qty - pol.received_damaged_base_qty - pol.cancelled_base_qty), 0) AS inbound_base_qty
     FROM public.purchase_order_lines pol
     JOIN public.purchase_orders po ON po.org_id = pol.org_id AND po.id = pol.purchase_order_id
     WHERE pol.org_id = $1 AND po.status IN ('placed', 'partially_received')
     GROUP BY pol.product_id`,
    [tenant.orgId]
  );
  const inboundByProd = new Map(
    inboundRes.rows.map((r) => [r.product_id, toFiniteInt(r.inbound_base_qty, "inbound_base_qty")])
  );

  const budgetRes = await client.query<{
    budget_limit_paisa: string | number;
    committed_paisa: string | number;
    spent_paisa: string | number;
  }>(
    `SELECT budget_limit_paisa, committed_paisa, spent_paisa
     FROM public.purchasing_budget_periods
     WHERE org_id = $1 AND period_month = $2`,
    [tenant.orgId, periodMonth]
  );
  const bRow = budgetRes.rows[0];
  const budgetLimitPaisa = bRow
    ? toFiniteInt(bRow.budget_limit_paisa, "budget_limit_paisa")
    : settings.monthlyBudgetPaisa;
  const committedPaisa = bRow ? toFiniteInt(bRow.committed_paisa, "committed_paisa") : 0;
  const spentPaisa = bRow ? toFiniteInt(bRow.spent_paisa, "spent_paisa") : 0;
  const remainingPaisa = budgetLimitPaisa - committedPaisa - spentPaisa;

  const candidates = catalog.map((item) => {
    const h = history.get(item.productId);
    const usable = h && h.days >= 3 ? h : undefined;
    const inboundBaseQty = inboundByProd.get(item.productId) ?? 0;
    const rec = computeReorderRecommendation({
      sellableBaseQty: item.sellableBaseQty,
      reservedBaseQty: item.reservedBaseQty,
      inboundBaseQty,
      reorderMinBaseQty: item.reorderMinBaseQty,
      leadTimeDays: usable?.lead ?? 0,
      avgDailyDispatchBaseQty: usable ? toFiniteInt(usable.units,"dispatch units") / 28 : null,
      packMultiplier: item.packs[0]?.baseUnitMultiplier ?? 1,
    });
    return {
      productId: item.productId,
      sku: item.sku,
      name: item.name,
      baseUnit: item.baseUnit,
      availableBaseQty: item.availableBaseQty,
      inboundBaseQty,
      reorderMinBaseQty: item.reorderMinBaseQty,
      recommendedBaseQty: rec.recommendedBaseQty,
      explanation: rec.explanation + (usable ? " Based on " + usable.units + " units over 28 days for " + usable.name + "." : ""),
      low: item.reorderStatus !== "ok",
      packs: item.packs,
    };
  }).filter(item=>input.productId || input.catalog || input.search || item.low || item.recommendedBaseQty>0);
  const recommendations = candidates.slice(offset,offset+limit);
  const start = clampOffset(input.supplierCursor);
  const suppliers = await client.query<{id:string;name:string;is_established:boolean;default_lead_time_days:number}>(
    `SELECT id,name,is_established,default_lead_time_days FROM public.suppliers
     WHERE org_id=$1 AND is_active AND strpos(lower(name),lower($2))>0
     ORDER BY is_established DESC,name,id LIMIT 21 OFFSET $3`,
     [tenant.orgId,input.supplierSearch?.trim() ?? "",start]);
  const links = await client.query<{supplier_id:string; product_id:string;lead_time_days:number;last_unit_cost_paisa:string}>(
    `SELECT supplier_id,product_id,lead_time_days,last_unit_cost_paisa FROM public.product_suppliers
      WHERE org_id=$1 AND supplier_id=ANY($2::text[]) AND product_id=ANY($3::text[])`,
    [tenant.orgId,suppliers.rows.map(s=>s.id),recommendations.map(p=>p.productId)]);



  return {
    businessDate,
    periodMonth,
    budget: {
      budgetLimitPaisa,
      committedPaisa,
      spentPaisa,
      remainingPaisa,
      routinePoLimitPaisa: settings.routinePoLimitPaisa,
    },
    pendingPurchaseApprovals: (await pendingPurchases(client,tenant)).count,
    recommendations,
    // Supplier availability can change independently of the minimum-only
    // recommendation. Include the selected supplier even outside the picker page.
    supplyTerms: recommendations.flatMap(({productId}) => {
      const choice = history.get(productId);
      return choice ? [{productId, supplierName:choice.name, leadTimeDays:choice.lead}] : [];
    }),
    totalCount:candidates.length, nextCursor:offset+limit<candidates.length ? String(offset+limit) : null,
    nextSupplierCursor:suppliers.rows.length>20 ? String(start+20) : null,
    suppliers:suppliers.rows.slice(0,20).map(s=>({
      supplierId:s.id,name:s.name,isEstablished:s.is_established,defaultLeadTimeDays:s.default_lead_time_days,
      products:links.rows.filter(l=>l.supplier_id===s.id).map(l=>({
        productId:l.product_id, leadTimeDays:l.lead_time_days,lastUnitCostPaisa:Number(l.last_unit_cost_paisa)
      }))
    })),
  };
}

export async function listOrGetPurchaseOrders(
  client: Client,
  tenant: TenantContext,
  input: {
    purchaseOrderId?: string; historyCursor?: string; cursor?:string; overdueOnly?:boolean;
    status?: string;
    supplierId?: string;
    limit?: number;
  } = {}, window?: typeof exportWindow) {
  requireCapability(tenant, "inventory:read", "list or inspect purchase orders");
  const limit = clampLimit(input.limit,25,window === exportWindow ? 501 : 50);

  const businessDate = businessDateInTimezone(new Date(), (await getCompanySettingsForTenant(client,tenant)).timezone);
  const offset = clampOffset(input.cursor);
  const poRes = await client.query<{
    id: string;
    supplier_id: string;
    total_count:string; supplier_name: string;
    status: string;
    supplier_is_established_snapshot: boolean;
    total_paisa: string | number;
    committed_paisa: string | number;
    spent_paisa: string | number;
    cancelled_paisa: string | number;
    budget_period_month: string | null;
    placed_business_date: string | Date | null;
    due_date: string | null;
    requires_owner_approval: boolean;
    approval_reason: string;
    over_budget_approved: boolean;
    over_budget_authorized_paisa: string | number;
    version: number;
    created_at: string | Date;
  }>(
    `SELECT po.*, po.expected_delivery_date::text AS due_date, count(*) OVER() AS total_count, s.name AS supplier_name
     FROM public.purchase_orders po
     JOIN public.suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
     WHERE po.org_id = $1
       AND ($2::text IS NULL OR po.id = $2)
       AND ($3::text IS NULL OR po.status = $3)
       AND ($4::text IS NULL OR po.supplier_id = $4)
       AND (NOT $7::boolean OR (po.status IN ('placed','partially_received') AND po.expected_delivery_date < $8::date))
     ORDER BY po.created_at DESC, po.id DESC
     LIMIT $5 OFFSET $6`,
    [
      tenant.orgId,
      input.purchaseOrderId ?? null,
      input.status ?? null,
      input.supplierId ?? null,
      limit, offset, !!input.overdueOnly,businessDate,
    ]
  );

  if (input.purchaseOrderId && poRes.rows.length === 0) {
    throw new DomainNotFoundError(`Purchase order "${input.purchaseOrderId}" not found.`);
  }

  const poIds = poRes.rows.map((p) => p.id);
  const linesByPo = new Map<string, Array<Record<string, unknown>>>();
  const historyOffset = clampOffset(input.historyCursor);
  const receiptsByPo = new Map<string, Array<Record<string, unknown>>>();
  const approvalsByPo = new Map<string, Array<Record<string, unknown>>>();
  const revisionsByPo = new Map<string, Array<Record<string, unknown>>>();

  if (poIds.length > 0 && input.purchaseOrderId) {
    const lineRes = await client.query<{
      id: string;
      purchase_order_id: string;
      product_id: string;
      sku: string;
      product_name: string;
      base_unit:string; pack_id:string|null; pack_name_snapshot: string;
      pack_multiplier_snapshot: string | number;
      ordered_pack_qty: string | number;
      ordered_base_qty: string | number;
      received_accepted_base_qty: string | number;
      received_damaged_base_qty: string | number;
      cancelled_base_qty: string | number;
      unit_pack_cost_paisa: string | number;
      line_total_paisa: string | number;
    }>(
      `SELECT pol.*, p.base_unit, p.sku, p.name AS product_name
       FROM public.purchase_order_lines pol
       JOIN public.products p ON p.org_id = pol.org_id AND p.id = pol.product_id
       WHERE pol.org_id = $1 AND pol.purchase_order_id = ANY($2::text[]) ORDER BY pol.id`,
      [tenant.orgId, poIds]
    );
    for (const l of lineRes.rows) {
      const ordered = toFiniteInt(l.ordered_base_qty, "ordered_base_qty");
      const acc = toFiniteInt(l.received_accepted_base_qty, "received_accepted_base_qty");
      const dmg = toFiniteInt(l.received_damaged_base_qty, "received_damaged_base_qty");
      const can = toFiniteInt(l.cancelled_base_qty, "cancelled_base_qty");
      const lineObj = projectPurchasingRecordForRole(
        {
          poLineId: l.id, baseUnit:l.base_unit, packId:l.pack_id,
          productId: l.product_id,
          sku: l.sku,
          productName: l.product_name,
          packName: l.pack_name_snapshot,
          packMultiplier: toFiniteInt(l.pack_multiplier_snapshot, "pack_multiplier_snapshot"),
          orderedPackQty: toFiniteInt(l.ordered_pack_qty, "ordered_pack_qty"),
          orderedBaseQty: ordered,
          receivedAcceptedBaseQty: acc,
          receivedDamagedBaseQty: dmg,
          cancelledBaseQty: can,
          outstandingBaseQty: ordered - acc - dmg - can,
          unitPackCostPaisa: toFiniteInt(l.unit_pack_cost_paisa, "unit_pack_cost_paisa"),
          lineTotalPaisa: toFiniteInt(l.line_total_paisa, "line_total_paisa"),
        },
        tenant
      );
      const arr = linesByPo.get(l.purchase_order_id) ?? [];
      arr.push(lineObj);
      linesByPo.set(l.purchase_order_id, arr);
    }

    const rcpRes = await client.query<{
      id: string;
      purchase_order_id: string;
      batches: {receiptLineId:string;poLineId:string;batch:string;acceptedBaseQty:number;damagedBaseQty:number}[];
      received_by: string;
      notes: string;
      received_at: string | Date;
    }>(
      `SELECT id, purchase_order_id, received_by, notes, received_at,
         (SELECT jsonb_agg(jsonb_build_object('receiptLineId',g.id,'poLineId',g.po_line_id,'batch',l.supplier_batch_no,
              'acceptedBaseQty',g.accepted_base_qty,'damagedBaseQty',g.damaged_base_qty) ORDER BY g.id)
          FROM public.goods_receipt_lines g JOIN public.inventory_lots l ON l.org_id=g.org_id AND l.id=g.lot_id
          WHERE g.org_id=r.org_id AND g.receipt_id=r.id) AS batches
       FROM public.goods_receipts r
       WHERE org_id = $1 AND purchase_order_id = ANY($2::text[])
       ORDER BY received_at DESC, id DESC LIMIT 51 OFFSET $3`,
      [tenant.orgId, poIds, historyOffset]
    );
    for (const r of rcpRes.rows) {
      const arr = receiptsByPo.get(r.purchase_order_id) ?? [];
      arr.push({
        receiptId: r.id,
        ...(canViewSupplierPrices(tenant) ? {notes:r.notes,batches:r.batches ?? []} : {}),
        receivedAt:
          r.received_at instanceof Date ? r.received_at.toISOString() : String(r.received_at),
      });
      receiptsByPo.set(r.purchase_order_id, arr);
    }

    const aprRes = await client.query<{
      id: string;
      entity_id: string;
      decision: string;
      actor_user_id: string;
      self_approved: boolean;
      reason: string;
      created_at: string | Date;
    }>(
      `SELECT id, entity_id, decision, actor_user_id, self_approved, reason, created_at
       FROM public.approval_history
       WHERE org_id = $1 AND entity_type = 'purchase_order' AND entity_id = ANY($2::text[])
       ORDER BY created_at DESC, id DESC LIMIT 51 OFFSET $3`,
      [tenant.orgId, poIds, historyOffset]
    );
    for (const a of aprRes.rows) {
      const arr = approvalsByPo.get(a.entity_id) ?? [];
      arr.push({
        approvalId: a.id,
        decision: a.decision,
        selfApproved: a.self_approved,
        ...(canViewSupplierPrices(tenant) ? {reason:a.reason} : {}),
        createdAt: a.created_at instanceof Date ? a.created_at.toISOString() : String(a.created_at),
      });
      approvalsByPo.set(a.entity_id, arr);
    }

    if (canViewSupplierPrices(tenant)) {
      const revRes = await client.query<{
        id: string;
        purchase_order_id: string;
        po_line_id: string;
        receipt_id: string | null;
        receipt_line_id: string | null;
        scope: string;
        original_unit_pack_cost_paisa: string | number;
        proposed_unit_pack_cost_paisa: string | number;
        delta_paisa: string | number;
        status: string;
        reason: string;
      }>(
        `SELECT id, purchase_order_id, po_line_id, receipt_id, receipt_line_id, scope,
                original_unit_pack_cost_paisa, proposed_unit_pack_cost_paisa,
                delta_paisa, status, reason
         FROM public.supplier_price_revisions
         WHERE org_id = $1 AND purchase_order_id = ANY($2::text[])
         ORDER BY created_at DESC, id DESC LIMIT 51 OFFSET $3`,
        [tenant.orgId, poIds, historyOffset]
      );
      for (const rv of revRes.rows) {
        const arr = revisionsByPo.get(rv.purchase_order_id) ?? [];
        arr.push({
          revisionId: rv.id,
          poLineId: rv.po_line_id,
          receiptId: rv.receipt_id,
          receiptLineId: rv.receipt_line_id,
          scope: rv.scope,
          originalUnitPackCostPaisa: toFiniteInt(rv.original_unit_pack_cost_paisa, "orig"),
          proposedUnitPackCostPaisa: toFiniteInt(rv.proposed_unit_pack_cost_paisa, "prop"),
          deltaPaisa: Number(rv.delta_paisa),
          status: rv.status,
          reason: rv.reason,
        });
        revisionsByPo.set(rv.purchase_order_id, arr);
      }
    }
  }

  return {
    businessDate, totalCount:Number(poRes.rows[0]?.total_count ?? 0),
    nextCursor:offset+limit<Number(poRes.rows[0]?.total_count) ? String(offset+limit) : null,
    items: poRes.rows.map((po) =>
      projectPurchasingRecordForRole(
        {
          purchaseOrderId: po.id,
          supplierId: po.supplier_id,
          supplierName: po.supplier_name,
          status: po.status,
          supplierEstablished: po.supplier_is_established_snapshot,
          totalPaisa: toFiniteInt(po.total_paisa, "total_paisa"),
          committedPaisa: toFiniteInt(po.committed_paisa, "committed_paisa"),
          spentPaisa: toFiniteInt(po.spent_paisa, "spent_paisa"),
          cancelledPaisa: toFiniteInt(po.cancelled_paisa, "cancelled_paisa"),
          ...(canViewSupplierPrices(tenant) ? {budgetPeriodMonth: po.status === "pending_approval" ? null : po.budget_period_month} : {}),
          expectedDeliveryDate: po.due_date,
          requiresOwnerApproval: po.requires_owner_approval,
          approvalReason: canViewSupplierPrices(tenant) ? po.approval_reason : "",
          ...(canViewSupplierPrices(tenant) ? {overBudgetApproved: po.over_budget_approved} : {}),
          overBudgetAuthorizedPaisa: toFiniteInt(
            po.over_budget_authorized_paisa,
            "over_budget_authorized_paisa"
          ),
          version: po.version,
          createdAt:
            po.created_at instanceof Date ? po.created_at.toISOString() : String(po.created_at),
          ...(input.purchaseOrderId
            ? {
                lines: linesByPo.get(po.id) ?? [],
                nextHistoryCursor: [receiptsByPo, approvalsByPo, revisionsByPo].some(m => (m.get(po.id)?.length ?? 0)>50)
                  ? String(historyOffset+50) : null,
                receipts: (receiptsByPo.get(po.id) ?? []).slice(0,50),
                approvals: (approvalsByPo.get(po.id) ?? []).slice(0,50),
                ...(canViewSupplierPrices(tenant) ? {priceRevisions: (revisionsByPo.get(po.id) ?? []).slice(0,50)} : {}),
              }
            : {}),
        },
        tenant
      )
    ),
  };
}

export async function listStockAdjustmentsForRole(
  client: Client,
  tenant: TenantContext,
  input: { status?: "pending" | "approved" | "rejected"; cursor?: string; limit?: number } = {}
) {
  requireCapability(tenant, "inventory:read", "list stock adjustments");
  const limit = clampLimit(input.limit, 25, 50);

  const res = await client.query<{
    id: string;
    product_id: string;
    sku: string;
    product_name: string;
    lot_id: string;
    recorded_before_base_qty: string | number;
    counted_after_base_qty: string | number;
    delta_base_qty: string | number;
    reason: string;
    status: string;
    requested_by: string;
    reviewed_by: string | null;
    version: number;
    created_at: string | Date;
    reviewed_at: string | Date | null;
  }>(
    `SELECT a.id, a.product_id, p.sku, p.name AS product_name, a.lot_id,
            a.expected_before_base_qty AS recorded_before_base_qty, a.counted_after_base_qty,
            a.counted_after_base_qty - a.expected_before_base_qty AS delta_base_qty,
            a.reason, a.status, a.requested_by, a.reviewed_by, a.version,
            a.created_at, a.reviewed_at
     FROM public.stock_adjustments a
     JOIN public.products p ON p.org_id = a.org_id AND p.id = a.product_id
     WHERE a.org_id = $1 AND ($2::text IS NULL OR a.status = $2)
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT $3 OFFSET $4`,
    [tenant.orgId, input.status ?? null, limit+1, clampOffset(input.cursor)]
  );

  return {
    nextCursor: res.rows.length>limit ? String(clampOffset(input.cursor)+limit) : null,
    items: res.rows.slice(0,limit).map((r) => ({
      adjustmentId: r.id,
      productId: r.product_id,
      sku: r.sku,
      productName: r.product_name,
      lotId: r.lot_id,
      recordedBeforeBaseQty: toFiniteInt(r.recorded_before_base_qty, "recorded_before_base_qty"),
      countedAfterBaseQty: toFiniteInt(r.counted_after_base_qty, "counted_after_base_qty"),
      deltaBaseQty: Number(r.delta_base_qty),
      reason: r.reason,
      status: r.status,
      requestedBy: r.requested_by,
      reviewedBy: r.reviewed_by,
      version: r.version,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      reviewedAt:
        r.reviewed_at instanceof Date
          ? r.reviewed_at.toISOString()
          : r.reviewed_at
            ? String(r.reviewed_at)
            : null,
    })),
  };
}

export async function getDashboardSummary(client: Client, tenant: TenantContext) {
  requireCapability(tenant, "inventory:read", "get dashboard summary");
  const settings = await getCompanySettingsForTenant(client, tenant);
  const businessDate = businessDateInTimezone(new Date(), settings.timezone);
  const periodMonth = periodMonthInTimezone(new Date(), settings.timezone);

  const stock = await stockCatalog(client, tenant);
  const shortages = stock.items.filter((i) => i.shortageBaseQty > 0);
  const lowStock = stock.items.filter((i) => i.reorderStatus !== "ok");
  const quarantined = stock.items.filter((i) => i.quarantinedBaseQty > 0);
  const expired = stock.items.filter((i) => i.expiredBaseQty > 0);

  const [pendingAdjRes, overduePoRes, openResvRes, openImportRes] = [
    await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM public.stock_adjustments WHERE org_id = $1 AND status = 'pending'`,
      [tenant.orgId]
    ),
    await client.query<{ total:string; id: string; supplier_name: string; expected_delivery_date: string }>(
      `SELECT count(*) OVER() AS total, po.id, s.name AS supplier_name, po.expected_delivery_date::text
       FROM public.purchase_orders po
       JOIN public.suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
       WHERE po.org_id = $1 AND po.status IN ('placed', 'partially_received')
         AND po.expected_delivery_date IS NOT NULL
         AND po.expected_delivery_date < $2::date
       ORDER BY po.expected_delivery_date ASC
       LIMIT 10`,
      [tenant.orgId, businessDate]
    ),
    await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM public.reservations WHERE org_id = $1 AND status IN ('open', 'partially_fulfilled')`,
      [tenant.orgId]
    ),
    await client.query<{
      id: string;
      total_rows: number;
      succeeded_rows: number;
      failed_rows: number;
      created_at: string | Date;
    }>(
      `SELECT id, total_rows, succeeded_rows, failed_rows, created_at
       FROM public.opening_import_batches
       WHERE org_id = $1
       ORDER BY created_at DESC
       LIMIT 5`,
      [tenant.orgId]
    ),
  ];

  const base = {
    role: tenant.businessRole,
    companyName: tenant.companyName,
    businessDate,
    counts: {
      activeProducts: stock.items.length,
      shortageProducts: shortages.length,
      lowStockProducts: lowStock.length,
      quarantinedProducts: quarantined.length,
      expiredProducts: expired.length,
      openReservations: Number(openResvRes.rows[0]?.count ?? 0),
      ...(hasCapability(tenant,"adjustments:request") ? {pendingAdjustments: Number(pendingAdjRes.rows[0]?.count ?? 0)} : {}),
      overdueDeliveries: Number(overduePoRes.rows[0]?.total ?? 0),
    },
    urgentShortages: shortages.sort((a,b)=>b.shortageBaseQty-a.shortageBaseQty).slice(0, 5).map((s) => ({
      productId: s.productId,
      sku: s.sku, baseUnit:s.baseUnit,
      name: s.name,
      shortageBaseQty: s.shortageBaseQty,
      availableBaseQty: s.availableBaseQty,
    })),
    overdueDeliveries: overduePoRes.rows.map((o) => ({
      purchaseOrderId: o.id,
      supplierName: o.supplier_name,
      expectedDeliveryDate: o.expected_delivery_date,
    })),
  };

  if (canViewSupplierPrices(tenant)) {
    const budgetRes = await client.query<{
      budget_limit_paisa: string | number;
      committed_paisa: string | number;
      spent_paisa: string | number;
    }>(
      `SELECT budget_limit_paisa, committed_paisa, spent_paisa
       FROM public.purchasing_budget_periods
       WHERE org_id = $1 AND period_month = $2`,
      [tenant.orgId, periodMonth]
    );
    const b = budgetRes.rows[0];
    const limitPaisa = b
      ? toFiniteInt(b.budget_limit_paisa, "budget_limit_paisa")
      : settings.monthlyBudgetPaisa;
    const committedPaisa = b ? toFiniteInt(b.committed_paisa, "committed_paisa") : 0;
    const spentPaisa = b ? toFiniteInt(b.spent_paisa, "spent_paisa") : 0;
    const pending = await pendingPurchases(client,tenant);
    return {
      ...base,
      pendingOrder: pending.pendingOrder,
      counts: {
        ...base.counts,
        pendingPurchaseApprovals: pending.count,
      },
      budget: {
        periodMonth,
        budgetLimitPaisa: limitPaisa,
        committedPaisa,
        spentPaisa,
        remainingPaisa: limitPaisa - committedPaisa - spentPaisa,
      },
    };
  }

  if (tenant.businessRole === "administrator") {
    return {
      ...base,
      recentImports: openImportRes.rows.map((imp) => ({
        batchId: imp.id,
        totalRows: imp.total_rows,
        succeededRows: imp.succeeded_rows,
        failedRows: imp.failed_rows,
        createdAt:
          imp.created_at instanceof Date ? imp.created_at.toISOString() : String(imp.created_at),
      })),
    };
  }

  return base;
}

export async function listAuditAndEvents(
  client: Client,
  tenant: TenantContext,
  input: {
    source?: "all" | "audit" | "approvals" | "events";
    eventType?: string;
    cursor?: string;
    limit?: number;
  } = {}, window?: typeof exportWindow) {
  requireCapability(tenant, "audit_events:read", "list audit and events");
  const limit = clampLimit(input.limit,25,window === exportWindow ? 501 : 50);
  const source = input.source ?? "all";
  // Merge three independently ordered streams. Consume only the rows emitted
  // from each stream, keeping the database window bounded on later pages.
  const positions = (input.cursor ?? "0").split(",").map(clampOffset);
  if (![1,3].includes(positions.length)) throw new DomainValidationError("Invalid history cursor.");
  const offsets = {audit:positions[0],approval:positions[1] ?? 0,event:positions[2] ?? 0};
  const canPrices = canViewSupplierPrices(tenant);
  const items: Array<{
    source: "audit" | "approval" | "event";
    id: string;
    eventType: string;
    entityType: string;
    entityId: string;
    actorUserId: string;
    createdAt: string;
    summary: Record<string, unknown>;
  }> = [];

  if (source === "all" || source === "audit") {
    const aRes = await client.query<{
      id: string;
      action: string;
      entity_type: string;
      entity_id: string;
      actor_user_id: string;
      reason: string | null;
      after_json: Record<string, unknown> | null;
      created_at: string | Date;
    }>(
      `SELECT id, action, entity_type, entity_id, actor_user_id, reason, after_json, created_at
       FROM public.business_audit_log
       WHERE org_id = $1
         AND ($2::text IS NULL OR action = $2)
         AND ($4::boolean OR entity_type <> 'reservation')
       ORDER BY created_at DESC, id DESC
       LIMIT $3 OFFSET $5`,
      [tenant.orgId, input.eventType ?? null, limit+1, hasCapability(tenant, "reservations:read"), offsets.audit]
    );
    for (const r of aRes.rows) {
      // Audit is also reachable from export. Do not reintroduce private details
      // through free-form commercial reasons or reservation customer IDs.
      const details = { ...(r.after_json ?? {}) };
      if (!canViewCustomerIdentity(tenant)) delete details.customerId;
      const commercial = r.entity_type === "supplier" || r.entity_type === "purchase_order";
      if (!commercial || canPrices) details.reason = r.reason ?? "";
      items.push({
        source: "audit",
        id: r.id,
        eventType: r.action,
        entityType: r.entity_type,
        entityId: r.entity_id,
        actorUserId: r.actor_user_id,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        summary: projectPurchasingRecordForRole(
          details,
          tenant
        ),
      });
    }
  }

  if (source === "all" || source === "approvals") {
    const apRes = await client.query<{
      id: string;
      entity_type: string;
      entity_id: string;
      decision: string;
      actor_user_id: string;
      self_approved: boolean;
      reason: string;
      snapshot_json: Record<string, unknown>;
      created_at: string | Date;
    }>(
      `SELECT id, entity_type, entity_id, decision, actor_user_id, self_approved, reason, snapshot_json, created_at
       FROM public.approval_history
       WHERE org_id = $1
         AND ($3::text IS NULL OR entity_type || '.' || decision = $3)
         AND ($4::boolean OR entity_type <> 'price_revision')
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $5`,
      [tenant.orgId, limit+1, input.eventType ?? null, canPrices, offsets.approval]
    );
    for (const r of apRes.rows) {
      items.push({
        source: "approval",
        id: r.id,
        eventType: `${r.entity_type}.${r.decision}`,
        entityType: r.entity_type,
        entityId: r.entity_id,
        actorUserId: r.actor_user_id,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        summary: projectPurchasingRecordForRole(
          {
            decision: r.decision,
            selfApproved: r.self_approved,
            ...(canPrices || r.entity_type === "stock_adjustment"
              ? { reason: r.reason, ...r.snapshot_json }
              : {}),
          },
          tenant
        ),
      });
    }
  }

  if (source === "all" || source === "events") {
    const evRes = await client.query<{
      event_id: string;
      event_type: string;
      subject_id: string;
      payload: Record<string, unknown>;
      created_at: string | Date;
    }>(
      `SELECT event_id::text, event_type, subject_id, payload, created_at
       FROM public.event_outbox
       WHERE org_id = $1
         AND ($2::text IS NULL OR event_type = $2)
         AND event_type = ANY($4::text[])
       ORDER BY created_at DESC, seq DESC
       LIMIT $3 OFFSET $5`,
      [tenant.orgId, input.eventType ?? null, limit+1, EVENT_NAMES.filter(name => canReceiveEvent(tenant, name)), offsets.event]
    );
    for (const r of evRes.rows) {
      if (!isKnownEventName(r.event_type)) continue;
      const payload = EVENT_PAYLOAD_SCHEMAS[r.event_type].safeParse(r.payload);
      if (!payload.success) continue;
      const occurrence = projectEventForTenant({
        eventId: r.event_id, name: r.event_type, timestamp: String(r.created_at), data: payload.data,
      }, tenant);
      if (!occurrence) continue;
      items.push({
        source: "event",
        id: r.event_id,
        eventType: r.event_type,
        entityType: "event_outbox",
        entityId: r.subject_id,
        actorUserId: "system",
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        summary: occurrence.data,
      });
    }
  }

  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const page = items.slice(0,limit);
  for (const row of page) offsets[row.source]++;
  return { items: page, nextCursor: items.length>limit ? Object.values(offsets).join(",") : null };
}

// Only projected service records reach this serializer. Role-specific headers
// stay consistent for empty exports and never imply access to restricted fields.
const exportColumns = {
  stock: ["sku", "name", "baseUnit", "physicalBaseQty", "sellableBaseQty", "reservedBaseQty",
    "availableBaseQty", "quarantinedBaseQty", "expiredBaseQty", "shortageBaseQty", "reorderMinBaseQty"],
  reservations: ["reservationId", "orderRef", "productId", "sku", "productName", "status",
    "requestedBaseQty", "fulfilledBaseQty", "remainingBaseQty", "version", "createdAt"],
  purchase_orders: ["purchaseOrderId", "supplierId", "supplierName", "status", "supplierEstablished",
    "expectedDeliveryDate", "requiresOwnerApproval", "version", "createdAt"],
  suppliers: ["supplierId", "name", "contactName", "phone", "isEstablished", "defaultLeadTimeDays"],
  customers: ["id", "name", "area", "isActive"],
  audit_log: ["id", "eventType", "entityType", "entityId", "actorUserId", "createdAt"],
};
type ExportEntity = keyof typeof exportColumns;
type ExportRecord = Record<string, unknown>;

function csvColumns(entity: ExportEntity, tenant: TenantContext) {
  const headers = [...exportColumns[entity]];
  if (entity === "customers" && canViewCustomerPhone(tenant)) headers.push("phone");
  if (entity === "reservations" && canViewCustomerIdentity(tenant)) {
    headers.push("customerId", "customerName", "customerArea", "customerIsActive");
    if (canViewCustomerPhone(tenant)) headers.push("customerPhone");
  }
  if (entity === "purchase_orders" && canViewSupplierPrices(tenant)) {
    headers.push("totalPaisa", "committedPaisa", "spentPaisa", "cancelledPaisa", "budgetPeriodMonth",
      "approvalReason", "overBudgetApproved", "overBudgetAuthorizedPaisa");
  }
  return headers;
}

function csvRecord(row: ExportRecord, headers: string[]) {
  const projected = row.customer as ReturnType<typeof projectCustomerForRole> | undefined;
  const customer = projected && "name" in projected ? projected : undefined;
  const fields: ExportRecord = {
    ...row,
    customerId: customer?.id,
    customerName: customer?.name,
    customerArea: customer?.area,
    customerIsActive: customer?.isActive,
    customerPhone: customer?.phone,
  };
  return headers.map(key => sanitizeCsvCell(fields[key])).join(",");
}

type ExportResult = { entity: ExportEntity; rowCount: number; nextCursor?: string; truncated: boolean } & (
  | { format: "json"; records: ExportRecord[]; csv?: never }
  | { format: "csv"; csv: string; records?: never }
);

export async function exportCompanyData(
  client: Client,
  tenant: TenantContext,
  input: {
    entity: ExportEntity;
    cursor?: string;
    format: "json" | "csv";
    limit?: number;
  }
): Promise<ExportResult> {
  requireCapability(tenant, "company_data:export", "export company data");
  const limit = clampLimit(input.limit, 100, 500);

  const offset = clampOffset(input.cursor);
  let records: ExportRecord[];
  if (input.entity === "stock") {
    const res = await listStock(client, tenant, { limit: limit + 1, cursor: input.cursor }, exportWindow);
    records = res.items.map((i) => ({
      sku: i.sku,
      name: i.name,
      baseUnit: i.baseUnit,
      physicalBaseQty: i.physicalBaseQty,
      sellableBaseQty: i.sellableBaseQty,
      reservedBaseQty: i.reservedBaseQty,
      availableBaseQty: i.availableBaseQty,
      quarantinedBaseQty: i.quarantinedBaseQty,
      expiredBaseQty: i.expiredBaseQty,
      shortageBaseQty: i.shortageBaseQty,
      reorderMinBaseQty: i.reorderMinBaseQty,
    }));
  } else if (input.entity === "reservations") {
    const res = await listReservationsForRole(client, tenant, { limit: limit + 1, cursor: input.cursor }, exportWindow);
    records = res.items;
  } else if (input.entity === "purchase_orders") {
    const res = await listOrGetPurchaseOrders(client, tenant, { limit: limit + 1, cursor: input.cursor }, exportWindow);
    records = res.items;
  } else if (input.entity === "suppliers") {
    const res = await listSuppliersForRole(client, tenant, { limit: limit + 1, cursor: input.cursor }, exportWindow);
    records = res.items.map((s) => ({
      supplierId: s.supplierId,
      name: s.name,
      contactName: s.contactName,
      phone: s.phone,
      isEstablished: s.isEstablished,
      defaultLeadTimeDays: s.defaultLeadTimeDays,
    }));
  } else if (input.entity === "customers") {
    records = await listCustomersForRole(client, tenant, limit + 1, offset);
  } else {
    const aRes = await listAuditAndEvents(client, tenant, { source: "audit", limit: limit + 1, cursor: input.cursor }, exportWindow);
    records = aRes.items.map((i) => ({
      id: i.id,
      eventType: i.eventType,
      entityType: i.entityType,
      entityId: i.entityId,
      actorUserId: i.actorUserId,
      createdAt: i.createdAt,
    }));
  }

  const headers = csvColumns(input.entity, tenant);
  const csv = [headers.map(sanitizeCsvCell).join(",")];
  const encoder = new TextEncoder();
  const maxBytes = 1024 * 1024;
  let jsonBytes = 2; // Array brackets
  let csvBytes = encoder.encode(csv[0]).length;
  let rowCount = 0;
  for (const record of records.slice(0, limit)) {
    jsonBytes += encoder.encode(JSON.stringify(record)).length + (rowCount ? 1 : 0);
    if (jsonBytes > maxBytes) break;
    if (input.format === "csv") {
      const line = csvRecord(record, headers);
      csvBytes += encoder.encode(line).length + 1;
      if (csvBytes > maxBytes) break;
      csv.push(line);
    }
    rowCount++;
  }
  const summary = { entity: input.entity, rowCount, truncated: rowCount < records.length,
    ...(rowCount && rowCount < records.length ? {nextCursor:String(offset+rowCount)} : {}) };
  if (input.format === "json") {
    return { ...summary, format: "json" as const, records: records.slice(0, rowCount) };
  }
  return { ...summary, format: "csv" as const, csv: csv.join("\n") };
}
