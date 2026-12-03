import type { Client } from "pg";
import { validateTenantSegment } from "../auth/tenant.ts";

export const DEMO_ORG_ID = "org_demo_stockroom";

export interface SeedOrgSummary {
  orgId: string;
  categoriesInserted: number;
  customersInserted: number;
  productsInserted: number;
  ordersInserted: number;
  orderItemsInserted: number;
  stagingRowsInserted: number;
}

/**
 * Idempotently copy Stockroom's demo sales dataset (`org_demo_stockroom`) into a
 * target company's `org_id` across both the 5 normalized 3NF tables and `staging.flat_sales`.
 * Runs inside a single transaction so partial seeds cannot occur.
 */
export async function seedOrgFromDemo(
  client: Client,
  targetOrgId: string
): Promise<SeedOrgSummary> {
  const safeOrgId = validateTenantSegment("orgId", targetOrgId);
  if (safeOrgId === DEMO_ORG_ID) {
    throw new Error(
      `Refusing to seed "${DEMO_ORG_ID}" into itself; pass your signed-in Better Auth orgId.`
    );
  }

  await client.query("BEGIN");
  try {
    const demoCheck = await client.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.categories WHERE org_id = $1",
      [DEMO_ORG_ID]
    );
    if (Number(demoCheck.rows[0]?.cnt ?? 0) === 0) {
      throw new Error(
        `Demo company "${DEMO_ORG_ID}" has no data yet. Run db:migrate before db:seed.`
      );
    }

    const categoriesRes = await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
       SELECT $1, category_id, name, tax_rate
       FROM public.categories
       WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [safeOrgId, DEMO_ORG_ID]
    );

    const customersRes = await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM public.customers
       WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [safeOrgId, DEMO_ORG_ID]
    );

    const productsRes = await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price, is_active)
       SELECT $1, product_id, category_id, sku, name, catalog_price, is_active
       FROM public.products
       WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [safeOrgId, DEMO_ORG_ID]
    );

    const ordersRes = await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status
       FROM public.orders
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [safeOrgId, DEMO_ORG_ID]
    );

    const orderItemsRes = await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
       SELECT $1, order_id, line_number, product_id, quantity, unit_price
       FROM public.order_items
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
      [safeOrgId, DEMO_ORG_ID]
    );

    const stagingRes = await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_id, order_date, order_status, customer_id, customer_name,
         customer_email, customer_city, product_codes, product_names, category_name,
         category_tax_rate, catalog_prices, unit_prices, quantities, line_total
       )
       SELECT
         $1, src.order_id, src.order_date, src.order_status, src.customer_id, src.customer_name,
         src.customer_email, src.customer_city, src.product_codes, src.product_names, src.category_name,
         src.category_tax_rate, src.catalog_prices, src.unit_prices, src.quantities, src.line_total
       FROM staging.flat_sales AS src
       WHERE src.org_id = $2
         AND NOT EXISTS (
           SELECT 1
           FROM staging.flat_sales AS existing
           WHERE existing.org_id = $1
             AND existing.order_id = src.order_id
             AND existing.product_codes = src.product_codes
         )
       ORDER BY src.row_id ASC`,
      [safeOrgId, DEMO_ORG_ID]
    );

    await client.query("COMMIT");

    return {
      orgId: safeOrgId,
      categoriesInserted: categoriesRes.rowCount ?? 0,
      customersInserted: customersRes.rowCount ?? 0,
      productsInserted: productsRes.rowCount ?? 0,
      ordersInserted: ordersRes.rowCount ?? 0,
      orderItemsInserted: orderItemsRes.rowCount ?? 0,
      stagingRowsInserted: stagingRes.rowCount ?? 0,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
