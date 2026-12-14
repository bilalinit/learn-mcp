import type { Client } from "pg";
import { z } from "zod";
import { validateTenantSegment, type TenantContext } from "../auth/tenant";
import {
  buildUnseededHint,
  cancelledScopeLabel,
  companyHasSeededSalesData,
  formatUsd,
  normalizeRowLimit,
  parseIsoDateRange,
  roundMoney,
  toFiniteInt,
  toFiniteNumber,
} from "./format";

export interface SalesDateRange {
  startDate?: string;
  endDate?: string;
}

export const SALES_SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SalesSummaryGroup = (typeof SALES_SUMMARY_GROUPS)[number];

export const BUSINESS_QUESTION_IDS = [
  "monthly_revenue",
  "top_products_by_revenue",
  "top_customers_by_spend",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_breakdown",
  "average_order_value",
  "repeat_vs_one_time_customers",
  "price_drift_from_catalog",
  "products_without_orders",
] as const;

export type BusinessQuestionId = (typeof BUSINESS_QUESTION_IDS)[number];

export const businessQuestionRowSchema = z.object({
  label: z.string().describe("Human-readable label identifying this result row."),
  month: z.string().optional().describe("Sales month in YYYY-MM format."),
  productId: z.string().optional().describe("Company-scoped product identifier."),
  sku: z.string().optional().describe("Canonical product SKU."),
  productName: z.string().optional().describe("Canonical product name."),
  categoryId: z.string().optional().describe("Company-scoped category identifier."),
  categoryName: z.string().optional().describe("Canonical product category name."),
  customerId: z.string().optional().describe("Company-scoped customer identifier."),
  customerName: z.string().optional().describe("Customer display name."),
  city: z.string().optional().describe("Canonical customer city from public.customers."),
  status: z.string().optional().describe("Order status."),
  segment: z.string().optional().describe("Customer cohort segment (repeat or one_time)."),
  orderId: z.string().optional().describe("Order identifier."),
  orderDate: z.string().optional().describe("Order date in YYYY-MM-DD format."),
  isActive: z.boolean().optional().describe("Whether the catalog product is active."),
  orderCount: z.number().int().min(0).optional().describe("Distinct order count."),
  lineCount: z.number().int().min(0).optional().describe("Order line item count."),
  customerCount: z.number().int().min(0).optional().describe("Distinct customer count."),
  productCount: z.number().int().min(0).optional().describe("Distinct product count."),
  unitsSold: z.number().int().min(0).optional().describe("Total units sold."),
  quantity: z.number().int().min(0).optional().describe("Line item quantity ordered."),
  revenue: z.number().optional().describe("Sales revenue using historical unit_price paid."),
  totalSpend: z.number().optional().describe("Total customer spend across orders."),
  totalRevenue: z.number().optional().describe("Total revenue across matching orders."),
  averageOrderValue: z.number().optional().describe("Average revenue per distinct order."),
  taxRate: z.number().optional().describe("Category tax rate as decimal fraction (0..1)."),
  catalogPrice: z.number().optional().describe("Current catalog unit price on public.products."),
  historicalUnitPrice: z
    .number()
    .optional()
    .describe("Unit price recorded at sale time on public.order_items."),
  unitPriceDiff: z
    .number()
    .optional()
    .describe("Signed unit price difference (historicalUnitPrice - catalogPrice)."),
  revenueDifference: z
    .number()
    .optional()
    .describe("Signed line revenue variance vs current catalog price."),
});

export type BusinessQuestionRow = z.infer<typeof businessQuestionRowSchema>;

export interface BusinessQuestionResult {
  companyId: string;
  companyName: string;
  question: BusinessQuestionId;
  includeCancelled: boolean;
  limit: number;
  seeded: boolean;
  rowCount: number;
  rows: BusinessQuestionRow[];
  summary: string;
}

