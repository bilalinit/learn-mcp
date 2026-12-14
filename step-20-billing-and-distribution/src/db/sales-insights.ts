import type { Client } from "pg";
import { type TenantContext, validateTenantSegment } from "../auth/tenant";
import { type InsightsInput, type SalesInsights } from "../widgets/dashboard-schema";
import { roundMoney, toFiniteInt } from "./format";
import { getCompanySettingsForTenant } from "./settings";

export function shiftMonth(month: string, offset: number): string {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year!, monthNumber! - 1 + offset, 1)).toISOString().slice(0, 7);
}

export function validateInsightsWindow(input: InsightsInput, currentMonth: string): string | undefined {
  if (input.kind === "comparison") {
    const baseline = input.baselineMonth ?? shiftMonth(input.month, -1);
    if (input.months !== undefined || baseline < "1900-01" || baseline >= input.month || input.month >= currentMonth) {
      return "Use two completed months with the baseline before the comparison month. Omit months for comparisons.";
    }
  } else if (input.baselineMonth !== undefined || input.month < "1900-04" || input.month > currentMonth ||
             shiftMonth(input.month, 2) > "2999-12") {
    return "Use a forecast cutoff month up to the current month. Omit baselineMonth for forecasts.";
  }
}

type Period = SalesInsights["periods"][number];

export function projectFromHistory(month: string, count: number, history: Period[]): SalesInsights["projections"] {
  const required = [-3, -2, -1].map((offset) => shiftMonth(month, offset));
  if (!required.every((label) => history.some((row) => row.month === label && row.orders >= 3))) return [];
  const total = required.reduce((sum, label) => sum + history.find((row) => row.month === label)!.revenue, 0);
  const revenue = roundMoney(total / required.length, "forecast monthly revenue");
  return Array.from({ length: count }, (_, i) => ({ month: shiftMonth(month, i), revenue }));
}

function money(value: number, currency: string): string {
  return `${currency} ${value.toFixed(2)}`;
}

export async function readSalesInsights(client: Client, tenant: TenantContext, input: InsightsInput): Promise<SalesInsights> {
  const org = validateTenantSegment("orgId", tenant.orgId);
  const { currency } = await getCompanySettingsForTenant(client, tenant);
  if (input.kind === "forecast") {
    const result = await client.query<{ month: string; revenue: string; orders: number }>(
      `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
              SUM(i.quantity * i.unit_price)::text AS revenue,
              COUNT(DISTINCT o.order_id)::int AS orders
       FROM public.orders o
       JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND o.status <> 'cancelled'
         AND o.order_date >= $2::date AND o.order_date < $3::date
         AND o.created_at < ($3::date::timestamp AT TIME ZONE 'UTC')
       GROUP BY 1 ORDER BY 1`,
      [org, shiftMonth(input.month, -3) + "-01", input.month + "-01"]
    );
    const periods = result.rows.map((r) => ({
      month: r.month, revenue: roundMoney(r.revenue, "history revenue"), orders: toFiniteInt(r.orders, "order count"),
    }));
    const projections = projectFromHistory(input.month, input.months ?? 1, periods);
    const cutoff = shiftMonth(input.month, -1);
    const summary = projections.length
      ? `Forecast using orders recorded by the end of ${cutoff} (UTC): ${projections.map((p) => `${p.month}: ${money(p.revenue, currency)}`).join(", ")}. It repeats the mean of the three preceding months, uses currently recorded order statuses and line items, and does not model seasonality.`
      : `Insufficient history to forecast from ${input.month}. Each of the three preceding months needs at least three non-cancelled orders with line items recorded before the cutoff.`;
    return { kind: input.kind, currency, summary, periods, contributions: [], projections, trainedThrough: cutoff };
  }

  const baseline = input.baselineMonth ?? shiftMonth(input.month, -1);
  const result = await client.query<{
    dimension: "total" | "product" | "customer"; label: string; previous: string; current: string;
    delta: string; previous_orders: number; current_orders: number;
  }>(
    `WITH sales AS (
       SELECT o.org_id, o.order_id, o.order_date >= $4::date AS current_month,
              o.customer_id, i.product_id, i.quantity * i.unit_price AS revenue
       FROM public.orders o
       JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND o.status <> 'cancelled'
         AND ((o.order_date >= $2::date AND o.order_date < $3::date)
           OR (o.order_date >= $4::date AND o.order_date < $5::date))
     ), dimensions AS (
       SELECT s.*, d.dimension, d.id, d.label
       FROM sales s
       JOIN public.products p ON p.org_id = s.org_id AND p.product_id = s.product_id
       JOIN public.customers c ON c.org_id = s.org_id AND c.customer_id = s.customer_id
       CROSS JOIN LATERAL (VALUES
         ('product', s.product_id, p.name || ' (' || p.sku || ')'),
         ('customer', s.customer_id, c.name)
       ) d(dimension, id, label)
       WHERE s.org_id = $1
     ), grouped AS (
       SELECT dimension, id, label,
              COALESCE(SUM(revenue) FILTER (WHERE NOT current_month), 0) AS previous,
              COALESCE(SUM(revenue) FILTER (WHERE current_month), 0) AS current
       FROM dimensions GROUP BY dimension, id, label
     ), ranked AS (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY dimension ORDER BY ABS(current - previous) DESC, id) AS rank
       FROM grouped WHERE current <> previous
     )
     SELECT 'total' AS dimension, '' AS label,
            COALESCE(SUM(revenue) FILTER (WHERE NOT current_month), 0)::text AS previous,
            COALESCE(SUM(revenue) FILTER (WHERE current_month), 0)::text AS current,
            '0' AS delta,
            COUNT(DISTINCT order_id) FILTER (WHERE NOT current_month)::int AS previous_orders,
            COUNT(DISTINCT order_id) FILTER (WHERE current_month)::int AS current_orders
     FROM sales
     UNION ALL
     SELECT dimension, label, previous::text, current::text, (current - previous)::text, 0, 0
     FROM ranked WHERE rank <= 5`,
    [org, baseline + "-01", shiftMonth(baseline, 1) + "-01", input.month + "-01", shiftMonth(input.month, 1) + "-01"]
  );
  const total = result.rows.find((r) => r.dimension === "total")!;
  const periods = [
    { month: baseline, revenue: roundMoney(total.previous, "baseline revenue"), orders: total.previous_orders },
    { month: input.month, revenue: roundMoney(total.current, "comparison revenue"), orders: total.current_orders },
  ];
  const contributions = result.rows.flatMap((r) => r.dimension === "total" ? [] : [{
    dimension: r.dimension, label: r.label, previous: roundMoney(r.previous, "baseline contribution"),
    current: roundMoney(r.current, "comparison contribution"), delta: roundMoney(r.delta, "revenue change"),
  }]).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const summary = !periods.some((p) => p.orders)
    ? "No non-cancelled sales with line items were recorded in either month."
    : `Recorded revenue changed from ${money(periods[0]!.revenue, currency)} in ${baseline} to ${money(periods[1]!.revenue, currency)} in ${input.month}. The largest product and customer changes are separate breakdowns of the same sales. They show contributions and do not establish causes.`;
  return { kind: input.kind, currency, summary, periods, contributions, projections: [] };
}
