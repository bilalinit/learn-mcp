import type { Client } from "pg";
import { z } from "zod";
import { validateTenantSegment, type TenantContext } from "../auth/tenant";
import {
  buildUnseededHint,
  companyHasSeededSalesData,
  normalizeRowLimit,
  roundMoney,
  toFiniteInt,
} from "./format";
import {
  queryNormalizedRevenueByCity,
  queryNormalizedTopProducts,
} from "./questions";

export const DESIGN_COMPARISON_IDS = [
  "revenue_by_city",
  "top_products_by_revenue",
  "customer_city_conflicts",
  "multi_product_cells",
] as const;

export type DesignComparisonId = (typeof DESIGN_COMPARISON_IDS)[number];

export const designComparisonRowSchema = z.object({
  label: z.string().describe("Human-readable label for the compared row."),
  city: z.string().optional().describe("Customer city attribute."),
  customerId: z.string().optional().describe("Company-scoped customer identifier."),
  customerName: z.string().optional().describe("Customer display name."),
  productCodes: z
    .string()
    .optional()
    .describe("Raw SKU string in staging.flat_sales (may contain comma-packed lists)."),
  productNames: z
    .string()
    .optional()
    .describe("Raw product name string in staging.flat_sales."),
  sku: z.string().optional().describe("Canonical SKU from public.products."),
  productName: z.string().optional().describe("Canonical product name."),
  categoryName: z.string().optional().describe("Category name."),
  orderId: z.string().optional().describe("Order identifier."),
  orderDate: z.string().optional().describe("Order date in YYYY-MM-DD format."),
  status: z.string().optional().describe("Order lifecycle status."),
  lineNumber: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("1-based line item position inside normalized order_items."),
  quantitiesRaw: z
    .string()
    .optional()
    .describe("Raw delimited quantities cell from staging.flat_sales."),
  quantity: z.number().int().min(0).optional().describe("Atomic line quantity."),
  unitPrice: z.number().optional().describe("Historical line unit price paid."),
  rowCount: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Matching row count inside staging.flat_sales."),
  customerCount: z.number().int().min(0).optional().describe("Distinct customer count."),
  orderCount: z.number().int().min(0).optional().describe("Distinct order count."),
  unitsSold: z.number().int().min(0).optional().describe("Total units sold."),
  revenue: z.number().optional().describe("Line or aggregate sales revenue."),
  minOrderDate: z.string().optional().describe("Earliest matching order date."),
  maxOrderDate: z.string().optional().describe("Latest matching order date."),
});

export type DesignComparisonRow = z.infer<typeof designComparisonRowSchema>;

export interface DesignComparisonResult {
  companyId: string;
  companyName: string;
  comparison: DesignComparisonId;
  includeCancelled: boolean;
  limit: number;
  seeded: boolean;
  flatRowCount: number;
  normalizedRowCount: number;
  flatRows: DesignComparisonRow[];
  normalizedRows: DesignComparisonRow[];
  anomalies: string[];
  summary: string;
}

interface ComparisonHandlerContext {
  client: Client;
  orgId: string;
  includeCancelled: boolean;
  limit: number;
}

type ComparisonRunner = (ctx: ComparisonHandlerContext) => Promise<{
  flatRows: DesignComparisonRow[];
  normalizedRows: DesignComparisonRow[];
  anomalies: string[];
  summaryNote: string;
}>;