export interface NormalizedProductRevenueRow {
  productId: string;
  sku: string;
  productName: string;
  categoryName: string;
  catalogPrice: number;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

export interface NormalizedProductRevenueResult {
  items: NormalizedProductRevenueRow[];
  totalGroupCount: number;
  fullPeriodUnitsSold: number;
  fullPeriodRevenue: number;
}

export interface WindowedSummaryResult {
  rows: BusinessQuestionRow[];
  totalGroupCount: number;
  fullPeriodUnitsSold: number;
  fullPeriodRevenue: number;
  summaryNote: string;
}

export interface NormalizedCityRevenueRow {
  city: string;
  customerCount: number;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

/**
 * Query top products ranked by normalized 3NF line revenue strictly scoped to `orgId`,
 * computing full-period SQL window totals across all matching products before `LIMIT $3`.
 */
export async function queryNormalizedTopProducts(
  client: Client,
  orgId: string,
  includeCancelled: boolean,
  limit: number,
  dateRange?: SalesDateRange
): Promise<NormalizedProductRevenueResult> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const safeLimit = normalizeRowLimit(limit);
  const startDate = dateRange?.startDate ?? null;
  const endDate = dateRange?.endDate ?? null;
  const res = await client.query<Record<string, unknown>>(
    `WITH grouped AS (
       SELECT
         p.product_id,
         p.sku,
         p.name AS product_name,
         c.name AS category_name,
         p.catalog_price,
         COUNT(DISTINCT oi.order_id)::int AS order_count,
         COALESCE(SUM(oi.quantity), 0)::bigint AS units_sold,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2) AS revenue
       FROM public.order_items AS oi
       JOIN public.orders AS o
         ON o.org_id = oi.org_id AND o.order_id = oi.order_id
       JOIN public.products AS p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       JOIN public.categories AS c
         ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE o.org_id = $1
         AND ($2::boolean OR o.status <> 'cancelled')
         AND ($4::date IS NULL OR o.order_date >= $4::date)
         AND ($5::date IS NULL OR o.order_date <= $5::date)
       GROUP BY p.product_id, p.sku, p.name, c.name, p.catalog_price
     )
     SELECT
       product_id,
       sku,
       product_name,
       category_name,
       catalog_price,
       order_count,
       units_sold,
       revenue,
       COUNT(*) OVER()::int AS full_group_count,
       SUM(units_sold) OVER()::bigint AS full_units_sold,
       ROUND(SUM(revenue) OVER(), 2) AS full_revenue
     FROM grouped
     ORDER BY revenue DESC, units_sold DESC, sku ASC
     LIMIT $3`,
    [safeOrgId, includeCancelled, safeLimit, startDate, endDate]
  );

  const items: NormalizedProductRevenueRow[] = res.rows.map((r) => ({
    productId: String(r.product_id),
    sku: String(r.sku),
    productName: String(r.product_name),
    categoryName: String(r.category_name),
    catalogPrice: roundMoney(r.catalog_price, "catalog_price"),
    orderCount: toFiniteInt(r.order_count, "order_count"),
    unitsSold: toFiniteInt(r.units_sold, "units_sold"),
    revenue: roundMoney(r.revenue, "revenue"),
  }));

  if (res.rows.length === 0) {
    return {
      items,
      totalGroupCount: 0,
      fullPeriodUnitsSold: 0,
      fullPeriodRevenue: 0,
    };
  }

  const firstMeta = res.rows[0]!;
  return {
    items,
    totalGroupCount: toFiniteInt(firstMeta.full_group_count, "full_group_count"),
    fullPeriodUnitsSold: toFiniteInt(firstMeta.full_units_sold, "full_units_sold"),
    fullPeriodRevenue: roundMoney(firstMeta.full_revenue, "full_revenue"),
  };
}

function formatTopProductsSummaryResult(
  result: NormalizedProductRevenueResult,
  includeCancelled: boolean,
  rangeLabel = ""
): WindowedSummaryResult {
  const rows: BusinessQuestionRow[] = result.items.map((item) => ({
    label: `${item.sku} - ${item.productName}`,
    productId: item.productId,
    sku: item.sku,
    productName: item.productName,
    categoryName: item.categoryName,
    catalogPrice: item.catalogPrice,
    orderCount: item.orderCount,
    unitsSold: item.unitsSold,
    revenue: item.revenue,
  }));

  const leader = rows[0];
  if (!leader) {
    return {
      rows,
      totalGroupCount: 0,
      fullPeriodUnitsSold: 0,
      fullPeriodRevenue: 0,
      summaryNote: `No matching product sales found${rangeLabel}.`,
    };
  }

  const displayedRevenue = rows.reduce((sum, row) => sum + (row.revenue ?? 0), 0);
  const summaryNote =
    rows.length < result.totalGroupCount
      ? `Showing top ${rows.length} of ${result.totalGroupCount} products by revenue${rangeLabel} (${cancelledScopeLabel(includeCancelled)}): displayed subtotal ${formatUsd(displayedRevenue)}; full-period total ${formatUsd(result.fullPeriodRevenue)} across all ${result.totalGroupCount} products (${result.fullPeriodUnitsSold} units); #1: ${leader.sku} (${leader.productName}) at ${formatUsd(leader.revenue ?? 0)}.`
      : `Top ${rows.length} product(s) by revenue across all ${result.totalGroupCount} product(s)${rangeLabel} (${cancelledScopeLabel(includeCancelled)}): full-period total ${formatUsd(result.fullPeriodRevenue)} (${result.fullPeriodUnitsSold} units); #1: ${leader.sku} (${leader.productName}) at ${formatUsd(leader.revenue ?? 0)}.`;

  return {
    rows,
    totalGroupCount: result.totalGroupCount,
    fullPeriodUnitsSold: result.fullPeriodUnitsSold,
    fullPeriodRevenue: result.fullPeriodRevenue,
    summaryNote,
  };
}

export async function queryMonthlyRevenue(
  client: Client,
  orgId: string,
  includeCancelled: boolean,
  limit: number,
  dateRange?: SalesDateRange
): Promise<WindowedSummaryResult> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const safeLimit = normalizeRowLimit(limit);
  const startDate = dateRange?.startDate ?? null;
  const endDate = dateRange?.endDate ?? null;
  const res = await client.query<Record<string, unknown>>(
    `WITH monthly AS (
       SELECT
         TO_CHAR(o.order_date, 'YYYY-MM') AS month,
         COUNT(DISTINCT o.order_id)::int AS order_count,
         COUNT(*)::int AS line_count,
         COALESCE(SUM(oi.quantity), 0)::bigint AS units_sold,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2) AS revenue
       FROM public.orders AS o
       JOIN public.order_items AS oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
         AND ($2::boolean OR o.status <> 'cancelled')
         AND ($4::date IS NULL OR o.order_date >= $4::date)
         AND ($5::date IS NULL OR o.order_date <= $5::date)
       GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
     )
     SELECT
       month,
       order_count,
       line_count,
       units_sold,
       revenue,
       COUNT(*) OVER()::int AS full_month_count,
       SUM(order_count) OVER()::bigint AS full_order_count,
       SUM(units_sold) OVER()::bigint AS full_units_sold,
       ROUND(SUM(revenue) OVER(), 2) AS full_revenue
     FROM monthly
     ORDER BY month DESC
     LIMIT $3`,
    [safeOrgId, includeCancelled, safeLimit, startDate, endDate]
  );

