/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  applyD1Migrations,
  env,
} from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenantOnClient, resolveDatabaseUrl, withPgClient } from "../src/db/client";
import {
  BILLING_RESOURCE_URI, DASHBOARD_RESOURCE_URI,
  ORDER_FORM_RESOURCE_URI,
  ORDERS_TABLE_RESOURCE_URI,
  SALES_CHART_RESOURCE_URI,
  TASK_STATUS_RESOURCE_URI,
} from "../src/widgets/resources";
import {
  type CallToolResult,
  callTool,
  clearAuthDb,
  createDeterministicOrgToken,
  postMcp,
} from "./helpers/mcp-oauth";

const ORG_WIDGET_A = "org_widget_sh_alpha";
const ORG_WIDGET_B = "org_widget_ent_beta";
const XSS_CUSTOMER_NAME = `<img src=x onerror=alert("xss")> Safe Text Corp`;

async function cleanupWidgetTestOrgs(
  sharedUrl: string,
  enterpriseUrl: string
): Promise<void> {
  const targets: Array<[string, string[]]> = [
    [sharedUrl, [ORG_WIDGET_A]],
    [enterpriseUrl, [ORG_WIDGET_B]],
  ];

  for (const [dbUrl, orgIds] of targets) {
    await withPgClient(
      dbUrl,
      async (client) => {
        for (const orgId of orgIds) {
          await forTenantOnClient(client, orgId, async () => {
            await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
            await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
            await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
            await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
            await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
          });
        }
      },
      { connectionTimeoutMillis: 25_000, queryTimeoutMillis: 25_000 }
    );
  }
}

