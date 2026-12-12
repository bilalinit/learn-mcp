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

interface CategorySeedRow {
  category_id: string;
  name: string;
  tax_rate: string;
}

interface CustomerSeedRow {
  customer_id: string;
  name: string;
  email: string;
  city: string;
}

interface ProductSeedRow {
  product_id: string;
  category_id: string;
  sku: string;
  name: string;
  description: string;
  description_embedding: string | null;
  catalog_price: string;
  is_active: boolean;
}

interface OrderSeedRow {
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
}

interface OrderItemSeedRow {
  order_id: string;
  line_number: number;
  product_id: string;
  quantity: number;
  unit_price: string;
}

interface StagingSeedRow {
  order_id: string;
  order_date: string;
  order_status: string;
  customer_id: string;
  customer_name: string;
  customer_email: string;
  customer_city: string;
  product_codes: string;
  product_names: string;
  category_name: string;
  category_tax_rate: string;
  catalog_prices: string;
  unit_prices: string;
  quantities: string;
  line_total: string;
}

/**
 * Idempotently copy Stockroom's demo sales dataset (`org_demo_stockroom`) into a
 * target company's `org_id` under FORCE ROW LEVEL SECURITY by reading demo rows
 * under `DEMO_ORG_ID` and writing target rows under `targetOrgId` in one transaction.
 */