  const rows: BusinessQuestionRow[] = res.rows
    .map((r) => {
      const month = String(r.month);
      return {
        label: month,
        month,
        orderCount: toFiniteInt(r.order_count, "order_count"),
        lineCount: toFiniteInt(r.line_count, "line_count"),
        unitsSold: toFiniteInt(r.units_sold, "units_sold"),
        revenue: roundMoney(r.revenue, "revenue"),
      };
    })
    .reverse();

  if (rows.length === 0) {
    return {
      rows,
      totalGroupCount: 0,
      fullPeriodUnitsSold: 0,
      fullPeriodRevenue: 0,
      summaryNote: `No matching monthly revenue found (${cancelledScopeLabel(includeCancelled)}).`,
    };
  }

  const firstMeta = res.rows[0]!;
  const fullMonthCount = toFiniteInt(firstMeta.full_month_count, "full_month_count");
  const fullOrderCount = toFiniteInt(firstMeta.full_order_count, "full_order_count");
  const fullUnitsSold = toFiniteInt(firstMeta.full_units_sold, "full_units_sold");
  const fullRevenue = roundMoney(firstMeta.full_revenue, "full_revenue");
  const displayedRevenue = rows.reduce((sum, row) => sum + (row.revenue ?? 0), 0);
  const span = `${rows[0]!.month}..${rows[rows.length - 1]!.month}`;

  const summaryNote =
    rows.length < fullMonthCount
      ? `Monthly revenue (${cancelledScopeLabel(includeCancelled)}) showing the latest ${rows.length} of ${fullMonthCount} months (${span}): displayed subtotal ${formatUsd(displayedRevenue)}; full-period total ${formatUsd(fullRevenue)} across all ${fullMonthCount} months (${fullOrderCount} orders, ${fullUnitsSold} units).`
      : `Monthly revenue across all ${fullMonthCount} month(s) (${cancelledScopeLabel(includeCancelled)}, ${span}): total ${formatUsd(fullRevenue)} (${fullOrderCount} orders, ${fullUnitsSold} units).`;

  return {
    rows,
    totalGroupCount: fullMonthCount,
    fullPeriodUnitsSold: fullUnitsSold,
    fullPeriodRevenue: fullRevenue,
    summaryNote,
  };
}