describe("Step 20 MCP Apps resources, tool UI linkage, fallbacks, and tenant isolation", () => {
  const testEnv = env as unknown as {
    DB: D1Database;
    TEST_DATABASE_URL?: string;
    TEST_ENTERPRISE_DATABASE_URL?: string;
    TEST_MIGRATIONS: D1Migration[];
  };

  let sharedOwnerUrl = "";
  let enterpriseOwnerUrl = "";
  let tokenA = "";
  let tokenB = "";

  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await clearAuthDb(testEnv.DB);

    sharedOwnerUrl = resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL });
    enterpriseOwnerUrl = resolveDatabaseUrl({
      DATABASE_URL: testEnv.TEST_ENTERPRISE_DATABASE_URL,
    });

    await withPgClient(
      sharedOwnerUrl,
      async (client) => {
        await forTenantOnClient(client, ORG_WIDGET_A, async () => {
          await client.query("DELETE FROM public.orders WHERE org_id = $1", [ORG_WIDGET_A]);
          await client.query("DELETE FROM public.products WHERE org_id = $1", [ORG_WIDGET_A]);
          await client.query("DELETE FROM public.customers WHERE org_id = $1", [ORG_WIDGET_A]);
          await client.query("DELETE FROM public.categories WHERE org_id = $1", [ORG_WIDGET_A]);
          await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [ORG_WIDGET_A]);
          await client.query(
            `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
             VALUES ($1, 'cat_dry_staples', 'Dry Staples', 0.0500)`,
            [ORG_WIDGET_A]
          );
          await client.query(
            `INSERT INTO public.customers (org_id, customer_id, name, email, city)
             VALUES
               ($1, 'cust_lahore_mart', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore'),
               ($1, 'cust_widget_xss', $2, 'xss@alpha.example', 'Karachi')`,
            [ORG_WIDGET_A, XSS_CUSTOMER_NAME]
          );
          await client.query(
            `INSERT INTO public.products (org_id, product_id, category_id, sku, name, description, catalog_price, is_active)
             VALUES
               ($1, 'prod_sku_101', 'cat_dry_staples', 'SKU-101', 'Basmati Rice 25kg', 'Aged long-grain basmati rice in 25 kg woven bags.', 38.00, true),
               ($1, 'prod_sku_104', 'cat_dry_staples', 'SKU-104', 'Cooking Oil 16L', 'Refined vegetable cooking oil in 16-liter tins.', 29.50, true)`,
            [ORG_WIDGET_A]
          );
          await client.query(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
             VALUES
               ($1, 'ord_alpha_1', 'cust_lahore_mart', '2026-10-10', 'delivered'),
               ($1, 'ord_alpha_2', 'cust_widget_xss', '2026-10-11', 'pending')`,
            [ORG_WIDGET_A]
          );
          await client.query(
            `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
             VALUES
               ($1, 'ord_alpha_1', 1, 'prod_sku_101', 5, 38.00),
               ($1, 'ord_alpha_2', 1, 'prod_sku_104', 2, 29.50)`,
            [ORG_WIDGET_A]
          );
        });
      },
      { connectionTimeoutMillis: 25_000, queryTimeoutMillis: 25_000 }
    );

    await withPgClient(
      enterpriseOwnerUrl,
      async (client) => {
        await forTenantOnClient(client, ORG_WIDGET_B, async () => {
          await client.query("DELETE FROM public.orders WHERE org_id = $1", [ORG_WIDGET_B]);
          await client.query("DELETE FROM public.products WHERE org_id = $1", [ORG_WIDGET_B]);
          await client.query("DELETE FROM public.customers WHERE org_id = $1", [ORG_WIDGET_B]);
          await client.query("DELETE FROM public.categories WHERE org_id = $1", [ORG_WIDGET_B]);
          await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [ORG_WIDGET_B]);
          await client.query(
            `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
             VALUES ($1, 'cat_ent_b', 'Enterprise Logistics', 0.0500)`,
            [ORG_WIDGET_B]
          );
          await client.query(
            `INSERT INTO public.customers (org_id, customer_id, name, email, city)
             VALUES ($1, 'cust_ent_only', 'Enterprise Only Buyer', 'buyer@entb.example', 'Quetta')`,
            [ORG_WIDGET_B]
          );
          await client.query(
            `INSERT INTO public.products (org_id, product_id, category_id, sku, name, description, catalog_price, is_active)
             VALUES ($1, 'prod_ent_only', 'cat_ent_b', 'ENT-900', 'Enterprise Pallet Crate', 'Heavy-duty enterprise shipping crate.', 240.00, true)`,
            [ORG_WIDGET_B]
          );
          await client.query(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, 'ord_ent_only_1', 'cust_ent_only', '2026-10-12', 'confirmed')`,
            [ORG_WIDGET_B]
          );
          await client.query(
            `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
             VALUES ($1, 'ord_ent_only_1', 1, 'prod_ent_only', 3, 240.00)`,
            [ORG_WIDGET_B]
          );
        });
      },
      { connectionTimeoutMillis: 25_000, queryTimeoutMillis: 25_000 }
    );

    const bundleA = await createDeterministicOrgToken(testEnv.DB, {
      name: "Alpha Staff",
      email: "alpha-widget@stockroom.example",
      orgId: ORG_WIDGET_A,
      companyName: "Widget Alpha Co",
      role: "admin",
    });
    tokenA = bundleA.accessToken;

    const bundleB = await createDeterministicOrgToken(testEnv.DB, {
      name: "Beta Staff",
      email: "beta-widget@stockroom.example",
      orgId: ORG_WIDGET_B,
      companyName: "Widget Beta Enterprise",
      role: "admin",
    });
    const nowIso = new Date().toISOString();
    await testEnv.DB.prepare(
      `INSERT INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
       VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE', ?, ?)
       ON CONFLICT("org_id") DO UPDATE SET
         "tier" = excluded."tier",
         "db_binding_name" = excluded."db_binding_name",
         "updated_at" = excluded."updated_at"`
    )
      .bind(ORG_WIDGET_B, nowIso, nowIso)
      .run();
    tokenB = bundleB.accessToken;
  }, 180_000);

  afterAll(async () => {
    await cleanupWidgetTestOrgs(sharedOwnerUrl, enterpriseOwnerUrl);
  }, 180_000);

  it("registers the dashboard and existing widget resources with MCP Apps MIME, CSP, and auth gating", async () => {
    const unauth = await postMcp<unknown>(1, "resources/list", {});
    expect(unauth.status).toBe(401);

    const listRes = await postMcp<{
      resources: Array<{
        uri: string;
        name: string;
        mimeType?: string;
        _meta?: { ui?: { csp?: Record<string, unknown>; prefersBorder?: boolean } };
      }>;
    }>(2, "resources/list", {}, tokenA);
    expect(listRes.status).toBe(200);
    const resources = listRes.body.result?.resources ?? [];
    expect(resources.map((r) => r.uri).sort()).toEqual([
      BILLING_RESOURCE_URI, DASHBOARD_RESOURCE_URI,
      ORDER_FORM_RESOURCE_URI,
      ORDERS_TABLE_RESOURCE_URI,
      SALES_CHART_RESOURCE_URI,
      TASK_STATUS_RESOURCE_URI,
    ]);

    for (const resource of resources) {
      expect(resource.mimeType).toBe("text/html;profile=mcp-app");
      expect(resource._meta?.ui?.csp).toEqual({
        connectDomains: [],
        resourceDomains: [],
        baseUriDomains: [],
      });

      const readRes = await postMcp<{
        contents: Array<{
          uri: string;
          mimeType?: string;
          text?: string;
          _meta?: { ui?: { csp?: Record<string, unknown> } };
        }>;
      }>(3, "resources/read", { uri: resource.uri }, tokenA);
      expect(readRes.status).toBe(200);
      const item = readRes.body.result?.contents[0];
      expect(item?.uri).toBe(resource.uri);
      expect(item?.mimeType).toBe("text/html;profile=mcp-app");
      expect(item?.text?.toLowerCase()).toContain("<!doctype html>");
      expect(item?.text).not.toContain("window.openai");
      expect(item?._meta?.ui?.csp).toEqual({
        connectDomains: [],
        resourceDomains: [],
        baseUriDomains: [],
      });
    }

    const missingRes = await postMcp<unknown>(
      4,
      "resources/read",
      { uri: "ui://stockroom/does-not-exist.html" },
      tokenA
    );
    expect(missingRes.body.error).toBeDefined();
  });

  it("links list_orders, get_sales_summary, open_order_form and generate_sales_report to their ui:// resources with distinct routing descriptions", async () => {
    const toolsRes = await postMcp<{
      tools: Array<{
        name: string;
        description?: string;
        _meta?: Record<string, unknown>;
      }>;
    }>(10, "tools/list", {}, tokenA);
    expect(toolsRes.status).toBe(200);

    const byName = new Map((toolsRes.body.result?.tools ?? []).map((t) => [t.name, t]));
    expect(byName.get("list_orders")?._meta).toMatchObject({
      ui: { resourceUri: ORDERS_TABLE_RESOURCE_URI },
      "ui/resourceUri": ORDERS_TABLE_RESOURCE_URI,
    });
    expect(byName.get("get_sales_summary")?._meta).toMatchObject({
      ui: { resourceUri: SALES_CHART_RESOURCE_URI },
      "ui/resourceUri": SALES_CHART_RESOURCE_URI,
    });
    expect(byName.get("open_order_form")?._meta).toMatchObject({
      ui: { resourceUri: ORDER_FORM_RESOURCE_URI },
      "ui/resourceUri": ORDER_FORM_RESOURCE_URI,
    });
    expect(byName.get("generate_sales_report")?._meta).toMatchObject({
      ui: { resourceUri: TASK_STATUS_RESOURCE_URI },
      "ui/resourceUri": TASK_STATUS_RESOURCE_URI,
    });
    for (const name of ["get_sales_insights", "get_import_status", "view_draft", "list_recent_events", "search_sales_policy"]) {
      expect(byName.get(name)?._meta).toMatchObject({ ui: { resourceUri: DASHBOARD_RESOURCE_URI } });
    }
    expect(byName.get("get_report_status")?._meta).toMatchObject({ ui: { resourceUri: TASK_STATUS_RESOURCE_URI } });

    expect(byName.get("list_orders")?.description).toMatch(/orders table widget/i);
    expect(byName.get("get_sales_summary")?.description).toMatch(/sales chart widget/i);
    expect(byName.get("open_order_form")?.description).toMatch(/order-entry form widget/i);
    expect(byName.get("generate_sales_report")?.description).toMatch(/task handle/i);
  });

  it(
    "returns text + structuredContent fallbacks and isolates tenant data for list_orders and get_sales_summary",
    async () => {
      const ordersA = await callTool(20, "list_orders", { limit: 10 }, tokenA);
      expect(ordersA.body.result?.isError).not.toBe(true);
      expect(ordersA.body.result?.content[0]?.text).toContain("[Widget Alpha Co]");
      const ordersDataA = ordersA.body.result?.structuredContent as {
        companyId: string;
        orders: Array<{ orderId: string }>;
      };
      expect(ordersDataA.companyId).toBe(ORG_WIDGET_A);
      expect(ordersDataA.orders.some((o) => o.orderId === "ord_ent_only_1")).toBe(false);

      const summaryB = await callTool(
        21,
        "get_sales_summary",
        { groupBy: "product" },
        tokenB
      );
      expect(summaryB.body.result?.isError).not.toBe(true);
      expect(summaryB.body.result?.content[0]?.text).toContain("Enterprise Pallet Crate");
      const summaryDataB = summaryB.body.result?.structuredContent as {
        companyId: string;
        fullPeriodRevenue: number;
        rows: Array<{ label: string }>;
      };
      expect(summaryDataB.companyId).toBe(ORG_WIDGET_B);
      expect(summaryDataB.fullPeriodRevenue).toBe(720);
      expect(summaryDataB.rows[0]?.label).toContain("ENT-900");
    },
    120_000
  );

  it(
    "isolates open_order_form customers/products per tenant with oracle-free errors and raw untrusted text",
    async () => {
      const formA = await callTool(22, "open_order_form", {}, tokenA);
      expect(formA.body.result?.isError).not.toBe(true);
      expect(formA.body.result?.content[0]?.text).toContain("[Widget Alpha Co]");
      const formDataA = formA.body.result?.structuredContent as {
        companyId: string;
        customers: Array<{ customerId: string; name: string }>;
        products: Array<{ productId: string; sku: string }>;
        customersTruncated: boolean;
        productsTruncated: boolean;
      };
      expect(formDataA.companyId).toBe(ORG_WIDGET_A);
      expect(formDataA.customersTruncated).toBe(false);
      expect(formDataA.productsTruncated).toBe(false);
      expect(formDataA.customers.some((c) => c.customerId === "cust_ent_only")).toBe(false);
      expect(formDataA.products.some((p) => p.productId === "prod_ent_only")).toBe(false);
      expect(formDataA.customers.find((c) => c.customerId === "cust_widget_xss")?.name).toBe(
        XSS_CUSTOMER_NAME
      );

      // Invalid pagination cursor should not echo raw user-supplied cursor strings.
      const badCursorRes = await callTool(
        221,
        "list_orders",
        { cursor: "forged_bad_cursor_123" },
        tokenA
      );
      expect(badCursorRes.body.result?.isError).toBe(true);
      expect(badCursorRes.body.result?.content[0]?.text).toContain("Invalid pagination cursor");
      expect(badCursorRes.body.result?.content[0]?.text).not.toContain("forged_bad_cursor_123");

      const crossTenantPreselect = await callTool(
        23,
        "open_order_form",
        { customerId: "cust_ent_only" },
        tokenA
      );
      const missingPreselect = await callTool(
        24,
        "open_order_form",
        { customerId: "cust_nonexistent" },
        tokenA
      );
      expect(crossTenantPreselect.body.result?.isError).toBe(true);
      expect(missingPreselect.body.result?.isError).toBe(true);
      expect(crossTenantPreselect.body.result?.content[0]?.text).toBe(
        'Customer "cust_ent_only" was not found for your company.'
      );
      expect(missingPreselect.body.result?.content[0]?.text).toBe(
        'Customer "cust_nonexistent" was not found for your company.'
      );
    },
    120_000
  );

  it(
    "re-verifies caller company and rejects cross-tenant IDs in create_order (OrderForm callback)",
    async () => {
      const createOk = await callTool(
        25,
        "create_order",
        {
          customerId: "cust_widget_xss",
          status: "confirmed",
          items: [{ productId: "prod_sku_101", quantity: 2 }],
        },
        tokenA
      );
      expect(createOk.body.result?.isError).not.toBe(true);
      const createdData = createOk.body.result?.structuredContent as {
        companyId: string;
        customerName: string;
        orderTotal: number;
      };
      expect(createdData.companyId).toBe(ORG_WIDGET_A);
      expect(createdData.customerName).toBe(XSS_CUSTOMER_NAME);
      expect(createdData.orderTotal).toBe(76);

      const createCrossTenant = await callTool(
        26,
        "create_order",
        {
          customerId: "cust_ent_only",
          status: "pending",
          items: [{ productId: "prod_sku_101", quantity: 1 }],
        },
        tokenA
      );
      expect(createCrossTenant.body.result?.isError).toBe(true);
      expect(createCrossTenant.body.result?.content[0]?.text).toBe(
        'Customer "cust_ent_only" was not found for your company.'
      );
    },
    120_000
  );
});
