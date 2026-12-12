/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  applyD1Migrations,
  env,
} from "cloudflare:test";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ClientSafeDatabaseError,
  forTenantOnClient,
  resolveDatabaseUrl,
  withPgClient,
} from "../src/db/client";
import { normalizeRowLimit } from "../src/db/format";
import { createOrderForTenant } from "../src/db/orders";
import { seedOrgFromDemo } from "../src/db/seed";
import {
  databaseToolError,
  executeForLiveTenantInPostgres,
} from "../src/tools/errors";
import {
  type CallToolResult,
  type ListedTool,
  clearAuthDb,
  createDeterministicOrgToken,
  postMcp,
} from "./helpers/mcp-oauth";

const ORG_SALES_A = "org_test_sales_a";
const ORG_SALES_B = "org_test_sales_b";
const ORG_UNSEEDED = "org_test_unseeded";

async function callSalesTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
  token: string
): Promise<CallToolResult> {
  const res = await postMcp<CallToolResult>(
    id,
    "tools/call",
    { name, arguments: args },
    token,
    name
  );
  expect(res.status).toBe(200);
  expect(res.body.error).toBeUndefined();
  expect(res.body.result).toBeDefined();
  return res.body.result!;
}

async function cleanupTestPgOrgs(dbUrl: string): Promise<void> {
  await withPgClient(dbUrl, async (client) => {
    for (const orgId of [ORG_SALES_A, ORG_SALES_B, ORG_UNSEEDED]) {
      await forTenantOnClient(client, orgId, async () => {
        await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.sales_reports WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
      });
    }
  });
}