export async function queryTopCustomersBySpend(
  client: Client,
  orgId: string,
  includeCancelled: boolean,
  limit: number,
  dateRange?: SalesDateRange,
  rangeLabel = ""
): Promise<WindowedSummaryResult> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const safeLimit = normalizeRowLimit(limit);
  const startDate = dateRange?.startDate ?? null;
  const endDate = dateRange?.endDate ?? null;
  const res = await client.query<Record<string, unknown>>(
    `WITH grouped AS (
       SELECT
         cu.customer_id,
         cu.name AS customer_name,
         cu.city,
         COUNT(DISTINCT o.order_id)::int AS order_count,
         COALESCE(SUM(oi.quantity), 0)::bigint AS units_sold,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2) AS total_spend
       FROM public.orders AS o
       JOIN public.customers AS cu
         ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       JOIN public.order_items AS oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
         AND ($2::boolean OR o.status <> 'cancelled')
         AND ($4::date IS NULL OR o.order_date >= $4::date)
         AND ($5::date IS NULL OR o.order_date <= $5::date)
       GROUP BY cu.customer_id, cu.name, cu.city
     )
     SELECT
       customer_id,
       customer_name,
       city,
       order_count,
       units_sold,
       total_spend,
       COUNT(*) OVER()::int AS full_group_count,
       SUM(order_count) OVER()::bigint AS full_order_count,
       SUM(units_sold) OVER()::bigint AS full_units_sold,
       ROUND(SUM(total_spend) OVER(), 2) AS full_revenue
     FROM grouped
     ORDER BY total_spend DESC, order_count DESC, customer_id ASC
     LIMIT $3`,
    [safeOrgId, includeCancelled, safeLimit, startDate, endDate]
  );

  const rows: BusinessQuestionRow[] = res.rows.map((r) => {
    const customerName = String(r.customer_name);
    return {
      label: customerName,
      customerId: String(r.customer_id),
      customerName,
      city: String(r.city),
      orderCount: toFiniteInt(r.order_count, "order_count"),
      unitsSold: toFiniteInt(r.units_sold, "units_sold"),
      totalSpend: roundMoney(r.total_spend, "total_spend"),
    };
  });

  const leader = rows[0];
  if (!leader) {
    return {
      rows,
      totalGroupCount: 0,
      fullPeriodUnitsSold: 0,
      fullPeriodRevenue: 0,
      summaryNote: `No matching customer orders found${rangeLabel}.`,
    };
  }

  const firstMeta = res.rows[0]!;
  const fullGroupCount = toFiniteInt(firstMeta.full_group_count, "full_group_count");
  const fullOrderCount = toFiniteInt(firstMeta.full_order_count, "full_order_count");
  const fullUnitsSold = toFiniteInt(firstMeta.full_units_sold, "full_units_sold");
  const fullRevenue = roundMoney(firstMeta.full_revenue, "full_revenue");
  const displayedSpend = rows.reduce((sum, row) => sum + (row.totalSpend ?? 0), 0);

  const summaryNote =
    rows.length < fullGroupCount
      ? `Showing top ${rows.length} of ${fullGroupCount} customers by spend${rangeLabel} (${cancelledScopeLabel(includeCancelled)}): displayed subtotal ${formatUsd(displayedSpend)}; full-period total ${formatUsd(fullRevenue)} across all ${fullGroupCount} customers (${fullOrderCount} orders, ${fullUnitsSold} units); #1: ${leader.customerName} (${leader.city}) at ${formatUsd(leader.totalSpend ?? 0)}.`
      : `Top ${rows.length} customer(s) by spend across all ${fullGroupCount} customer(s)${rangeLabel} (${cancelledScopeLabel(includeCancelled)}): full-period total ${formatUsd(fullRevenue)} (${fullOrderCount} orders, ${fullUnitsSold} units); #1: ${leader.customerName} (${leader.city}) at ${formatUsd(leader.totalSpend ?? 0)}.`;

  return {
    rows,
    totalGroupCount: fullGroupCount,
    fullPeriodUnitsSold: fullUnitsSold,
    fullPeriodRevenue: fullRevenue,
    summaryNote,
  };
}

/**
 * Query revenue aggregated by canonical 3NF `customers.city` strictly scoped to `orgId`.
 * Reused by both `answer_business_question` and `compare_designs`.
 */
export async function queryNormalizedRevenueByCity(
  client: Client,
  orgId: string,
  includeCancelled: boolean,
  limit: number
): Promise<NormalizedCityRevenueRow[]> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const safeLimit = normalizeRowLimit(limit);
  const res = await client.query<Record<string, unknown>>(
    `SELECT
       cu.city,
       COUNT(DISTINCT cu.customer_id)::int AS customer_count,
       COUNT(DISTINCT o.order_id)::int AS order_count,
       COALESCE(SUM(oi.quantity), 0)::bigint AS units_sold,
       ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2) AS revenue
     FROM public.orders AS o
     JOIN public.customers AS cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     JOIN public.order_items AS oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND ($2::boolean OR o.status <> 'cancelled')
     GROUP BY cu.city
     ORDER BY revenue DESC, cu.city ASC
     LIMIT $3`,
    [safeOrgId, includeCancelled, safeLimit]
  );

  return res.rows.map((r) => ({
    city: String(r.city),
    customerCount: toFiniteInt(r.customer_count, "customer_count"),
    orderCount: toFiniteInt(r.order_count, "order_count"),
    unitsSold: toFiniteInt(r.units_sold, "units_sold"),
    revenue: roundMoney(r.revenue, "revenue"),
  }));
}

