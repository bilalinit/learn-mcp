import type { Client } from "pg";
import { z } from "zod";
import { validateTenantSegment, type TenantContext } from "../auth/tenant";
import { ClientSafeDatabaseError } from "./client";
import {
  thresholdMonthOf,
} from "../events/payloads";
import {
  appendEventsForCreatedOrders,
  getMonthlySalesTotal,
  monthStartOf,
} from "./events";
import {
  buildUnseededHint,
  companyHasSeededSalesData,
  formatUsd,
  normalizeRowLimit,
  parseIsoDateRange,
  parseIsoDateString,
  roundMoney,
  toFiniteInt,
} from "./format";

export const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CREATABLE_ORDER_STATUSES = ["pending", "confirmed"] as const;
export type CreatableOrderStatus = (typeof CREATABLE_ORDER_STATUSES)[number];

const cursorPayloadSchema = z.strictObject({
  d: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  id: z.string().min(1).max(128),
});

export const orderSummaryRowSchema = z.object({
  orderId: z.string(),
  orderDate: z.string(),
  status: z.enum(ORDER_STATUSES),
  customerId: z.string(),
  customerName: z.string(),
  lineCount: z.number().int().min(0),
  totalQuantity: z.number().int().min(0),
  orderTotal: z.number().min(0),
});

export type OrderSummaryRow = z.infer<typeof orderSummaryRowSchema>;

export interface ListOrdersResult {
  companyId: string;
  companyName: string;
  seeded: boolean;
  returned: number;
  hasMore: boolean;
  nextCursor?: string;
  orders: OrderSummaryRow[];
  summary: string;
}

export type ListOrdersOutcome =
  | { ok: true; data: ListOrdersResult }
  | { ok: false; message: string };