async function detectCityConflicts(client: Client, orgId: string): Promise<string[]> {
  const res = await client.query<{
    customer_id: string;
    customer_name: string;
    flat_cities: string[];
    canonical_city: string;
  }>(
    `SELECT
       fs.customer_id,
       MIN(fs.customer_name) AS customer_name,
       ARRAY_AGG(DISTINCT fs.customer_city ORDER BY fs.customer_city) AS flat_cities,
       MAX(cu.city) AS canonical_city
     FROM staging.flat_sales AS fs
     LEFT JOIN public.customers AS cu
       ON cu.org_id = fs.org_id AND cu.customer_id = fs.customer_id
     WHERE fs.org_id = $1
     GROUP BY fs.customer_id
     HAVING COUNT(DISTINCT fs.customer_city) > 1
     ORDER BY fs.customer_id ASC`,
    [orgId]
  );

  return res.rows.map(
    (row) =>
      `Update anomaly (city conflict): ${row.customer_name} (${row.customer_id}) appears under cities [${row.flat_cities.join(", ")}] in staging.flat_sales, whereas 3NF public.customers enforces canonical city "${row.canonical_city}".`
  );
}

async function detectProductAndCatalogAnomalies(
  client: Client,
  orgId: string
): Promise<string[]> {
  const anomalies: string[] = [];

  const multiRes = await client.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM staging.flat_sales
     WHERE org_id = $1 AND product_codes LIKE '%,%'`,
    [orgId]
  );
  const multiCount = toFiniteInt(multiRes.rows[0]?.cnt ?? "0", "multi_count");
  if (multiCount > 0) {
    anomalies.push(
      `1NF violation (multi-product cells): ${multiCount} row(s) in staging.flat_sales pack comma-separated SKUs into product_codes, hiding individual SKU revenue in unnormalized groupings.`
    );
  }

  const driftRes = await client.query<{
    product_code: string;
    flat_category: string;
    canonical_category: string;
    row_count: number;
  }>(
    `SELECT
       fs.product_codes AS product_code,
       fs.category_name AS flat_category,
       c.name AS canonical_category,
       COUNT(*)::int AS row_count
     FROM staging.flat_sales AS fs
     JOIN public.products AS p
       ON p.org_id = fs.org_id AND p.sku = fs.product_codes
     JOIN public.categories AS c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE fs.org_id = $1
       AND fs.product_codes NOT LIKE '%,%'
       AND fs.category_name <> c.name
     GROUP BY fs.product_codes, fs.category_name, c.name
     ORDER BY fs.product_codes ASC, fs.category_name ASC`,
    [orgId]
  );
  for (const row of driftRes.rows) {
    anomalies.push(
      `Update anomaly (category drift): ${row.product_code} appears with category "${row.flat_category}" on ${row.row_count} flat row(s) instead of canonical "${row.canonical_category}" in public.categories.`
    );
  }

  const missingProdRes = await client.query<{ sku: string; name: string }>(
    `SELECT p.sku, p.name
     FROM public.products AS p
     WHERE p.org_id = $1
       AND EXISTS (
         SELECT 1
         FROM staging.flat_sales AS fs_any
         WHERE fs_any.org_id = $1
       )
       AND NOT EXISTS (
         SELECT 1
         FROM staging.flat_sales AS fs
         WHERE fs.org_id = p.org_id
           AND p.sku = ANY(REGEXP_SPLIT_TO_ARRAY(TRIM(fs.product_codes), '\\s*,\\s*'))
       )
     ORDER BY p.sku ASC`,
    [orgId]
  );
  for (const row of missingProdRes.rows) {
    anomalies.push(
      `Insert anomaly solved in 3NF: ${row.sku} (${row.name}) exists in public.products and is missing from imported staging.flat_sales rows, because staging.flat_sales cannot store unpurchased catalog products.`
    );
  }

  return anomalies;
}

const COMPARISON_HANDLERS: Record<DesignComparisonId, ComparisonRunner> = {
  async revenue_by_city({ client, orgId, includeCancelled, limit }) {
    const [flatRes, normCities, cityAnomalies] = await Promise.all([
      client.query<Record<string, unknown>>(
        `SELECT
           fs.customer_city AS city,
           COUNT(DISTINCT fs.customer_id)::int AS customer_count,
           COUNT(DISTINCT fs.order_id)::int AS order_count,
           ROUND(COALESCE(SUM(fs.line_total), 0), 2) AS revenue
         FROM staging.flat_sales AS fs
         WHERE fs.org_id = $1
           AND ($2::boolean OR fs.order_status <> 'cancelled')
         GROUP BY fs.customer_city
         ORDER BY revenue DESC, fs.customer_city ASC
         LIMIT $3`,
        [orgId, includeCancelled, limit]
      ),
      queryNormalizedRevenueByCity(client, orgId, includeCancelled, limit),
      detectCityConflicts(client, orgId),
    ]);

    const flatRows: DesignComparisonRow[] = flatRes.rows.map((r) => {
      const city = String(r.city);
      return {
        label: city,
        city,
        customerCount: toFiniteInt(r.customer_count, "flat customer_count"),
        orderCount: toFiniteInt(r.order_count, "flat order_count"),
        revenue: roundMoney(r.revenue, "flat revenue"),
      };
    });

    const normalizedRows: DesignComparisonRow[] = normCities.map((c) => ({
      label: c.city,
      city: c.city,
      customerCount: c.customerCount,
      orderCount: c.orderCount,
      unitsSold: c.unitsSold,
      revenue: c.revenue,
    }));

    return {
      flatRows,
      normalizedRows,
      anomalies: cityAnomalies,
      summaryNote: `City revenue comparison (${flatRows.length} flat city buckets vs ${normalizedRows.length} canonical 3NF cities; ${cityAnomalies.length} conflict anomaly detected).`,
    };
  },

  async top_products_by_revenue({ client, orgId, includeCancelled, limit }) {
    const [flatRes, normProductsResult, prodAnomalies] = await Promise.all([
      client.query<Record<string, unknown>>(
        `SELECT
           fs.product_codes,
           fs.product_names,
           fs.category_name,
           COUNT(DISTINCT fs.order_id)::int AS order_count,
           ROUND(COALESCE(SUM(fs.line_total), 0), 2) AS revenue
         FROM staging.flat_sales AS fs
         WHERE fs.org_id = $1
           AND ($2::boolean OR fs.order_status <> 'cancelled')
         GROUP BY fs.product_codes, fs.product_names, fs.category_name
         ORDER BY revenue DESC, fs.product_codes ASC
         LIMIT $3`,
        [orgId, includeCancelled, limit]
      ),
      queryNormalizedTopProducts(client, orgId, includeCancelled, limit),
      detectProductAndCatalogAnomalies(client, orgId),
    ]);

    const flatRows: DesignComparisonRow[] = flatRes.rows.map((r) => {
      const productCodes = String(r.product_codes);
      const productNames = String(r.product_names);
      return {
        label: `${productCodes} - ${productNames}`,
        productCodes,
        productNames,
        categoryName: String(r.category_name),
        orderCount: toFiniteInt(r.order_count, "flat order_count"),
        revenue: roundMoney(r.revenue, "flat revenue"),
      };
    });

    const normalizedRows: DesignComparisonRow[] = normProductsResult.items.map((item) => ({
      label: `${item.sku} - ${item.productName}`,
      sku: item.sku,
      productName: item.productName,
      categoryName: item.categoryName,
      orderCount: item.orderCount,
      unitsSold: item.unitsSold,
      revenue: item.revenue,
    }));

    return {
      flatRows,
      normalizedRows,
      anomalies: prodAnomalies,
      summaryNote: `Top products comparison (${flatRows.length} flat groups vs ${normalizedRows.length} normalized SKUs; ${prodAnomalies.length} structural/catalog anomaly detected).`,
    };
  },

  async customer_city_conflicts({ client, orgId, limit }) {
    const [flatRes, normRes, cityAnomalies] = await Promise.all([
      client.query<Record<string, unknown>>(
        `WITH conflicted_customers AS (
           SELECT fs.customer_id
           FROM staging.flat_sales AS fs
           WHERE fs.org_id = $1
           GROUP BY fs.customer_id
           HAVING COUNT(DISTINCT fs.customer_city) > 1
         )
         SELECT
           fs.customer_id,
           MAX(fs.customer_name) AS customer_name,
           fs.customer_city AS city,
           COUNT(*)::int AS row_count,
           MIN(fs.order_date)::text AS min_order_date,
           MAX(fs.order_date)::text AS max_order_date
         FROM staging.flat_sales AS fs
         JOIN conflicted_customers AS cc
           ON cc.customer_id = fs.customer_id
         WHERE fs.org_id = $1
         GROUP BY fs.customer_id, fs.customer_city
         ORDER BY fs.customer_id ASC, min_order_date ASC
         LIMIT $2`,
        [orgId, limit]
      ),
      client.query<Record<string, unknown>>(
        `WITH conflicted_customers AS (
           SELECT fs.customer_id
           FROM staging.flat_sales AS fs
           WHERE fs.org_id = $1
           GROUP BY fs.customer_id
           HAVING COUNT(DISTINCT fs.customer_city) > 1
         )
         SELECT
           cu.customer_id,
           cu.name AS customer_name,
           cu.city,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           MIN(o.order_date)::text AS min_order_date,
           MAX(o.order_date)::text AS max_order_date
         FROM public.customers AS cu
         LEFT JOIN public.orders AS o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         WHERE cu.org_id = $1
           AND (
             NOT EXISTS (SELECT 1 FROM conflicted_customers)
             OR cu.customer_id IN (SELECT customer_id FROM conflicted_customers)
           )
         GROUP BY cu.customer_id, cu.name, cu.city
         ORDER BY cu.customer_id ASC
         LIMIT $2`,
        [orgId, limit]
      ),
      detectCityConflicts(client, orgId),
    ]);

    const flatRows: DesignComparisonRow[] = flatRes.rows.map((r) => {
      const customerName = String(r.customer_name);
      const city = String(r.city);
      return {
        label: `${customerName} (${city})`,
        customerId: String(r.customer_id),
        customerName,
        city,
        rowCount: toFiniteInt(r.row_count, "flat row_count"),
        minOrderDate: String(r.min_order_date),
        maxOrderDate: String(r.max_order_date),
      };
    });

    const normalizedRows: DesignComparisonRow[] = normRes.rows.map((r) => {
      const customerName = String(r.customer_name);
      const city = String(r.city);
      return {
        label: `${customerName} (${city})`,
        customerId: String(r.customer_id),
        customerName,
        city,
        orderCount: toFiniteInt(r.order_count, "norm order_count"),
        ...(r.min_order_date ? { minOrderDate: String(r.min_order_date) } : {}),
        ...(r.max_order_date ? { maxOrderDate: String(r.max_order_date) } : {}),
      };
    });

    return {
      flatRows,
      normalizedRows,
      anomalies: cityAnomalies,
      summaryNote: `Customer city conflict check (${flatRows.length} conflicting city entries in staging.flat_sales vs ${normalizedRows.length} canonical customer row(s) in public.customers).`,
    };
  },

  async multi_product_cells({ client, orgId, limit }) {
    const [flatRes, normRes, prodAnomalies] = await Promise.all([
      client.query<Record<string, unknown>>(
        `SELECT
           fs.order_id,
           fs.order_date::text AS order_date,
           fs.order_status AS status,
           fs.product_codes,
           fs.product_names,
           fs.category_name,
           fs.quantities AS quantities_raw,
           fs.line_total AS revenue
         FROM staging.flat_sales AS fs
         WHERE fs.org_id = $1
           AND fs.product_codes LIKE '%,%'
         ORDER BY fs.order_date ASC, fs.order_id ASC
         LIMIT $2`,
        [orgId, limit]
      ),
      client.query<Record<string, unknown>>(
        `WITH multi_orders AS (
           SELECT fs.order_id
           FROM staging.flat_sales AS fs
           WHERE fs.org_id = $1
             AND fs.product_codes LIKE '%,%'
           ORDER BY fs.order_date ASC, fs.order_id ASC
           LIMIT $2
         )
         SELECT
           o.order_id,
           o.order_date::text AS order_date,
           o.status,
           oi.line_number,
           p.sku,
           p.name AS product_name,
           c.name AS category_name,
           oi.quantity,
           oi.unit_price,
           ROUND(oi.quantity * oi.unit_price, 2) AS revenue
         FROM multi_orders AS mo
         JOIN public.orders AS o
           ON o.org_id = $1 AND o.order_id = mo.order_id
         JOIN public.order_items AS oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         JOIN public.products AS p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN public.categories AS c
           ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE o.org_id = $1
         ORDER BY o.order_date ASC, o.order_id ASC, oi.line_number ASC`,
        [orgId, limit]
      ),
      detectProductAndCatalogAnomalies(client, orgId),
    ]);

    const flatRows: DesignComparisonRow[] = flatRes.rows.map((r) => {
      const orderId = String(r.order_id);
      const productCodes = String(r.product_codes);
      return {
        label: `${orderId}: [${productCodes}]`,
        orderId,
        orderDate: String(r.order_date),
        status: String(r.status),
        productCodes,
        productNames: String(r.product_names),
        categoryName: String(r.category_name),
        quantitiesRaw: String(r.quantities_raw),
        revenue: roundMoney(r.revenue, "flat revenue"),
      };
    });

    const normalizedRows: DesignComparisonRow[] = normRes.rows.map((r) => {
      const orderId = String(r.order_id);
      const lineNumber = toFiniteInt(r.line_number, "line_number");
      const sku = String(r.sku);
      return {
        label: `${orderId}#${lineNumber}: ${sku}`,
        orderId,
        orderDate: String(r.order_date),
        status: String(r.status),
        lineNumber,
        sku,
        productName: String(r.product_name),
        categoryName: String(r.category_name),
        quantity: toFiniteInt(r.quantity, "quantity"),
        unitPrice: roundMoney(r.unit_price, "unit_price"),
        revenue: roundMoney(r.revenue, "norm revenue"),
      };
    });

    return {
      flatRows,
      normalizedRows,
      anomalies: prodAnomalies,
      summaryNote: `Multi-product 1NF comparison: ${flatRows.length} comma-packed flat row(s) split into ${normalizedRows.length} atomic order_items lines.`,
    };
  },
};