interface QuestionHandlerContext {
  client: Client;
  orgId: string;
  includeCancelled: boolean;
  limit: number;
}

type QuestionRunner = (
  ctx: QuestionHandlerContext
) => Promise<{ rows: BusinessQuestionRow[]; summaryNote: string }>;

const QUESTION_HANDLERS: Record<BusinessQuestionId, QuestionRunner> = {
  async monthly_revenue({ client, orgId, includeCancelled, limit }) {
    return queryMonthlyRevenue(client, orgId, includeCancelled, limit);
  },

  async top_products_by_revenue({ client, orgId, includeCancelled, limit }) {
    const result = await queryNormalizedTopProducts(
      client,
      orgId,
      includeCancelled,
      limit
    );
    return formatTopProductsSummaryResult(result, includeCancelled);
  },

  async top_customers_by_spend({ client, orgId, includeCancelled, limit }) {
    return queryTopCustomersBySpend(client, orgId, includeCancelled, limit);
  },

  async revenue_by_category({ client, orgId, includeCancelled, limit }) {
    const res = await client.query<Record<string, unknown>>(
      `SELECT
         c.category_id,
         c.name AS category_name,
         c.tax_rate,
         COUNT(DISTINCT p.product_id)::int AS product_count,
         COUNT(DISTINCT o.order_id)::int AS order_count,
         COALESCE(SUM(oi.quantity), 0)::bigint AS units_sold,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2) AS revenue
       FROM public.order_items AS oi
       JOIN public.orders AS o
         ON o.org_id = oi.org_id AND o.order_id = oi.order_id
       JOIN public.products AS p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       JOIN public.categories AS c
         ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE o.org_id = $1
         AND ($2::boolean OR o.status <> 'cancelled')
       GROUP BY c.category_id, c.name, c.tax_rate
       ORDER BY revenue DESC, c.name ASC
       LIMIT $3`,
      [orgId, includeCancelled, limit]
    );
    const rows: BusinessQuestionRow[] = res.rows.map((r) => {
      const categoryName = String(r.category_name);
      return {
        label: categoryName,
        categoryId: String(r.category_id),
        categoryName,
        taxRate: toFiniteNumber(r.tax_rate, "tax_rate"),
        productCount: toFiniteInt(r.product_count, "product_count"),
        orderCount: toFiniteInt(r.order_count, "order_count"),
        unitsSold: toFiniteInt(r.units_sold, "units_sold"),
        revenue: roundMoney(r.revenue, "revenue"),
      };
    });
    const leader = rows[0];
    return {
      rows,
      summaryNote: leader
        ? `Revenue across ${rows.length} categories (${cancelledScopeLabel(includeCancelled)}). #1: ${leader.categoryName} at ${formatUsd(leader.revenue ?? 0)}.`
        : "No category revenue found.",
    };
  },

  async revenue_by_city({ client, orgId, includeCancelled, limit }) {
    const cities = await queryNormalizedRevenueByCity(
      client,
      orgId,
      includeCancelled,
      limit
    );
    const rows: BusinessQuestionRow[] = cities.map((c) => ({
      label: c.city,
      city: c.city,
      customerCount: c.customerCount,
      orderCount: c.orderCount,
      unitsSold: c.unitsSold,
      revenue: c.revenue,
    }));
    const leader = rows[0];
    return {
      rows,
      summaryNote: leader
        ? `Canonical 3NF revenue across ${rows.length} cities (${cancelledScopeLabel(includeCancelled)}). #1: ${leader.city} at ${formatUsd(leader.revenue ?? 0)}.`
        : "No city revenue found.",
    };
  },

  async order_status_breakdown({ client, orgId, limit }) {
    const res = await client.query<Record<string, unknown>>(
      `SELECT
         o.status,
         COUNT(DISTINCT o.order_id)::int AS order_count,
         COALESCE(SUM(oi.quantity), 0)::bigint AS units_sold,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2) AS revenue
       FROM public.orders AS o
       JOIN public.order_items AS oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
       GROUP BY o.status
       ORDER BY order_count DESC, revenue DESC, o.status ASC
       LIMIT $2`,
      [orgId, limit]
    );
    const rows: BusinessQuestionRow[] = res.rows.map((r) => {
      const status = String(r.status);
      return {
        label: status,
        status,
        orderCount: toFiniteInt(r.order_count, "order_count"),
        unitsSold: toFiniteInt(r.units_sold, "units_sold"),
        revenue: roundMoney(r.revenue, "revenue"),
      };
    });
    const totalOrders = rows.reduce((sum, row) => sum + (row.orderCount ?? 0), 0);
    return {
      rows,
      summaryNote: `Order status breakdown across ${totalOrders} total orders (${rows.length} statuses, always including cancelled).`,
    };
  },

  async average_order_value({ client, orgId, includeCancelled }) {
    const res = await client.query<Record<string, unknown>>(
      `WITH order_totals AS (
         SELECT
           o.order_id,
           COUNT(oi.line_number)::int AS line_count,
           COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS order_total
         FROM public.orders AS o
         JOIN public.order_items AS oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
           AND ($2::boolean OR o.status <> 'cancelled')
         GROUP BY o.order_id
       )
       SELECT
         COUNT(*)::int AS order_count,
         COALESCE(SUM(line_count), 0)::int AS line_count,
         ROUND(COALESCE(SUM(order_total), 0), 2) AS total_revenue,
         ROUND(COALESCE(AVG(order_total), 0), 2) AS average_order_value
       FROM order_totals`,
      [orgId, includeCancelled]
    );
    const r = res.rows[0] ?? {
      order_count: 0,
      line_count: 0,
      total_revenue: 0,
      average_order_value: 0,
    };
    const row: BusinessQuestionRow = {
      label: includeCancelled ? "all_orders" : "active_orders",
      orderCount: toFiniteInt(r.order_count, "order_count"),
      lineCount: toFiniteInt(r.line_count, "line_count"),
      totalRevenue: roundMoney(r.total_revenue, "total_revenue"),
      averageOrderValue: roundMoney(r.average_order_value, "average_order_value"),
    };
    return {
      rows: [row],
      summaryNote: `Average order value (${cancelledScopeLabel(includeCancelled)}): ${formatUsd(row.averageOrderValue ?? 0)} across ${row.orderCount} orders (${formatUsd(row.totalRevenue ?? 0)} total).`,
    };
  },

  async repeat_vs_one_time_customers({ client, orgId, includeCancelled, limit }) {
    const res = await client.query<Record<string, unknown>>(
      `WITH customer_orders AS (
         SELECT
           o.customer_id,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total_spend
         FROM public.orders AS o
         JOIN public.order_items AS oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
           AND ($2::boolean OR o.status <> 'cancelled')
         GROUP BY o.customer_id
       )
       SELECT
         CASE WHEN order_count > 1 THEN 'repeat' ELSE 'one_time' END AS segment,
         COUNT(*)::int AS customer_count,
         SUM(order_count)::int AS order_count,
         ROUND(SUM(total_spend), 2) AS total_spend
       FROM customer_orders
       GROUP BY CASE WHEN order_count > 1 THEN 'repeat' ELSE 'one_time' END
       ORDER BY segment DESC
       LIMIT $3`,
      [orgId, includeCancelled, limit]
    );
    const rows: BusinessQuestionRow[] = res.rows.map((r) => {
      const segment = String(r.segment);
      return {
        label: segment,
        segment,
        customerCount: toFiniteInt(r.customer_count, "customer_count"),
        orderCount: toFiniteInt(r.order_count, "order_count"),
        totalSpend: roundMoney(r.total_spend, "total_spend"),
      };
    });
    const summaryParts = rows.map(
      (r) =>
        `${r.segment}: ${r.customerCount} customer(s), ${r.orderCount} orders (${formatUsd(r.totalSpend ?? 0)})`
    );
    return {
      rows,
      summaryNote: `Customer repeat split (${cancelledScopeLabel(includeCancelled)}): ${summaryParts.join("; ")}.`,
    };
  },

  async price_drift_from_catalog({ client, orgId, includeCancelled, limit }) {
    const res = await client.query<Record<string, unknown>>(
      `WITH drift AS (
         SELECT
           o.order_id,
           o.order_date,
           o.status,
           oi.line_number,
           p.product_id,
           p.sku,
           p.name AS product_name,
           oi.quantity,
           oi.unit_price AS historical_unit_price,
           p.catalog_price,
           ROUND(oi.unit_price - p.catalog_price, 2) AS unit_price_diff,
           ROUND(oi.quantity * oi.unit_price, 2) AS revenue,
           ROUND((oi.quantity * oi.unit_price) - (oi.quantity * p.catalog_price), 2) AS revenue_difference
         FROM public.order_items AS oi
         JOIN public.orders AS o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         JOIN public.products AS p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE o.org_id = $1
           AND ($2::boolean OR o.status <> 'cancelled')
           AND oi.unit_price <> p.catalog_price
       )
       SELECT
         order_id,
         order_date::text AS order_date,
         status,
         product_id,
         sku,
         product_name,
         quantity,
         historical_unit_price,
         catalog_price,
         unit_price_diff,
         revenue,
         revenue_difference,
         COUNT(*) OVER()::int AS total_drift_lines,
         ROUND(COALESCE(SUM(revenue_difference) OVER(), 0), 2) AS total_net_difference
       FROM drift
       ORDER BY order_date ASC, order_id ASC, line_number ASC
       LIMIT $3`,
      [orgId, includeCancelled, limit]
    );
    const rows: BusinessQuestionRow[] = res.rows.map((r) => {
      const orderId = String(r.order_id);
      const sku = String(r.sku);
      return {
        label: `${orderId} - ${sku}`,
        orderId,
        orderDate: String(r.order_date),
        status: String(r.status),
        productId: String(r.product_id),
        sku,
        productName: String(r.product_name),
        quantity: toFiniteInt(r.quantity, "quantity"),
        historicalUnitPrice: roundMoney(
          r.historical_unit_price,
          "historical_unit_price"
        ),
        catalogPrice: roundMoney(r.catalog_price, "catalog_price"),
        unitPriceDiff: roundMoney(r.unit_price_diff, "unit_price_diff"),
        revenue: roundMoney(r.revenue, "revenue"),
        revenueDifference: roundMoney(r.revenue_difference, "revenue_difference"),
      };
    });

    if (rows.length === 0) {
      return {
        rows,
        summaryNote: `Found 0 order lines where historical order_items.unit_price differs from current products.catalog_price (${cancelledScopeLabel(includeCancelled)}).`,
      };
    }

    const firstMeta = res.rows[0]!;
    const totalDriftLines = toFiniteInt(
      firstMeta.total_drift_lines,
      "total_drift_lines"
    );
    const totalNetDiff = roundMoney(
      firstMeta.total_net_difference,
      "total_net_difference"
    );
    const displayedDiff = rows.reduce((sum, r) => sum + (r.revenueDifference ?? 0), 0);

    const summaryNote =
      rows.length < totalDriftLines
        ? `Showing ${rows.length} of ${totalDriftLines} order line(s) where historical order_items.unit_price differs from current products.catalog_price (${cancelledScopeLabel(includeCancelled)}): displayed subtotal ${formatUsd(displayedDiff)}; full-matched net difference ${formatUsd(totalNetDiff)}.`
        : `Found ${totalDriftLines} order line(s) where historical order_items.unit_price differs from current products.catalog_price (${cancelledScopeLabel(includeCancelled)}, net difference: ${formatUsd(totalNetDiff)}).`;

    return {
      rows,
      summaryNote,
    };
  },

  async products_without_orders({ client, orgId, limit }) {
    const res = await client.query<Record<string, unknown>>(
      `SELECT
         p.product_id,
         p.sku,
         p.name AS product_name,
         c.name AS category_name,
         p.catalog_price,
         p.is_active,
         COUNT(*) OVER()::int AS total_unpurchased,
         COUNT(*) FILTER (WHERE p.is_active) OVER()::int AS active_unpurchased
       FROM public.products AS p
       JOIN public.categories AS c
         ON c.org_id = p.org_id AND c.category_id = p.category_id
       LEFT JOIN public.order_items AS oi
         ON oi.org_id = p.org_id AND oi.product_id = p.product_id
       WHERE p.org_id = $1
         AND oi.order_id IS NULL
       ORDER BY p.is_active DESC, p.sku ASC
       LIMIT $2`,
      [orgId, limit]
    );
    const rows: BusinessQuestionRow[] = res.rows.map((r) => {
      const sku = String(r.sku);
      const productName = String(r.product_name);
      return {
        label: `${sku} - ${productName}`,
        productId: String(r.product_id),
        sku,
        productName,
        categoryName: String(r.category_name),
        catalogPrice: roundMoney(r.catalog_price, "catalog_price"),
        isActive: Boolean(r.is_active),
      };
    });

    if (rows.length === 0) {
      return {
        rows,
        summaryNote: "Found 0 catalog products with zero orders.",
      };
    }

    const firstMeta = res.rows[0]!;
    const totalUnpurchased = toFiniteInt(
      firstMeta.total_unpurchased,
      "total_unpurchased"
    );
    const activeUnpurchased = toFiniteInt(
      firstMeta.active_unpurchased,
      "active_unpurchased"
    );
    return {
      rows,
      summaryNote: `Showing ${rows.length} of ${totalUnpurchased} catalog product(s) with zero orders (${activeUnpurchased} active; possible because products live separately from orders in 2NF/3NF).`,
    };
  },
};