describe("Step 06 Neon Postgres sales MCP tools", () => {
  let dbUrl = "";
  let tokenSalesA = "";
  let userIdSalesA = "";
  let tokenSalesB = "";
  let userIdSalesB = "";
  let tokenUnseeded = "";

  beforeAll(async () => {
    const migrations = (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS;
    await applyD1Migrations(env.DB, migrations);
    await clearAuthDb(env.DB);

    dbUrl = resolveDatabaseUrl({
      DATABASE_URL: (env as unknown as { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL,
    });
    await cleanupTestPgOrgs(dbUrl);

    // Seed ORG_SALES_A with Stockroom's full demo dataset and ORG_SALES_B with isolated data.
    await withPgClient(dbUrl, async (client) => {
      await seedOrgFromDemo(client, ORG_SALES_A);

      await forTenantOnClient(client, ORG_SALES_B, async () => {
        await client.query(
          `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
           VALUES ($1, 'cat_beta_cold', 'Cold Chain', 0.1000)`,
          [ORG_SALES_B]
        );
        await client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ($1, 'cust_beta_quebec', 'Beta Rawalpindi Mart', 'beta@rawalpindi.example', 'Rawalpindi')`,
          [ORG_SALES_B]
        );
        await client.query(
          `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price, is_active)
           VALUES
             ($1, 'prod_beta_01', 'cat_beta_cold', 'BETA-500', 'Isolated Gel Pack', 100.00, true),
             ($1, 'prod_beta_02', 'cat_beta_cold', 'BETA-600', 'Thermal Tape Roll', 25.50, true)`,
          [ORG_SALES_B]
        );
        await client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, 'ord_beta_001', 'cust_beta_quebec', '2026-11-10', 'delivered')`,
          [ORG_SALES_B]
        );
        await client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
           VALUES ($1, 'ord_beta_001', 1, 'prod_beta_01', 10, 100.00)`,
          [ORG_SALES_B]
        );
      });
    });

    const authA = await createDeterministicOrgToken(env.DB, {
      name: "Ayesha Sales",
      email: "ayesha-sales@stockroom.example",
      orgId: ORG_SALES_A,
      companyName: "Stockroom Sales Alpha",
      role: "admin",
    });
    tokenSalesA = authA.accessToken;
    userIdSalesA = authA.userId;

    const authB = await createDeterministicOrgToken(env.DB, {
      name: "Bilal Sales",
      email: "bilal-sales@stockroom.example",
      orgId: ORG_SALES_B,
      companyName: "Stockroom Sales Beta",
      role: "member",
    });
    tokenSalesB = authB.accessToken;
    userIdSalesB = authB.userId;

    const authUnseeded = await createDeterministicOrgToken(env.DB, {
      name: "Hina Unseeded",
      email: "hina-unseeded@stockroom.example",
      orgId: ORG_UNSEEDED,
      companyName: "Empty Distributor Co",
      role: "admin",
    });
    tokenUnseeded = authUnseeded.accessToken;
  });

  afterAll(async () => {
    if (dbUrl) {
      await cleanupTestPgOrgs(dbUrl);
    }
    await clearAuthDb(env.DB);
  });

  it("lists all 8 Step 06 tools with proper annotations, strict inputs, and Zod 4 schemas", async () => {
    const res = await postMcp<{ tools: ListedTool[] }>(
      1,
      "tools/list",
      {},
      tokenSalesA
    );
    expect(res.status).toBe(200);
    const tools = res.body.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_report_status",
      "get_sales_insights",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
      "who_am_i",
    ]);

    const writeTools = new Set([
      "add_policy_document",
      "add_to_draft",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "create_order",
      "generate_sales_report",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "invite_member",
      "remove_member",
    ]);
    const destructiveTools = new Set([
      "remove_member",
      "add_policy_document",
      "clear_draft",
      "submit_draft",
    ]);
    const nonIdempotentTools = new Set([
      "add_to_draft",
      "approve_report",
      "bulk_import_orders",
      "create_order",
      "generate_sales_report",
      "invite_member",
      "remove_member",
      "start_sales_report",
    ]);
    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(20);
      expect(tool.outputSchema).toBeDefined();
      expect(tool.inputSchema?.additionalProperties).toBe(false);
      expect(tool.annotations).toMatchObject({
        readOnlyHint: !writeTools.has(tool.name),
        destructiveHint: destructiveTools.has(tool.name),
        idempotentHint: !nonIdempotentTools.has(tool.name),
        openWorldHint: false,
      });
      const schemaJson = JSON.stringify(tool.outputSchema);
      expect(schemaJson).not.toContain('"string","null"');
      expect(schemaJson).not.toContain("anyOf");
      if (
        tool.name === "describe_schema" ||
        tool.name === "answer_business_question" ||
        tool.name === "compare_designs" ||
        tool.name === "list_orders" ||
        tool.name === "get_sales_summary" ||
        tool.name === "create_order"
      ) {
        expect(schemaJson).not.toContain("-9007199254740991");
      }
    }
    expect(() => normalizeRowLimit(0)).toThrow(RangeError);
    expect(() => normalizeRowLimit(26)).toThrow(RangeError);
  });

  it("inspects live PostgreSQL metadata via describe_schema (all tables, single-table filter, includeStaging, and guard)", async () => {
    // 1. Default excludes staging.flat_sales and returns the 5 normalized 3NF tables.
    const allNormalized = await callSalesTool(10, "describe_schema", {}, tokenSalesA);
    expect(allNormalized.isError).not.toBe(true);
    const allStruct = allNormalized.structuredContent as {
      companyId: string;
      includeStaging: boolean;
      tableCount: number;
      tables: Array<{
        table: string;
        schema: string;
        normalFormRole: string;
        designNotes: string;
        columns: Array<{ name: string; dataType: string; nullable: boolean }>;
        constraints: Array<{ type: string; definition: string }>;
      }>;
    };
    expect(allStruct.companyId).toBe(ORG_SALES_A);
    expect(allStruct.includeStaging).toBe(false);
    expect(allStruct.tableCount).toBe(5);
    expect(allStruct.tables.map((t) => t.table)).toEqual([
      "categories",
      "customers",
      "products",
      "orders",
      "order_items",
    ]);

    const orderItemsMeta = allStruct.tables.find((t) => t.table === "order_items")!;
    expect(orderItemsMeta.designNotes).toContain("unit_price");
    expect(orderItemsMeta.columns.map((c) => c.name)).toEqual([
      "org_id",
      "order_id",
      "line_number",
      "product_id",
      "quantity",
      "unit_price",
    ]);
    expect(orderItemsMeta.columns.find((c) => c.name === "unit_price")).toMatchObject({
      dataType: "numeric(10,2)",
      nullable: false,
    });
    expect(
      orderItemsMeta.constraints.some(
        (c) => c.type === "primary_key" && c.definition.includes("(org_id, order_id, line_number)")
      )
    ).toBe(true);
    expect(
      orderItemsMeta.constraints.some(
        (c) => c.type === "foreign_key" && c.definition.includes("ON DELETE CASCADE")
      )
    ).toBe(true);

    // 2. Single-table filter returns only the requested table.
    const ordersOnly = await callSalesTool(
      11,
      "describe_schema",
      { tableName: "orders" },
      tokenSalesA
    );
    expect(ordersOnly.isError).not.toBe(true);
    const ordersStruct = ordersOnly.structuredContent as {
      tableCount: number;
      tables: Array<{ table: string; columns: Array<{ name: string }> }>;
    };
    expect(ordersStruct.tableCount).toBe(1);
    expect(ordersStruct.tables[0]?.table).toBe("orders");
    const colNames = ordersStruct.tables[0]!.columns.map((c) => c.name);
    expect(colNames).not.toContain("customer_city");

    // 3. Requesting staging.flat_sales without includeStaging: true returns a clear recovery error.
    const blockedStaging = await callSalesTool(
      12,
      "describe_schema",
      { tableName: "staging.flat_sales" },
      tokenSalesA
    );
    expect(blockedStaging.isError).toBe(true);
    expect(blockedStaging.content[0]?.text).toContain("includeStaging: true");

    // 4. includeStaging: true exposes all 6 tables including staging.flat_sales.
    const withStaging = await callSalesTool(
      13,
      "describe_schema",
      { includeStaging: true },
      tokenSalesA
    );
    expect(withStaging.isError).not.toBe(true);
    const stagingStruct = withStaging.structuredContent as {
      tableCount: number;
      tables: Array<{ table: string; schema: string }>;
    };
    expect(stagingStruct.tableCount).toBe(6);
    expect(stagingStruct.tables.find((t) => t.table === "staging.flat_sales")?.schema).toBe(
      "staging"
    );
  });

  it("answers all 10 predefined business questions with exact numeric totals, recent-month ordering, window totals, limit, and includeCancelled", async () => {
    type QRow = Record<string, unknown>;
    const ask = async (
      id: number,
      args: { question: string; limit?: number; includeCancelled?: boolean }
    ) => {
      const res = await callSalesTool(id, "answer_business_question", args, tokenSalesA);
      expect(res.isError).not.toBe(true);
      return {
        text: res.content[0]?.text ?? "",
        ...(res.structuredContent as {
          companyId: string;
          seeded: boolean;
          rowCount: number;
          rows: QRow[];
          summary: string;
        }),
      };
    };

    // 1. monthly_revenue: default limit=10 returns the latest 10 months (2026-02..2026-11) in ascending order
    // while reporting both the displayed subtotal ($9,649.50) and true full-period total ($11,679.50 across 12 months).
    const monthlyDefault = await ask(19, { question: "monthly_revenue" });
    expect(monthlyDefault.rowCount).toBe(10);
    expect(monthlyDefault.rows[0]).toMatchObject({ month: "2026-02", revenue: 824.5 });
    expect(monthlyDefault.rows[9]).toMatchObject({ month: "2026-11", revenue: 1146 });
    expect(monthlyDefault.summary).toContain("latest 10 of 12 months");
    expect(monthlyDefault.summary).toContain("2026-02..2026-11");
    expect(monthlyDefault.summary).toContain("displayed subtotal $9649.50");
    expect(monthlyDefault.summary).toContain("full-period total $11679.50");

    const monthly = await ask(20, { question: "monthly_revenue", limit: 12 });
    expect(monthly.rowCount).toBe(12);
    expect(monthly.rows[0]).toMatchObject({
      month: "2025-12",
      orderCount: 3,
      revenue: 1070,
    });
    expect(monthly.rows[11]).toMatchObject({
      month: "2026-11",
      revenue: 1146,
    });
    expect(monthly.summary).toContain("across all 12 month(s)");
    expect(monthly.summary).toContain("$11679.50");

    // 2. top_products_by_revenue with limit: 3
    const topProds = await ask(21, { question: "top_products_by_revenue", limit: 3 });
    expect(topProds.rowCount).toBe(3);
    expect(topProds.rows.map((r) => [r.sku, r.revenue])).toEqual([
      ["SKU-101", 2888],
      ["SKU-102", 2586],
      ["SKU-104", 1180],
    ]);

    // 3. top_customers_by_spend
    const topCusts = await ask(22, { question: "top_customers_by_spend", limit: 3 });
    expect(topCusts.rowCount).toBe(3);
    expect(topCusts.rows[0]).toMatchObject({
      customerId: "cust_karachi_foods",
      city: "Lahore",
      totalSpend: 3673,
    });

    // 4. revenue_by_category (excluding vs including cancelled)
    const catActive = await ask(23, { question: "revenue_by_category" });
    expect(catActive.rows.map((r) => [r.categoryName, r.revenue])).toEqual([
      ["Dry Staples", 6338],
      ["Beverages", 2341.5],
      ["Cooking Oils", 2064],
      ["Packaging Supplies", 936],
    ]);
    const catWithCancelled = await ask(24, {
      question: "revenue_by_category",
      includeCancelled: true,
    });
    expect(catWithCancelled.rows.map((r) => [r.categoryName, r.revenue])).toEqual([
      ["Dry Staples", 6530],
      ["Beverages", 2341.5],
      ["Cooking Oils", 2064],
      ["Packaging Supplies", 936],
      ["Gourmet Spices", 360],
    ]);

    // 5. revenue_by_city (3NF assigns all Karachi Foods revenue to Lahore)
    const cityRev = await ask(25, { question: "revenue_by_city" });
    expect(cityRev.rows.map((r) => [r.city, r.revenue])).toEqual([
      ["Lahore", 5714],
      ["Islamabad", 2310.5],
      ["Multan", 1764],
      ["Peshawar", 1681],
      ["Faisalabad", 210],
    ]);

    // 6. order_status_breakdown (always includes all 5 statuses summing to 37 orders)
    const statuses = await ask(26, { question: "order_status_breakdown" });
    expect(statuses.rowCount).toBe(5);
    expect(statuses.rows[0]).toMatchObject({ status: "delivered", orderCount: 29 });
    expect(
      statuses.rows.reduce((sum, r) => sum + Number(r.orderCount), 0)
    ).toBe(37);

    // 7. average_order_value (excluding vs including cancelled)
    const aovActive = await ask(27, { question: "average_order_value" });
    expect(aovActive.rows[0]).toMatchObject({
      orderCount: 35,
      totalRevenue: 11679.5,
      averageOrderValue: 333.7,
    });
    const aovAll = await ask(28, {
      question: "average_order_value",
      includeCancelled: true,
    });
    expect(aovAll.rows[0]).toMatchObject({
      orderCount: 37,
      totalRevenue: 12231.5,
      averageOrderValue: 330.58,
    });

    // 8. repeat_vs_one_time_customers (excluding vs including cancelled)
    const repeatActive = await ask(29, { question: "repeat_vs_one_time_customers" });
    expect(repeatActive.rows).toEqual([
      expect.objectContaining({
        segment: "repeat",
        customerCount: 5,
        orderCount: 34,
        totalSpend: 11469.5,
      }),
      expect.objectContaining({
        segment: "one_time",
        customerCount: 1,
        orderCount: 1,
        totalSpend: 210,
      }),
    ]);

    const repeatWithCancelled = await ask(32, {
      question: "repeat_vs_one_time_customers",
      includeCancelled: true,
    });
    expect(repeatWithCancelled.rows).toEqual([
      expect.objectContaining({
        segment: "repeat",
        customerCount: 5,
        orderCount: 35,
        totalSpend: 11661.5,
      }),
      expect.objectContaining({
        segment: "one_time",
        customerCount: 2,
        orderCount: 2,
        totalSpend: 570,
      }),
    ]);

    // 9. price_drift_from_catalog (window functions compute full-matched net difference even when capped)
    const driftCapped = await ask(33, { question: "price_drift_from_catalog", limit: 2 });
    expect(driftCapped.rowCount).toBe(2);
    expect(driftCapped.summary).toContain("Showing 2 of 3 order line(s)");
    expect(driftCapped.summary).toContain("displayed subtotal $-54.00");
    expect(driftCapped.summary).toContain("full-matched net difference $-69.00");

    const drift = await ask(30, { question: "price_drift_from_catalog" });
    expect(drift.rowCount).toBe(3);
    expect(drift.rows.map((r) => r.orderId)).toEqual([
      "ord_2025_002",
      "ord_2026_009",
      "ord_2026_015",
    ]);
    for (const row of drift.rows) {
      expect(row).toMatchObject({
        sku: "SKU-102",
        historicalUnitPrice: 42,
        catalogPrice: 45,
        unitPriceDiff: -3,
      });
    }
    expect(drift.summary).toContain("Found 3 order line(s)");
    expect(drift.summary).toContain("net difference: $-69.00");

    // 10. products_without_orders (SKU-999 unpurchased catalog item + accurate active count)
    const unpurchased = await ask(31, { question: "products_without_orders" });
    expect(unpurchased.rowCount).toBe(1);
    expect(unpurchased.summary).toContain(
      "Showing 1 of 1 catalog product(s) with zero orders (1 active"
    );
    expect(unpurchased.rows[0]).toMatchObject({
      sku: "SKU-999",
      productName: "Cold-Chain Thermal Box",
      categoryName: "Packaging Supplies",
      catalogPrice: 95,
      isActive: true,
    });
  });

  it("compares staging.flat_sales vs normalized 3NF across all 4 compare_designs modes", async () => {
    const compare = async (id: number, comparison: string) => {
      const res = await callSalesTool(id, "compare_designs", { comparison }, tokenSalesA);
      expect(res.isError).not.toBe(true);
      return res.structuredContent as {
        companyId: string;
        seeded: boolean;
        flatRowCount: number;
        normalizedRowCount: number;
        flatRows: Array<Record<string, unknown>>;
        normalizedRows: Array<Record<string, unknown>>;
        anomalies: string[];
      };
    };

    // 1. revenue_by_city: flat splits Karachi ($1276) from Lahore ($4438); 3NF consolidates to Lahore ($5714).
    const cityCmp = await compare(40, "revenue_by_city");
    expect(cityCmp.flatRows.map((r) => [r.city, r.revenue])).toEqual([
      ["Lahore", 4438],
      ["Islamabad", 2310.5],
      ["Multan", 1764],
      ["Peshawar", 1681],
      ["Karachi", 1276],
      ["Faisalabad", 210],
    ]);
    expect(cityCmp.normalizedRows.map((r) => [r.city, r.revenue])).toEqual([
      ["Lahore", 5714],
      ["Islamabad", 2310.5],
      ["Multan", 1764],
      ["Peshawar", 1681],
      ["Faisalabad", 210],
    ]);
    expect(cityCmp.anomalies.some((a) => a.includes("Karachi Foods") && a.includes("Lahore"))).toBe(
      true
    );

    // 2. top_products_by_revenue: flat leaks multi-product strings, Pantry drift, and omits SKU-999.
    const prodCmp = await compare(41, "top_products_by_revenue");
    expect(
      prodCmp.flatRows.some((r) => String(r.productCodes).includes(","))
    ).toBe(true);
    expect(prodCmp.normalizedRows[0]).toMatchObject({ sku: "SKU-101", revenue: 2888 });
    expect(prodCmp.anomalies.some((a) => a.includes("1NF violation"))).toBe(true);
    expect(prodCmp.anomalies.some((a) => a.includes("Pantry") && a.includes("SKU-103"))).toBe(true);
    expect(
      prodCmp.anomalies.some(
        (a) => a.includes("SKU-999") && a.includes("missing from imported staging.flat_sales rows")
      )
    ).toBe(true);

    // 3. customer_city_conflicts: flat shows both Karachi (4 rows) and Lahore (6 rows across 5 orders); 3NF shows 1 canonical Lahore row (9 distinct orders).
    const conflictCmp = await compare(42, "customer_city_conflicts");
    expect(conflictCmp.flatRowCount).toBe(2);
    expect(conflictCmp.flatRows).toEqual([
      expect.objectContaining({ customerId: "cust_karachi_foods", city: "Karachi", rowCount: 4 }),
      expect.objectContaining({ customerId: "cust_karachi_foods", city: "Lahore", rowCount: 6 }),
    ]);
    expect(conflictCmp.normalizedRowCount).toBe(1);
    expect(conflictCmp.normalizedRows[0]).toMatchObject({
      customerId: "cust_karachi_foods",
      city: "Lahore",
      orderCount: 9,
    });

    // 4. multi_product_cells: 4 comma-packed flat rows expand into 8 atomic 3NF order_items rows.
    const multiCmp = await compare(43, "multi_product_cells");
    expect(multiCmp.flatRowCount).toBe(4);
    expect(multiCmp.normalizedRowCount).toBe(8);
    expect(multiCmp.flatRows.map((r) => r.orderId)).toEqual([
      "ord_2026_005",
      "ord_2026_014",
      "ord_2026_023",
      "ord_2026_031",
    ]);
    expect(multiCmp.normalizedRows.slice(0, 2)).toEqual([
      expect.objectContaining({ orderId: "ord_2026_005", lineNumber: 1, sku: "SKU-101", quantity: 5 }),
      expect.objectContaining({ orderId: "ord_2026_005", lineNumber: 2, sku: "SKU-104", quantity: 4 }),
    ]);
  });

  it("supports list_orders keyset pagination/filters and get_sales_summary before D1 revocation", async () => {
    // 1. list_orders keyset pagination walks all 37 seeded orders for ORG_SALES_A cleanly.
    const seenOrderIds: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 4; page += 1) {
      const res = await callSalesTool(
        70 + page,
        "list_orders",
        { limit: 15, ...(cursor ? { cursor } : {}) },
        tokenSalesA
      );
      expect(res.isError).not.toBe(true);
      const data = res.structuredContent as {
        returned: number;
        hasMore: boolean;
        nextCursor?: string;
        orders: Array<{ orderId: string; orderTotal: number; lineCount: number }>;
      };
      seenOrderIds.push(...data.orders.map((o) => o.orderId));
      if (!data.hasMore) {
        expect(data.nextCursor).toBeUndefined();
        break;
      }
      cursor = data.nextCursor;
      expect(cursor).toBeTruthy();
    }
    expect(seenOrderIds).toHaveLength(37);
    expect(new Set(seenOrderIds).size).toBe(37);

    // EXISTS productId filter retains full multi-line order totals (ord_2026_005 has SKU-101 + SKU-104 = $308.00).
    const prodFiltered = await callSalesTool(
      75,
      "list_orders",
      { productId: "prod_sku_101", startDate: "2026-01-01", endDate: "2026-01-31" },
      tokenSalesA
    );
    expect(prodFiltered.isError).not.toBe(true);
    const ord5 = (
      prodFiltered.structuredContent as {
        orders: Array<{ orderId: string; lineCount: number; totalQuantity: number; orderTotal: number }>;
      }
    ).orders.find((o) => o.orderId === "ord_2026_005");
    expect(ord5).toMatchObject({
      orderId: "ord_2026_005",
      lineCount: 2,
      totalQuantity: 9,
      orderTotal: 308,
    });

    // Invalid cursor returns recoverable error.
    const badCursor = await callSalesTool(
      76,
      "list_orders",
      { cursor: "not-valid-cursor!!!" },
      tokenSalesA
    );
    expect(badCursor.isError).toBe(true);
    expect(badCursor.content[0]?.text).toContain("Invalid pagination cursor");

    // customerId and status filters return exact matching orders.
    const byCustomer = await callSalesTool(
      176,
      "list_orders",
      { customerId: "cust_karachi_foods", limit: 25 },
      tokenSalesA
    );
    expect(byCustomer.isError).not.toBe(true);
    const byCustStruct = byCustomer.structuredContent as {
      returned: number;
      hasMore: boolean;
      orders: Array<{ customerId: string }>;
    };
    expect(byCustStruct.returned).toBe(9);
    expect(byCustStruct.hasMore).toBe(false);
    expect(byCustStruct.orders.every((o) => o.customerId === "cust_karachi_foods")).toBe(true);

    const byStatusCancelled = await callSalesTool(
      177,
      "list_orders",
      { status: "cancelled", limit: 25 },
      tokenSalesA
    );
    expect(byStatusCancelled.isError).not.toBe(true);
    expect(
      (
        byStatusCancelled.structuredContent as {
          returned: number;
          orders: Array<{ orderId: string; status: string }>;
        }
      ).orders.map((o) => [o.orderId, o.status])
    ).toEqual([
      ["ord_2026_034", "cancelled"],
      ["ord_2026_012", "cancelled"],
    ]);

    // Invalid calendar date ("2026-02-30") and inverted range (startDate > endDate) return recoverable errors.
    const badListDate = await callSalesTool(
      178,
      "list_orders",
      { startDate: "2026-02-30" },
      tokenSalesA
    );
    expect(badListDate.isError).toBe(true);
    expect(badListDate.content[0]?.text).toContain("2026-02-30");

    const invertedListRange = await callSalesTool(
      179,
      "list_orders",
      { startDate: "2026-11-01", endDate: "2026-10-01" },
      tokenSalesA
    );
    expect(invertedListRange.isError).toBe(true);
    expect(invertedListRange.content[0]?.text).toContain("startDate");

    // 2. get_sales_summary across month, product, and customer with truncation metadata & window totals.
    const sumMonth = await callSalesTool(
      77,
      "get_sales_summary",
      { groupBy: "month", startDate: "2026-10-01", endDate: "2026-11-30" },
      tokenSalesA
    );
    expect(sumMonth.isError).not.toBe(true);
    expect(sumMonth.structuredContent).toMatchObject({
      truncated: false,
      totalGroupCount: 2,
      fullPeriodRevenue: 2224,
      rows: [
        expect.objectContaining({ month: "2026-10", revenue: 1078 }),
        expect.objectContaining({ month: "2026-11", revenue: 1146 }),
      ],
    });

    const sumMonthTruncated = await callSalesTool(
      180,
      "get_sales_summary",
      { groupBy: "month" },
      tokenSalesA
    );
    expect(sumMonthTruncated.isError).not.toBe(true);
    expect(sumMonthTruncated.structuredContent).toMatchObject({
      rowCount: 10,
      totalGroupCount: 12,
      truncated: true,
      fullPeriodRevenue: 11679.5,
      fullPeriodUnitsSold: 369,
    });

    const sumProduct = await callSalesTool(
      78,
      "get_sales_summary",
      { groupBy: "product", limit: 2 },
      tokenSalesA
    );
    expect(sumProduct.isError).not.toBe(true);
    const sumProductData = sumProduct.structuredContent as {
      rowCount: number;
      totalGroupCount: number;
      truncated: boolean;
      fullPeriodRevenue: number;
      fullPeriodUnitsSold: number;
      summary: string;
      rows: Array<{ sku: string }>;
    };
    expect(sumProductData.rows.map((r) => r.sku)).toEqual(["SKU-101", "SKU-102"]);
    expect(sumProductData).toMatchObject({
      rowCount: 2,
      totalGroupCount: 10,
      truncated: true,
      fullPeriodRevenue: 11679.5,
      fullPeriodUnitsSold: 369,
    });
    expect(sumProductData.summary).toContain("Showing top 2 of 10 products by revenue");
    expect(sumProductData.summary).toContain("displayed subtotal $5474.00");
    expect(sumProductData.summary).toContain("full-period total $11679.50");
    expect(sumProduct.content[0]?.text).toContain("Showing top 2 of 10 products by revenue");

    const sumCustomer = await callSalesTool(
      79,
      "get_sales_summary",
      { groupBy: "customer", limit: 1 },
      tokenSalesA
    );
    expect(sumCustomer.isError).not.toBe(true);
    const sumCustomerData = sumCustomer.structuredContent as {
      rowCount: number;
      totalGroupCount: number;
      truncated: boolean;
      fullPeriodRevenue: number;
      fullPeriodUnitsSold: number;
      summary: string;
      rows: Array<{ customerId: string }>;
    };
    expect(sumCustomerData.rows[0]).toMatchObject({ customerId: "cust_karachi_foods" });
    expect(sumCustomerData).toMatchObject({
      rowCount: 1,
      totalGroupCount: 6,
      truncated: true,
      fullPeriodRevenue: 11679.5,
      fullPeriodUnitsSold: 369,
    });
    expect(sumCustomerData.summary).toContain("Showing top 1 of 6 customers by spend");
    expect(sumCustomerData.summary).toContain("full-period total $11679.50");

    const badSummaryDate = await callSalesTool(
      181,
      "get_sales_summary",
      { groupBy: "product", endDate: "2026-02-30" },
      tokenSalesA
    );
    expect(badSummaryDate.isError).toBe(true);
    expect(badSummaryDate.content[0]?.text).toContain("2026-02-30");

    const invertedSummaryRange = await callSalesTool(
      182,
      "get_sales_summary",
      { groupBy: "customer", startDate: "2026-12-01", endDate: "2026-01-01" },
      tokenSalesA
    );
    expect(invertedSummaryRange.isError).toBe(true);
    expect(invertedSummaryRange.content[0]?.text).toContain("startDate");
  });

  it("returns a cancelled sales report through get_report_status with a valid output schema", async () => {
    const runId = "rpt_cancelled_status_1";
    await withPgClient(dbUrl, (client) =>
      forTenantOnClient(client, ORG_SALES_A, () =>
        client.query(
          `INSERT INTO public.sales_reports
             (org_id, run_id, starter_user_id, report_year, window_start, window_end,
              status, current_step, cancel_reason)
           VALUES ($1, $2, $3, 2026, '2026-01-01', '2027-01-01',
              'cancelled', 'cancelled', 'Cancelled by the user through the MCP task.')
           ON CONFLICT (org_id, run_id) DO UPDATE SET
             status = 'cancelled',
             current_step = 'cancelled',
             cancel_reason = EXCLUDED.cancel_reason,
             updated_at = now()`,
          [ORG_SALES_A, runId, userIdSalesA]
        )
      )
    );

    const result = await callSalesTool(900, "get_report_status", { runId }, tokenSalesA);
    // Output-schema validation accepts "cancelled" (it used to fail the enum).
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      runId,
      status: "cancelled",
      currentStep: "cancelled",
      cancelReason: expect.stringContaining("Cancelled by the user"),
    });
    expect(result.content[0]?.text).toContain("cancelled");
  });

  it("enforces tenant isolation, empty unseeded company behavior, active forged orgId rejection, live D1 revocation 403, and 401 unauth", async () => {
    // 1. Unauthenticated /mcp returns 401.
    const unauthRes = await postMcp(50, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "monthly_revenue" },
    });
    expect(unauthRes.status).toBe(401);

    // 2. ORG_SALES_B sees only its own data (BETA-500), never ORG_SALES_A or org_demo_stockroom.
    const betaTop = await callSalesTool(
      51,
      "answer_business_question",
      { question: "top_products_by_revenue" },
      tokenSalesB
    );
    const betaStruct = betaTop.structuredContent as {
      companyId: string;
      rowCount: number;
      rows: Array<{ sku: string; revenue: number }>;
    };
    expect(betaStruct.companyId).toBe(ORG_SALES_B);
    expect(betaStruct.rowCount).toBe(1);
    expect(betaStruct.rows[0]).toMatchObject({ sku: "BETA-500", revenue: 1000 });

    // Compare designs for ORG_SALES_B (clean 3NF without staging import) reports no false staging anomalies.
    const betaCmp = await callSalesTool(
      58,
      "compare_designs",
      { comparison: "top_products_by_revenue" },
      tokenSalesB
    );
    expect(betaCmp.isError).not.toBe(true);
    expect(betaCmp.structuredContent).toMatchObject({
      companyId: ORG_SALES_B,
      seeded: true,
      flatRowCount: 0,
      normalizedRowCount: 1,
      anomalies: [],
    });

    // 3. Forged orgId / org_id arguments are actively rejected by strict Zod input schemas before tool execution.
    for (const [callId, toolName, forgedArgs] of [
      [
        52,
        "answer_business_question",
        {
          question: "top_products_by_revenue",
          orgId: ORG_SALES_A,
          org_id: "org_demo_stockroom",
        },
      ],
      [59, "describe_schema", { orgId: ORG_SALES_A }],
      [60, "compare_designs", { comparison: "revenue_by_city", org_id: ORG_SALES_A }],
      [61, "who_am_i", { orgId: ORG_SALES_A }],
      [62, "list_orders", { orgId: ORG_SALES_A }],
      [65, "list_recent_events", { orgId: ORG_SALES_A }],
      [63, "get_sales_summary", { groupBy: "month", org_id: ORG_SALES_A }],
      [
        64,
        "create_order",
        {
          customerId: "cust_beta_quebec",
          items: [{ productId: "prod_beta_01", quantity: 1 }],
          unitPrice: 0.01,
        },
      ],
    ] as const) {
      const forgedRes = await callSalesTool(
        callId,
        toolName,
        forgedArgs,
        tokenSalesB
      );
      expect(forgedRes.isError).toBe(true);
      expect(forgedRes.content[0]?.text).toContain("Unrecognized key");
    }

    // 4. Unseeded company receives 0 rows (isError: false) with who_am_i + db:seed hint — never org_demo_stockroom.
    const unseededQ = await callSalesTool(
      53,
      "answer_business_question",
      { question: "monthly_revenue" },
      tokenUnseeded
    );
    expect(unseededQ.isError).not.toBe(true);
    expect(unseededQ.structuredContent).toMatchObject({
      companyId: ORG_UNSEEDED,
      seeded: false,
      rowCount: 0,
      rows: [],
    });
    expect(unseededQ.content[0]?.text).toContain("who_am_i");
    expect(unseededQ.content[0]?.text).toContain(`npm run db:seed -- --org-id ${ORG_UNSEEDED}`);

    const unseededCmp = await callSalesTool(
      54,
      "compare_designs",
      { comparison: "revenue_by_city" },
      tokenUnseeded
    );
    expect(unseededCmp.isError).not.toBe(true);
    expect(unseededCmp.structuredContent).toMatchObject({
      companyId: ORG_UNSEEDED,
      seeded: false,
      flatRowCount: 0,
      normalizedRowCount: 0,
      flatRows: [],
      normalizedRows: [],
    });

    // 5. Demoted D1 member loses admin list_company_members (403) while retaining read-only sales access.
    await env.DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`
    )
      .bind(userIdSalesA, ORG_SALES_A)
      .run();

    const demotedAdminCall = await callSalesTool(
      55,
      "list_company_members",
      {},
      tokenSalesA
    );
    expect(demotedAdminCall.isError).toBe(true);
    expect(demotedAdminCall.content[0]?.text).toContain("403");

    const demotedSalesCall = await callSalesTool(
      56,
      "describe_schema",
      { tableName: "orders" },
      tokenSalesA
    );
    expect(demotedSalesCall.isError).not.toBe(true);

    // 6. Revoked D1 member gets 403 BEFORE touching Neon Postgres (at both guard and tool helper layers).
    await env.DB.prepare(
      `DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`
    )
      .bind(userIdSalesA, ORG_SALES_A)
      .run();

    // Even with missing HYPERDRIVE binding, tool-layer D1 guard rejects with 403 before touching Neon config.
    let pgAttempted = false;
    const directRevoked = await executeForLiveTenantInPostgres(
      env.DB,
      {},
      {
        orgId: ORG_SALES_A,
        userId: userIdSalesA,
        role: "admin",
        tier: "shared",
        dbBindingName: "HYPERDRIVE",
        requestId: "req_test_revoked",
        userName: "Ayesha Sales",
        companyName: "Stockroom Sales Alpha",
      },
      "testing revoked guard",
      async () => {
        pgAttempted = true;
        return null;
      }
    );
    expect(pgAttempted).toBe(false);
    expect(directRevoked.ok).toBe(false);
    if (!directRevoked.ok) {
      expect(directRevoked.result.isError).toBe(true);
      expect(directRevoked.result.content[0]?.text).toContain("403");
    }

    const revokedMcp = await postMcp<CallToolResult>(
      57,
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "monthly_revenue" },
      },
      tokenSalesA,
      "answer_business_question"
    );
    expect(revokedMcp.status).toBe(403);
    expect(revokedMcp.body.error?.message).toContain("Forbidden");

    // Active member with a credential-bearing invalid HYPERDRIVE URI receives redacted tool error.
    const badDbRes = await executeForLiveTenantInPostgres(
      env.DB,
      { HYPERDRIVE: { connectionString: "https://secretuser:superSecretPass99@evil.example/neondb" } },
      {
        orgId: ORG_SALES_B,
        userId: userIdSalesB,
        role: "member",
        tier: "shared",
        dbBindingName: "HYPERDRIVE",
        requestId: "req_test_baddb",
        userName: "Bilal Sales",
        companyName: "Stockroom Sales Beta",
      },
      "querying sales",
      async () => null
    );
    expect(badDbRes.ok).toBe(false);
    if (!badDbRes.ok) {
      expect(badDbRes.result.isError).toBe(true);
      expect(badDbRes.result.content[0]?.text).not.toContain("superSecretPass99");
      expect(badDbRes.result.content[0]?.text).not.toContain("evil.example");
    }
  });

  it("supports transactional create_order with server-side price copy and identical not-found errors", async () => {
    const created = await callSalesTool(
      80,
      "create_order",
      {
        customerId: "cust_beta_quebec",
        orderDate: "2026-12-03",
        status: "confirmed",
        items: [{ productId: "prod_beta_01", quantity: 3 }],
      },
      tokenSalesB
    );
    expect(created.isError).not.toBe(true);
    const createdData = created.structuredContent as {
      orderId: string;
      orderTotal: number;
      items: Array<{ unitPrice: number; quantity: number; lineTotal: number }>;
    };
    expect(createdData.orderTotal).toBe(300);
    expect(createdData.items[0]).toMatchObject({
      quantity: 3,
      unitPrice: 100,
      lineTotal: 300,
    });

    // Duplicate productId and unknown customer return recoverable errors (and identical cross-tenant vs missing errors).
    const dupRes = await callSalesTool(
      81,
      "create_order",
      {
        customerId: "cust_beta_quebec",
        items: [
          { productId: "prod_beta_01", quantity: 1 },
          { productId: "prod_beta_01", quantity: 2 },
        ],
      },
      tokenSalesB
    );
    expect(dupRes.isError).toBe(true);
    expect(dupRes.content[0]?.text).toContain("Duplicate productId");

    const missingCust = await callSalesTool(
      82,
      "create_order",
      {
        customerId: "cust_does_not_exist",
        items: [{ productId: "prod_beta_01", quantity: 1 }],
      },
      tokenSalesB
    );
    const crossTenantCust = await callSalesTool(
      83,
      "create_order",
      {
        customerId: "cust_karachi_foods",
        items: [{ productId: "prod_beta_01", quantity: 1 }],
      },
      tokenSalesB
    );
    expect(missingCust.isError).toBe(true);
    expect(crossTenantCust.isError).toBe(true);
    expect(missingCust.content[0]?.text).toContain("was not found for your company");
    expect(crossTenantCust.content[0]?.text).toContain("was not found for your company");

    // Multi-line order using default orderDate (today UTC) and default status ('pending').
    const multiDefault = await callSalesTool(
      84,
      "create_order",
      {
        customerId: "cust_beta_quebec",
        items: [
          { productId: "prod_beta_01", quantity: 2 },
          { productId: "prod_beta_02", quantity: 4 },
        ],
      },
      tokenSalesB
    );
    expect(multiDefault.isError).not.toBe(true);
    expect(multiDefault.structuredContent).toMatchObject({
      status: "pending",
      orderDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      lineCount: 2,
      totalQuantity: 6,
      orderTotal: 302,
      items: [
        expect.objectContaining({ lineNumber: 1, sku: "BETA-500", quantity: 2, unitPrice: 100, lineTotal: 200 }),
        expect.objectContaining({ lineNumber: 2, sku: "BETA-600", quantity: 4, unitPrice: 25.5, lineTotal: 102 }),
      ],
    });

    // Invalid calendar date on create_order returns a recoverable error.
    const badCreateDate = await callSalesTool(
      85,
      "create_order",
      {
        customerId: "cust_beta_quebec",
        orderDate: "2026-02-30",
        items: [{ productId: "prod_beta_01", quantity: 1 }],
      },
      tokenSalesB
    );
    expect(badCreateDate.isError).toBe(true);
    expect(badCreateDate.content[0]?.text).toContain("2026-02-30");

    // Concurrent product deactivation/count mismatch during INSERT throws ClientSafeDatabaseError
    // so forTenant rolls back the orders header row and surfaces an identical recoverable message.
    const raceClient = {
      query: async (sql: string) => {
        if (sql.includes("FROM public.customers")) {
          return { rows: [{ customer_id: "cust_beta_quebec", name: "Beta Rawalpindi Mart" }] };
        }
        if (sql.includes("FROM public.products")) {
          return {
            rows: [
              { product_id: "prod_beta_01", sku: "BETA-500", name: "Isolated Gel Pack", catalog_price: "100.00" },
              { product_id: "prod_beta_02", sku: "BETA-600", name: "Thermal Tape Roll", catalog_price: "25.50" },
            ],
          };
        }
        if (sql.includes("INSERT INTO public.orders")) {
          return { rows: [] };
        }
        if (sql.includes("INSERT INTO public.order_items")) {
          // Simulate prod_beta_02 becoming inactive concurrently right before line insert.
          return {
            rows: [{ line_number: 1, product_id: "prod_beta_01", quantity: 2, unit_price: "100.00" }],
          };
        }
        return { rows: [] };
      },
    } as unknown as Client;

    let raceErr: unknown;
    try {
      await createOrderForTenant(
        raceClient,
        {
          orgId: ORG_SALES_B,
          userId: userIdSalesB,
          role: "member",
          tier: "shared",
          dbBindingName: "HYPERDRIVE",
          requestId: "req_sales_race",
          userName: "Bilal Sales",
          companyName: "Stockroom Sales Beta",
        },
        {
          customerId: "cust_beta_quebec",
          orderDate: "2026-12-03",
          status: "pending",
          items: [
            { productId: "prod_beta_01", quantity: 2 },
            { productId: "prod_beta_02", quantity: 4 },
          ],
        }
      );
    } catch (err) {
      raceErr = err;
    }
    expect(raceErr).toBeInstanceOf(ClientSafeDatabaseError);
    expect((raceErr as Error).message).toBe(
      "One or more products were not found or are inactive for your company: prod_beta_02."
    );

    // Unexpected/transient DB error during create_order advises checking list_orders before retrying.
    const transientErr = databaseToolError(
      new Error("connection terminated unexpectedly during COMMIT"),
      "creating order",
      {
        transientRetryHint:
          "Check list_orders before retrying to confirm the order was not already recorded so duplicate orders are not created.",
      }
    );
    expect(transientErr.isError).toBe(true);
    expect(transientErr.content[0]?.text).toContain("list_orders");
    expect(transientErr.content[0]?.text).toContain("duplicate orders");
  });
});