/**
 * Compare unnormalized `staging.flat_sales` against normalized 3NF tables strictly
 * for the caller's verified company.
 */
export async function runDesignComparison(
  client: Client,
  tenant: TenantContext,
  options: {
    comparison: DesignComparisonId;
    limit: number;
    includeCancelled: boolean;
  }
): Promise<DesignComparisonResult> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeLimit = normalizeRowLimit(options.limit);
  const hasData = await companyHasSeededSalesData(client, safeOrgId, true);
  if (!hasData) {
    return {
      companyId: safeOrgId,
      companyName: tenant.companyName,
      comparison: options.comparison,
      includeCancelled: options.includeCancelled,
      limit: safeLimit,
      seeded: false,
      flatRowCount: 0,
      normalizedRowCount: 0,
      flatRows: [],
      normalizedRows: [],
      anomalies: [],
      summary: buildUnseededHint(tenant),
    };
  }

  const runner = COMPARISON_HANDLERS[options.comparison];
  const { flatRows, normalizedRows, anomalies, summaryNote } = await runner({
    client,
    orgId: safeOrgId,
    includeCancelled: options.includeCancelled,
    limit: safeLimit,
  });

  return {
    companyId: safeOrgId,
    companyName: tenant.companyName,
    comparison: options.comparison,
    includeCancelled: options.includeCancelled,
    limit: safeLimit,
    seeded: true,
    flatRowCount: flatRows.length,
    normalizedRowCount: normalizedRows.length,
    flatRows,
    normalizedRows,
    anomalies,
    summary: `[${tenant.companyName}] ${summaryNote}`,
  };
}