/**
 * Execute one of the 10 fixed, strictly tenant-scoped sales questions for the verified company.
 */
export async function runBusinessQuestion(
  client: Client,
  tenant: TenantContext,
  options: {
    question: BusinessQuestionId;
    limit: number;
    includeCancelled: boolean;
  }
): Promise<BusinessQuestionResult> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeLimit = normalizeRowLimit(options.limit);
  const hasData = await companyHasSeededSalesData(client, safeOrgId, false);
  if (!hasData) {
    return {
      companyId: safeOrgId,
      companyName: tenant.companyName,
      question: options.question,
      includeCancelled: options.includeCancelled,
      limit: safeLimit,
      seeded: false,
      rowCount: 0,
      rows: [],
      summary: buildUnseededHint(tenant),
    };
  }

  const runner = QUESTION_HANDLERS[options.question];
  const { rows, summaryNote } = await runner({
    client,
    orgId: safeOrgId,
    includeCancelled: options.includeCancelled,
    limit: safeLimit,
  });

  return {
    companyId: safeOrgId,
    companyName: tenant.companyName,
    question: options.question,
    includeCancelled: options.includeCancelled,
    limit: safeLimit,
    seeded: true,
    rowCount: rows.length,
    rows,
    summary: `[${tenant.companyName}] ${summaryNote}`,
  };
}