export async function seedOrgFromDemo(
  client: Client,
  targetOrgId: string,
  options: { normalizedOnly?: boolean } = {}
): Promise<SeedOrgSummary> {
  const safeOrgId = validateTenantSegment("orgId", targetOrgId);
  if (safeOrgId === DEMO_ORG_ID) {
    throw new Error(
      `Refusing to seed "${DEMO_ORG_ID}" into itself; pass your signed-in Better Auth orgId.`
    );
  }

  await client.query("BEGIN");
  try {
    // Under FORCE ROW LEVEL SECURITY, read demo rows strictly under DEMO_ORG_ID first.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);

    const demoCategories = await client.query<CategorySeedRow>(
      `SELECT category_id, name, tax_rate::text
       FROM public.categories
       WHERE org_id = $1
       ORDER BY category_id ASC`,
      [DEMO_ORG_ID]
    );
    if (demoCategories.rows.length === 0) {
      throw new Error(
        `Demo company "${DEMO_ORG_ID}" has no data yet. Run db:migrate before db:seed.`
      );
    }

    const [demoCustomers, demoProducts, demoOrders, demoOrderItems, demoStaging] =
      await Promise.all([
        client.query<CustomerSeedRow>(
          `SELECT customer_id, name, email, city
           FROM public.customers
           WHERE org_id = $1
           ORDER BY customer_id ASC`,
          [DEMO_ORG_ID]
        ),
        client.query<ProductSeedRow>(
          `SELECT product_id, category_id, sku, name, description, description_embedding::text AS description_embedding, catalog_price::text, is_active
           FROM public.products
           WHERE org_id = $1
           ORDER BY product_id ASC`,
          [DEMO_ORG_ID]
        ),
        client.query<OrderSeedRow>(
          `SELECT order_id, customer_id, order_date::text AS order_date, status
           FROM public.orders
           WHERE org_id = $1
           ORDER BY order_id ASC`,
          [DEMO_ORG_ID]
        ),
        client.query<OrderItemSeedRow>(
          `SELECT order_id, line_number, product_id, quantity, unit_price::text
           FROM public.order_items
           WHERE org_id = $1
           ORDER BY order_id ASC, line_number ASC`,
          [DEMO_ORG_ID]
        ),
        // The application connector cannot write the legacy flat-sales teaching table.
        options.normalizedOnly ? { rows: [] as StagingSeedRow[] } : client.query<StagingSeedRow>(
          `SELECT
             order_id,
             order_date::text AS order_date,
             order_status,
             customer_id,
             customer_name,
             customer_email,
             customer_city,
             product_codes,
             product_names,
             category_name,
             category_tax_rate,
             catalog_prices,
             unit_prices,
             quantities,
             line_total::text
           FROM staging.flat_sales
           WHERE org_id = $1
           ORDER BY row_id ASC`,
          [DEMO_ORG_ID]
        ),
      ]);

    // Switch transaction-local tenant context to target company before inserting.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [safeOrgId]);

    const categoriesRes = await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
       SELECT $1, t.category_id, t.name, t.tax_rate::numeric(5, 4)
       FROM UNNEST($2::text[], $3::text[], $4::text[]) AS t(category_id, name, tax_rate)
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [
        safeOrgId,
        demoCategories.rows.map((r) => r.category_id),
        demoCategories.rows.map((r) => r.name),
        demoCategories.rows.map((r) => r.tax_rate),
      ]
    );

    const customersRes = await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, t.customer_id, t.name, t.email, t.city
       FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[])
         AS t(customer_id, name, email, city)
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [
        safeOrgId,
        demoCustomers.rows.map((r) => r.customer_id),
        demoCustomers.rows.map((r) => r.name),
        demoCustomers.rows.map((r) => r.email),
        demoCustomers.rows.map((r) => r.city),
      ]
    );

    const productsRes = await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, sku, name, description, description_embedding, catalog_price, is_active)
       SELECT $1, t.product_id, t.category_id, t.sku, t.name, t.description, t.description_embedding::vector(1024), t.catalog_price::numeric(10, 2), t.is_active
       FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::boolean[])
         AS t(product_id, category_id, sku, name, description, description_embedding, catalog_price, is_active)
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [
        safeOrgId,
        demoProducts.rows.map((r) => r.product_id),
        demoProducts.rows.map((r) => r.category_id),
        demoProducts.rows.map((r) => r.sku),
        demoProducts.rows.map((r) => r.name),
        demoProducts.rows.map((r) => r.description),
        demoProducts.rows.map((r) => r.description_embedding),
        demoProducts.rows.map((r) => r.catalog_price),
        demoProducts.rows.map((r) => r.is_active),
      ]
    );

    const ordersRes = await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, t.order_id, t.customer_id, t.order_date::date, t.status
       FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[])
         AS t(order_id, customer_id, order_date, status)
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [
        safeOrgId,
        demoOrders.rows.map((r) => r.order_id),
        demoOrders.rows.map((r) => r.customer_id),
        demoOrders.rows.map((r) => r.order_date),
        demoOrders.rows.map((r) => r.status),
      ]
    );

    const orderItemsRes = await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
       SELECT $1, t.order_id, t.line_number, t.product_id, t.quantity, t.unit_price::numeric(10, 2)
       FROM UNNEST($2::text[], $3::int[], $4::text[], $5::int[], $6::text[])
         AS t(order_id, line_number, product_id, quantity, unit_price)
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
      [
        safeOrgId,
        demoOrderItems.rows.map((r) => r.order_id),
        demoOrderItems.rows.map((r) => r.line_number),
        demoOrderItems.rows.map((r) => r.product_id),
        demoOrderItems.rows.map((r) => r.quantity),
        demoOrderItems.rows.map((r) => r.unit_price),
      ]
    );

    const stagingRes = options.normalizedOnly ? { rowCount: 0 } : await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_id, order_date, order_status, customer_id, customer_name,
         customer_email, customer_city, product_codes, product_names, category_name,
         category_tax_rate, catalog_prices, unit_prices, quantities, line_total
       )
       SELECT
         $1, t.order_id, t.order_date::date, t.order_status, t.customer_id, t.customer_name,
         t.customer_email, t.customer_city, t.product_codes, t.product_names, t.category_name,
         t.category_tax_rate, t.catalog_prices, t.unit_prices, t.quantities, t.line_total::numeric(10, 2)
       FROM UNNEST(
         $2::text[], $3::text[], $4::text[], $5::text[], $6::text[],
         $7::text[], $8::text[], $9::text[], $10::text[], $11::text[],
         $12::text[], $13::text[], $14::text[], $15::text[], $16::text[]
       ) WITH ORDINALITY AS t(
         order_id, order_date, order_status, customer_id, customer_name,
         customer_email, customer_city, product_codes, product_names, category_name,
         category_tax_rate, catalog_prices, unit_prices, quantities, line_total, ord
       )
       WHERE NOT EXISTS (
         SELECT 1
         FROM staging.flat_sales AS existing
         WHERE existing.org_id = $1
           AND existing.order_id = t.order_id
           AND existing.product_codes = t.product_codes
       )
       ORDER BY t.ord ASC`,
      [
        safeOrgId,
        demoStaging.rows.map((r) => r.order_id),
        demoStaging.rows.map((r) => r.order_date),
        demoStaging.rows.map((r) => r.order_status),
        demoStaging.rows.map((r) => r.customer_id),
        demoStaging.rows.map((r) => r.customer_name),
        demoStaging.rows.map((r) => r.customer_email),
        demoStaging.rows.map((r) => r.customer_city),
        demoStaging.rows.map((r) => r.product_codes),
        demoStaging.rows.map((r) => r.product_names),
        demoStaging.rows.map((r) => r.category_name),
        demoStaging.rows.map((r) => r.category_tax_rate),
        demoStaging.rows.map((r) => r.catalog_prices),
        demoStaging.rows.map((r) => r.unit_prices),
        demoStaging.rows.map((r) => r.quantities),
        demoStaging.rows.map((r) => r.line_total),
      ]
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