export function encodeOrdersCursor(orderDate: string, orderId: string): string {
  const bytes = new TextEncoder().encode(
    JSON.stringify({ d: orderDate, id: orderId })
  );
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeOrdersCursor(
  rawCursor: string
): { orderDate: string; orderId: string } | null {
  const trimmed = rawCursor.trim();
  if (trimmed.length === 0 || trimmed.length > 256 || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return null;
  }
  try {
    const base64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const pad = base64.length % 4 === 0 ? "" : "=".repeat(4 - (base64.length % 4));
    const binary = atob(base64 + pad);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsedJson = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    const validated = cursorPayloadSchema.safeParse(parsedJson);
    if (!validated.success) {
      return null;
    }
    const validDate = parseIsoDateString(validated.data.d);
    if (!validDate) {
      return null;
    }
    return {
      orderDate: validDate,
      orderId: validated.data.id,
    };
  } catch {
    return null;
  }
}

/**
 * List orders for the verified company with optional date, customer, product (`EXISTS`),
 * and status filters plus deterministic keyset pagination on `(order_date DESC, order_id DESC)`.
 */
export async function listOrdersForTenant(
  client: Client,
  tenant: TenantContext,
  options: {
    startDate?: string;
    endDate?: string;
    customerId?: string;
    productId?: string;
    status?: OrderStatus;
    limit: number;
    cursor?: string;
  }
): Promise<ListOrdersOutcome> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeLimit = normalizeRowLimit(options.limit);

  const dateRange = parseIsoDateRange(options.startDate, options.endDate);
  if (!dateRange.ok) {
    return dateRange;
  }
  const startDate = dateRange.startDate ?? null;
  const endDate = dateRange.endDate ?? null;

  let cursorDate: string | null = null;
  let cursorOrderId: string | null = null;
  if (options.cursor !== undefined) {
    const decoded = decodeOrdersCursor(options.cursor);
    if (!decoded) {
      return {
        ok: false,
        message: "Invalid pagination cursor. Omit cursor to start from the first page of list_orders.",
      };
    }
    cursorDate = decoded.orderDate;
    cursorOrderId = decoded.orderId;
  }

  const customerId = options.customerId?.trim() || null;
  const productId = options.productId?.trim() || null;
  const status = options.status ?? null;

  const res = await client.query<Record<string, unknown>>(
    `SELECT
       o.order_id,
       o.order_date::text AS order_date,
       o.status,
       o.customer_id,
       cu.name AS customer_name,
       COUNT(oi.line_number)::int AS line_count,
       COALESCE(SUM(oi.quantity), 0)::bigint AS total_quantity,
       ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2) AS order_total
     FROM public.orders AS o
     JOIN public.customers AS cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     LEFT JOIN public.order_items AS oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.order_date >= $2::date)
       AND ($3::date IS NULL OR o.order_date <= $3::date)
       AND ($4::text IS NULL OR o.customer_id = $4::text)
       AND ($5::text IS NULL OR o.status = $5::text)
       AND (
         $6::text IS NULL
         OR EXISTS (
           SELECT 1
           FROM public.order_items AS oi_filter
           WHERE oi_filter.org_id = o.org_id
             AND oi_filter.order_id = o.order_id
             AND oi_filter.product_id = $6::text
         )
       )
       AND (
         $7::date IS NULL
         OR (o.order_date, o.order_id) < ($7::date, $8::text)
       )
     GROUP BY o.order_id, o.order_date, o.status, o.customer_id, cu.name
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $9`,
    [
      safeOrgId,
      startDate,
      endDate,
      customerId,
      status,
      productId,
      cursorDate,
      cursorOrderId,
      safeLimit + 1,
    ]
  );

  if (res.rows.length === 0 && cursorDate === null) {
    const seeded = await companyHasSeededSalesData(client, safeOrgId, false);
    if (!seeded) {
      return {
        ok: true,
        data: {
          companyId: safeOrgId,
          companyName: tenant.companyName,
          seeded: false,
          returned: 0,
          hasMore: false,
          orders: [],
          summary: buildUnseededHint(tenant),
        },
      };
    }
  }

  const hasMore = res.rows.length > safeLimit;
  const pageRows = hasMore ? res.rows.slice(0, safeLimit) : res.rows;

  const orders: OrderSummaryRow[] = pageRows.map((r) => ({
    orderId: String(r.order_id),
    orderDate: String(r.order_date),
    status: String(r.status) as OrderStatus,
    customerId: String(r.customer_id),
    customerName: String(r.customer_name),
    lineCount: toFiniteInt(r.line_count, "line_count"),
    totalQuantity: toFiniteInt(r.total_quantity, "total_quantity"),
    orderTotal: roundMoney(r.order_total, "order_total"),
  }));

  const lastRow = orders[orders.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeOrdersCursor(lastRow.orderDate, lastRow.orderId)
      : undefined;

  const pageTotal = orders.reduce((sum, row) => sum + row.orderTotal, 0);
  const summary =
    orders.length === 0
      ? `[${tenant.companyName}] Found 0 matching orders.`
      : `[${tenant.companyName}] Returned ${orders.length} order(s) (page subtotal ${formatUsd(pageTotal)}${hasMore ? "; more orders available via nextCursor" : "; end of results"}).`;

  return {
    ok: true,
    data: {
      companyId: safeOrgId,
      companyName: tenant.companyName,
      seeded: true,
      returned: orders.length,
      hasMore,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      orders,
      summary,
    },
  };
}

export const createdOrderItemSchema = z.object({
  lineNumber: z.number().int().min(1),
  productId: z.string(),
  sku: z.string(),
  name: z.string(),
  quantity: z.number().int().min(1),
  unitPrice: z.number().min(0),
  lineTotal: z.number().min(0),
});

export type CreatedOrderItem = z.infer<typeof createdOrderItemSchema>;

export interface CreateOrderResult {
  companyId: string;
  companyName: string;
  orderId: string;
  orderDate: string;
  status: CreatableOrderStatus;
  customerId: string;
  customerName: string;
  lineCount: number;
  totalQuantity: number;
  orderTotal: number;
  items: CreatedOrderItem[];
  alreadyExisted?: boolean;
  summary: string;
}

export type CreateOrderOutcome =
  | { ok: true; data: CreateOrderResult; eventSeqs?: number[] }
  | { ok: false; message: string };

async function loadExistingOrderForTenant(
  client: Client,
  safeOrgId: string,
  tenant: TenantContext,
  orderId: string
): Promise<CreateOrderResult | null> {
  const orderRes = await client.query<{
    order_id: string;
    order_date: string;
    status: string;
    customer_id: string;
    customer_name: string;
  }>(
    `SELECT
       o.order_id,
       o.order_date::text AS order_date,
       o.status,
       o.customer_id,
       cu.name AS customer_name
     FROM public.orders AS o
     JOIN public.customers AS cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_id = $2
     LIMIT 1`,
    [safeOrgId, orderId]
  );
  const existingOrder = orderRes.rows[0];
  if (!existingOrder) {
    return null;
  }

  const itemsRes = await client.query<{
    line_number: number;
    product_id: string;
    sku: string;
    name: string;
    quantity: number;
    unit_price: string;
  }>(
    `SELECT
       oi.line_number,
       oi.product_id,
       p.sku,
       p.name,
       oi.quantity,
       oi.unit_price::text AS unit_price
     FROM public.order_items AS oi
     JOIN public.products AS p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1 AND oi.order_id = $2
     ORDER BY oi.line_number ASC`,
    [safeOrgId, orderId]
  );

  const items: CreatedOrderItem[] = itemsRes.rows.map((row) => {
    const quantity = toFiniteInt(row.quantity, "quantity");
    const unitPrice = roundMoney(row.unit_price, "unit_price");
    return {
      lineNumber: toFiniteInt(row.line_number, "line_number"),
      productId: String(row.product_id),
      sku: String(row.sku),
      name: String(row.name),
      quantity,
      unitPrice,
      lineTotal: roundMoney(quantity * unitPrice, "line_total"),
    };
  });

  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
  const orderTotal = roundMoney(
    items.reduce((sum, item) => sum + item.lineTotal, 0),
    "order_total"
  );
  const status: CreatableOrderStatus =
    existingOrder.status === "confirmed" ? "confirmed" : "pending";

  return {
    companyId: safeOrgId,
    companyName: tenant.companyName,
    orderId: String(existingOrder.order_id),
    orderDate: String(existingOrder.order_date),
    status,
    customerId: String(existingOrder.customer_id),
    customerName: String(existingOrder.customer_name),
    lineCount: items.length,
    totalQuantity,
    orderTotal,
    items,
    alreadyExisted: true,
    summary: `[${tenant.companyName}] Order ${existingOrder.order_id} (${status}) for ${existingOrder.customer_name} on ${existingOrder.order_date} was already recorded (${items.length} line(s), ${totalQuantity} unit(s), total ${formatUsd(orderTotal)}); skipped duplicate creation.`,
  };
}

/**
 * Create a new sales order and its atomic `order_items` inside the caller's
 * `forTenant` transaction, validating ownership and copying `catalog_price` server-side.
 * When `idempotencyOrderId` is provided (for `submit_draft`), returns the existing order
 * without creating duplicates if a previous attempt already committed to Neon.
 */
export async function createOrderForTenant(
  client: Client,
  tenant: TenantContext,
  input: {
    customerId: string;
    orderDate?: string;
    status: CreatableOrderStatus;
    items: Array<{ productId: string; quantity: number }>;
    idempotencyOrderId?: string;
  }
): Promise<CreateOrderOutcome> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);

  if (input.idempotencyOrderId) {
    const safeOrderId = validateTenantSegment(
      "idempotencyOrderId",
      input.idempotencyOrderId
    );
    const existing = await loadExistingOrderForTenant(
      client,
      safeOrgId,
      tenant,
      safeOrderId
    );
    if (existing) {
      return { ok: true, data: existing };
    }
  }

  const rawDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
  const orderDate = parseIsoDateString(rawDate);
  if (!orderDate) {
    return {
      ok: false,
      message: `Invalid orderDate "${rawDate}". Expected a valid YYYY-MM-DD calendar date.`,
    };
  }

  const seenProducts = new Set<string>();
  const productIds: string[] = [];
  for (const item of input.items) {
    const pid = item.productId.trim();
    if (seenProducts.has(pid)) {
      return {
        ok: false,
        message: `Duplicate productId "${pid}" in items. Combine quantities into a single line per productId.`,
      };
    }
    seenProducts.add(pid);
    productIds.push(pid);
  }

  const customerRes = await client.query<{ customer_id: string; name: string }>(
    `SELECT customer_id, name
     FROM public.customers
     WHERE org_id = $1 AND customer_id = $2
     LIMIT 1`,
    [safeOrgId, input.customerId.trim()]
  );
  const customer = customerRes.rows[0];
  if (!customer) {
    // Lesson 19.10: identical error whether missing or owned by another company.
    return {
      ok: false,
      message: `Customer "${input.customerId.trim()}" was not found for your company.`,
    };
  }

  const productsRes = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    catalog_price: string;
  }>(
    `SELECT product_id, sku, name, catalog_price::text
     FROM public.products
     WHERE org_id = $1
       AND product_id = ANY($2::text[])
       AND is_active = true`,
    [safeOrgId, productIds]
  );

  const productById = new Map(
    productsRes.rows.map((row) => [row.product_id, row])
  );
  const missingOrInactive = productIds
    .filter((pid) => !productById.has(pid))
    .sort((a, b) => a.localeCompare(b, "en"));

  if (missingOrInactive.length > 0) {
    // Lesson 19.10: identical error whether missing, inactive, or owned by another company.
    return {
      ok: false,
      message: `One or more products were not found or are inactive for your company: ${missingOrInactive.join(", ")}.`,
    };
  }

  // Events (Step 16): read the month total BEFORE inserting so the threshold
  // crossing check inside appendEventsForCreatedOrders sees before -> after.
  // The partial unique index on the outbox arbitrates concurrent crossings.
  const eventMonth = thresholdMonthOf(orderDate);
  const monthTotalBefore = await getMonthlySalesTotal(
    client,
    safeOrgId,
    monthStartOf(eventMonth)
  );

  const orderId = input.idempotencyOrderId
    ? validateTenantSegment("idempotencyOrderId", input.idempotencyOrderId)
    : `ord_${orderDate.slice(0, 4)}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

  if (input.idempotencyOrderId) {
    const insertedOrderRes = await client.query<{ order_id: string }>(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       VALUES ($1, $2, $3, $4::date, $5)
       ON CONFLICT (org_id, order_id) DO NOTHING
       RETURNING order_id`,
      [safeOrgId, orderId, customer.customer_id, orderDate, input.status]
    );

    if (insertedOrderRes.rows.length === 0) {
      const existing = await loadExistingOrderForTenant(
        client,
        safeOrgId,
        tenant,
        orderId
      );
      if (existing) {
        return { ok: true, data: existing };
      }
      throw new ClientSafeDatabaseError(
        `Order "${orderId}" conflicted during concurrent submission. Retry submit_draft.`
      );
    }
  } else {
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       VALUES ($1, $2, $3, $4::date, $5)`,
      [safeOrgId, orderId, customer.customer_id, orderDate, input.status]
    );
  }

  const lineNumbers = input.items.map((_, index) => index + 1);
  const quantities = input.items.map((item) => item.quantity);

  const insertedItemsRes = await client.query<{
    line_number: number;
    product_id: string;
    quantity: number;
    unit_price: string;
  }>(
    `INSERT INTO public.order_items (
       org_id, order_id, line_number, product_id, quantity, unit_price
     )
     SELECT
       $1,
       $2,
       t.line_number,
       p.product_id,
       t.quantity,
       p.catalog_price
     FROM UNNEST($3::int[], $4::text[], $5::int[])
       AS t(line_number, product_id, quantity)
     JOIN public.products AS p
       ON p.org_id = $1
      AND p.product_id = t.product_id
      AND p.is_active = true
     WHERE p.org_id = $1
     ORDER BY t.line_number ASC
     RETURNING line_number, product_id, quantity, unit_price::text`,
    [safeOrgId, orderId, lineNumbers, productIds, quantities]
  );

  if (insertedItemsRes.rows.length !== input.items.length) {
    const insertedProductIds = new Set(
      insertedItemsRes.rows.map((row) => row.product_id)
    );
    const missingNow = productIds
      .filter((pid) => !insertedProductIds.has(pid))
      .sort((a, b) => a.localeCompare(b, "en"));
    throw new ClientSafeDatabaseError(
      `One or more products were not found or are inactive for your company: ${missingNow.join(", ")}.`
    );
  }

  const items: CreatedOrderItem[] = insertedItemsRes.rows.map((row) => {
    const product = productById.get(row.product_id)!;
    const quantity = toFiniteInt(row.quantity, "quantity");
    const unitPrice = roundMoney(row.unit_price, "unit_price");
    return {
      lineNumber: toFiniteInt(row.line_number, "line_number"),
      productId: row.product_id,
      sku: product.sku,
      name: product.name,
      quantity,
      unitPrice,
      lineTotal: roundMoney(quantity * unitPrice, "line_total"),
    };
  });

  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
  const orderTotal = roundMoney(
    items.reduce((sum, item) => sum + item.lineTotal, 0),
    "order_total"
  );

  // Transactional outbox: written in this same transaction, after the order
  // and its items, so a rollback can never announce an order. Callers publish
  // the returned seqs to the events queue only after the transaction commits.
  const eventSeqs = await appendEventsForCreatedOrders(
    client,
    safeOrgId,
    [
      {
        orderId,
        customerId: customer.customer_id,
        customerName: customer.name,
        orderDate,
        status: input.status,
        orderTotal,
        lineCount: items.length,
        // Creatable statuses are pending/confirmed, so this order always
        // counts toward its month's threshold total.
        countsTowardMonthlyTotal: true,
      },
    ],
    new Map([[eventMonth, monthTotalBefore]])
  );

  return {
    ok: true,
    data: {
      companyId: safeOrgId,
      companyName: tenant.companyName,
      orderId,
      orderDate,
      status: input.status,
      customerId: customer.customer_id,
      customerName: customer.name,
      lineCount: items.length,
      totalQuantity,
      orderTotal,
      items,
      summary: `[${tenant.companyName}] Created order ${orderId} (${input.status}) for ${customer.name} on ${orderDate}: ${items.length} line(s), ${totalQuantity} unit(s), total ${formatUsd(orderTotal)}.`,
    },
    eventSeqs,
  };
}

export const orderFormCustomerOptionSchema = z.object({
  customerId: z.string(),
  name: z.string(),
  city: z.string(),
});

export const orderFormProductOptionSchema = z.object({
  productId: z.string(),
  sku: z.string(),
  name: z.string(),
  catalogPrice: z.number().min(0),
});

export type OrderFormCustomerOption = z.infer<typeof orderFormCustomerOptionSchema>;
export type OrderFormProductOption = z.infer<typeof orderFormProductOptionSchema>;

export interface OrderFormOptionsResult {
  companyId: string;
  companyName: string;
  seeded: boolean;
  defaultOrderDate: string;
  defaultStatus: CreatableOrderStatus;
  preselectedCustomerId?: string;
  customers: OrderFormCustomerOption[];
  products: OrderFormProductOption[];
  customersTruncated: boolean;
  productsTruncated: boolean;
  summary: string;
}

export type OrderFormOptionsOutcome =
  | { ok: true; data: OrderFormOptionsResult }
  | { ok: false; message: string };

const ORDER_FORM_OPTIONS_LIMIT = 100;

/**
 * Load compact customer and active product options strictly for the verified
 * company so the OrderForm widget can populate dropdowns without exposing cross-tenant IDs.
 */
export async function getOrderFormOptionsForTenant(
  client: Client,
  tenant: TenantContext,
  options: {
    customerId?: string;
    orderDate?: string;
    status?: CreatableOrderStatus;
  }
): Promise<OrderFormOptionsOutcome> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);

  const rawDate = options.orderDate ?? new Date().toISOString().slice(0, 10);
  const defaultOrderDate = parseIsoDateString(rawDate);
  if (!defaultOrderDate) {
    return {
      ok: false,
      message: `Invalid orderDate "${rawDate}". Expected a valid YYYY-MM-DD calendar date.`,
    };
  }

  const defaultStatus: CreatableOrderStatus = options.status ?? "pending";
  const requestedCustomerId = options.customerId?.trim() || undefined;

  const [customersRes, productsRes] = await Promise.all([
    client.query<{ customer_id: string; name: string; city: string }>(
      `SELECT customer_id, name, city
       FROM public.customers
       WHERE org_id = $1
       ORDER BY name ASC, customer_id ASC
       LIMIT $2`,
      [safeOrgId, ORDER_FORM_OPTIONS_LIMIT + 1]
    ),
    client.query<{
      product_id: string;
      sku: string;
      name: string;
      catalog_price: string;
    }>(
      `SELECT product_id, sku, name, catalog_price::text
       FROM public.products
       WHERE org_id = $1 AND is_active = true
       ORDER BY sku ASC, product_id ASC
       LIMIT $2`,
      [safeOrgId, ORDER_FORM_OPTIONS_LIMIT + 1]
    ),
  ]);

  const customersTruncated = customersRes.rows.length > ORDER_FORM_OPTIONS_LIMIT;
  const productsTruncated = productsRes.rows.length > ORDER_FORM_OPTIONS_LIMIT;

  const customers: OrderFormCustomerOption[] = (
    customersTruncated
      ? customersRes.rows.slice(0, ORDER_FORM_OPTIONS_LIMIT)
      : customersRes.rows
  ).map((row) => ({
    customerId: String(row.customer_id),
    name: String(row.name),
    city: String(row.city),
  }));

  const products: OrderFormProductOption[] = (
    productsTruncated
      ? productsRes.rows.slice(0, ORDER_FORM_OPTIONS_LIMIT)
      : productsRes.rows
  ).map((row) => ({
    productId: String(row.product_id),
    sku: String(row.sku),
    name: String(row.name),
    catalogPrice: roundMoney(row.catalog_price, "catalog_price"),
  }));

  if (requestedCustomerId) {
    const inPage = customers.some((c) => c.customerId === requestedCustomerId);
    if (!inPage) {
      const directRes = await client.query<{
        customer_id: string;
        name: string;
        city: string;
      }>(
        `SELECT customer_id, name, city
         FROM public.customers
         WHERE org_id = $1 AND customer_id = $2
         LIMIT 1`,
        [safeOrgId, requestedCustomerId]
      );
      const found = directRes.rows[0];
      if (!found) {
        return {
          ok: false,
          message: `Customer "${requestedCustomerId}" was not found for your company.`,
        };
      }
      customers.unshift({
        customerId: String(found.customer_id),
        name: String(found.name),
        city: String(found.city),
      });
    }
  }

  if (customers.length === 0 && products.length === 0) {
    const seeded = await companyHasSeededSalesData(client, safeOrgId, false);
    if (!seeded) {
      return {
        ok: true,
        data: {
          companyId: safeOrgId,
          companyName: tenant.companyName,
          seeded: false,
          defaultOrderDate,
          defaultStatus,
          customers: [],
          products: [],
          customersTruncated: false,
          productsTruncated: false,
          summary: buildUnseededHint(tenant),
        },
      };
    }
  }

  return {
    ok: true,
    data: {
      companyId: safeOrgId,
      companyName: tenant.companyName,
      seeded: true,
      defaultOrderDate,
      defaultStatus,
      ...(requestedCustomerId ? { preselectedCustomerId: requestedCustomerId } : {}),
      customers,
      products,
      customersTruncated,
      productsTruncated,
      summary: `[${tenant.companyName}] Order form ready with ${customers.length}${customersTruncated ? "+" : ""} customer(s) and ${products.length}${productsTruncated ? "+" : ""} active product(s).`,
    },
  };
}