export interface SalesSummaryResult {
  companyId: string;
  companyName: string;
  groupBy: SalesSummaryGroup;
  startDate?: string;
  endDate?: string;
  includeCancelled: boolean;
  limit: number;
  seeded: boolean;
  rowCount: number;
  totalGroupCount: number;
  truncated: boolean;
  fullPeriodRevenue: number;
  fullPeriodUnitsSold: number;
  rows: BusinessQuestionRow[];
  summary: string;
}

export type RunSalesSummaryOutcome =
  | { ok: true; data: SalesSummaryResult }
  | { ok: false; message: string };

/**
 * Summarize sales by month, product, or customer with optional date filtering,
 * reusing the canonical 3NF queries from `answer_business_question` and returning
 * full-period SQL window totals alongside truncation metadata.
 */
export async function runSalesSummary(
  client: Client,
  tenant: TenantContext,
  options: {
    groupBy: SalesSummaryGroup;
    startDate?: string;
    endDate?: string;
    includeCancelled: boolean;
    limit: number;
  }
): Promise<RunSalesSummaryOutcome> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeLimit = normalizeRowLimit(options.limit);

  const dateRange = parseIsoDateRange(options.startDate, options.endDate);
  if (!dateRange.ok) {
    return dateRange;
  }
  const { startDate, endDate } = dateRange;

  const hasData = await companyHasSeededSalesData(client, safeOrgId, false);
  if (!hasData) {
    return {
      ok: true,
      data: {
        companyId: safeOrgId,
        companyName: tenant.companyName,
        groupBy: options.groupBy,
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
        includeCancelled: options.includeCancelled,
        limit: safeLimit,
        seeded: false,
        rowCount: 0,
        totalGroupCount: 0,
        truncated: false,
        fullPeriodRevenue: 0,
        fullPeriodUnitsSold: 0,
        rows: [],
        summary: buildUnseededHint(tenant),
      },
    };
  }

  const range: SalesDateRange = { startDate, endDate };
  const rangeLabel =
    startDate && endDate
      ? ` from ${startDate} to ${endDate}`
      : startDate
        ? ` from ${startDate}`
        : endDate
          ? ` through ${endDate}`
          : "";

  let windowResult: WindowedSummaryResult;

  if (options.groupBy === "month") {
    const res = await queryMonthlyRevenue(
      client,
      safeOrgId,
      options.includeCancelled,
      safeLimit,
      range
    );
    windowResult = {
      ...res,
      summaryNote: `${res.summaryNote}${rangeLabel ? ` (filtered${rangeLabel})` : ""}`,
    };
  } else if (options.groupBy === "product") {
    const topProducts = await queryNormalizedTopProducts(
      client,
      safeOrgId,
      options.includeCancelled,
      safeLimit,
      range
    );
    windowResult = formatTopProductsSummaryResult(
      topProducts,
      options.includeCancelled,
      rangeLabel
    );
  } else {
    windowResult = await queryTopCustomersBySpend(
      client,
      safeOrgId,
      options.includeCancelled,
      safeLimit,
      range,
      rangeLabel
    );
  }

  const truncated = windowResult.rows.length < windowResult.totalGroupCount;

  return {
    ok: true,
    data: {
      companyId: safeOrgId,
      companyName: tenant.companyName,
      groupBy: options.groupBy,
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
      includeCancelled: options.includeCancelled,
      limit: safeLimit,
      seeded: true,
      rowCount: windowResult.rows.length,
      totalGroupCount: windowResult.totalGroupCount,
      truncated,
      fullPeriodRevenue: windowResult.fullPeriodRevenue,
      fullPeriodUnitsSold: windowResult.fullPeriodUnitsSold,
      rows: windowResult.rows,
      summary: `[${tenant.companyName}] ${windowResult.summaryNote}`,
    },
  };
}
