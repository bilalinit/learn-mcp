/// <reference types="@cloudflare/vitest-plugin/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenantOnClient, withPgClient } from "../src/db/client";
import { mergeSalesPageSummaries } from "../src/workflows/report";
import { type SalesInsights, salesInsightsSchema } from "../src/widgets/dashboard-schema";
import { clearAuthDb, createDeterministicOrgToken, postMcp, type CallToolResult } from "./helpers/mcp-oauth";

const runtime = env as typeof env & {
  TEST_DATABASE_URL: string;
  TEST_ENTERPRISE_DATABASE_URL: string;
  TEST_MIGRATIONS: D1Migration[];
};
const suffix = crypto.randomUUID().slice(0, 8);
const alpha = "org_dash_alpha_" + suffix;
const beta = "org_dash_beta_" + suffix;
const enterprise = "org_dash_enterprise_" + suffix;

async function scoped<T>(orgId: string, work: (client: Client) => Promise<T>): Promise<T> {
  const database = orgId === enterprise ? runtime.TEST_ENTERPRISE_DATABASE_URL : runtime.TEST_DATABASE_URL;
  return withPgClient(database, (client) => forTenantOnClient(client, orgId, work));
}

type FixtureOrder = [id: string, date: string, recordedAt: string, price: number, status?: "cancelled"];
async function setUpOrders(orgId: string, label: string, orders: FixtureOrder[]) {
  await scoped(orgId, async (client) => {
    await client.query(`INSERT INTO public.categories (org_id, category_id, name, tax_rate)
      VALUES ($1, 'category', 'Fixture category', 0)`, [orgId]);
    await client.query(`INSERT INTO public.customers (org_id, customer_id, name, email, city)
      VALUES ($1, 'customer', $2, 'fixture@example.test', 'Fixture city')`, [orgId, label + " customer"]);
    await client.query(`INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
      VALUES ($1, 'product', 'category', 'SHARED-SKU', $2, 10)`, [orgId, label + " product"]);
    for (const [id, date, recordedAt, price, status = "delivered"] of orders) {
      await client.query(`INSERT INTO public.orders (org_id, order_id, customer_id, order_date, created_at, status)
        VALUES ($1, $2, 'customer', $3, $4, $5)`, [orgId, id, date, recordedAt, status]);
      await client.query(`INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
        VALUES ($1, $2, 1, 'product', 1, $3)`, [orgId, id, price]);
    }
  });
}

const reportSummary = mergeSalesPageSummaries([{
  orderCount: 1, lineItemCount: 1,
  months: { "2026-05": { orders: 1, revenueCents: 12345 } },
  products: {}, customers: {}, lastOrderDate: "2026-05-10", lastOrderId: "report-order",
}], 2026);

describe("dashboard MCP database regressions (dedicated Step 19 test databases)", () => {
  let alphaAuth: Awaited<ReturnType<typeof createDeterministicOrgToken>>;
  let betaAuth: typeof alphaAuth;
  let enterpriseAuth: typeof alphaAuth;
  let requestId = 1;

  async function call(name: string, args: Record<string, unknown>, token = alphaAuth.accessToken) {
    const response = await postMcp<CallToolResult>(requestId++, "tools/call", { name, arguments: args }, token, name);
    expect(response.status).toBe(200);
    expect(response.body.error).toBeUndefined();
    expect(response.body.result).toBeDefined();
    return response.body.result!;
  }

  async function insights(args: Record<string, unknown>, token = alphaAuth.accessToken): Promise<SalesInsights> {
    const result = await call("get_sales_insights", args, token);
    expect(result.isError).not.toBe(true);
    return salesInsightsSchema.parse(result.structuredContent);
  }

  beforeAll(async () => {
    await applyD1Migrations(runtime.DB, runtime.TEST_MIGRATIONS);
    await clearAuthDb(runtime.DB);
    const tokenFor = (orgId: string, name: string) => createDeterministicOrgToken(runtime.DB, {
      name, email: `${name.toLowerCase()}-${suffix}@example.test`, orgId, companyName: name, role: "admin",
    });
    alphaAuth = await tokenFor(alpha, "DashboardAlpha");
    betaAuth = await tokenFor(beta, "DashboardBeta");
    enterpriseAuth = await tokenFor(enterprise, "DashboardEnterprise");
    const stamp = new Date().toISOString();
    await runtime.DB.prepare(`INSERT INTO tenants (org_id, tier, db_binding_name, created_at, updated_at)
      VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE', ?, ?)`).bind(enterprise, stamp, stamp).run();

    const historical: FixtureOrder[] = [];
    for (const [month, price] of [["2025-10", 10], ["2025-11", 20], ["2025-12", 30]] as const) {
      for (const day of ["05", "10", "15"]) {
        const date = month + "-" + day;
        historical.push([date, date, date + "T10:00:00Z", price]);
      }
    }
    await setUpOrders(alpha, "Alpha", [
      ...historical,
      ["backdated", "2025-12-24", "2026-01-01T00:00:00Z", 9000],
      ["cancelled", "2025-12-25", "2025-12-25T10:00:00Z", 8000, "cancelled"],
      ["jan", "2026-01-10", "2026-01-10T10:00:00Z", 120],
      ["feb", "2026-02-10", "2026-02-10T10:00:00Z", 45],
    ]);
    await setUpOrders(beta, "Other company", [
      ["jan", "2026-01-10", "2026-01-10T10:00:00Z", 1000],
      ["feb", "2026-02-10", "2026-02-10T10:00:00Z", 2000],
    ]);
    await setUpOrders(enterprise, "Enterprise", [
      ["jan", "2026-01-10", "2026-01-10T10:00:00Z", 250],
      ["feb", "2026-02-10", "2026-02-10T10:00:00Z", 400],
    ]);
  });

  afterAll(async () => {
    for (const orgId of [alpha, beta, enterprise]) {
      await scoped(orgId, async (client) => {
        for (const table of ["sales_reports", "order_imports", "orders", "products", "customers", "categories"]) {
          await client.query(`DELETE FROM public.${table} WHERE org_id = $1`, [orgId]);
        }
      });
    }
    await clearAuthDb(runtime.DB);
  });

  it("forecasts a quarter from three observed months and rejects orders backdated at the UTC cutoff", async () => {
    const data = await insights({ kind: "forecast", month: "2026-01", months: 3 });
    expect(data.trainedThrough).toBe("2025-12");
    expect(data.periods.map((entry) => entry.revenue)).toEqual([30, 60, 90]);
    expect(data.projections).toEqual([
      { month: "2026-01", revenue: 60 }, { month: "2026-02", revenue: 60 }, { month: "2026-03", revenue: 60 },
    ]);
    const thin = await insights({ kind: "forecast", month: "2026-01" }, betaAuth.accessToken);
    expect(thin.projections).toEqual([]);
    expect(thin.summary).toContain("Insufficient history");
  });

  it("returns only the signed-in company's comparison totals and contributions on both routes", async () => {
    const args = { kind: "comparison", month: "2026-02" };
    const result = await insights(args);
    expect(result.periods.map((period) => period.revenue)).toEqual([120, 45]);
    expect(result.contributions).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: "product", label: "Alpha product (SHARED-SKU)", delta: -75 }),
      expect.objectContaining({ dimension: "customer", label: "Alpha customer", delta: -75 }),
    ]));
    expect(result.contributions).toHaveLength(2);
    expect((await insights(args, betaAuth.accessToken)).periods.map((period) => period.revenue)).toEqual([1000, 2000]);
    expect((await insights(args, enterpriseAuth.accessToken)).periods.map((period) => period.revenue)).toEqual([250, 400]);
  });

  it("looks up the latest owned import and the latest pending owned import by default", async () => {
    await scoped(alpha, async (client) => {
      await client.query(`INSERT INTO public.order_imports
        (org_id, import_id, user_id, status, total_rows, rows_done, rows_failed, created_at)
        VALUES
          ($1, 'older-pending', $2, 'queued', 2, 0, 0, '2026-01-01 10:00Z'),
          ($1, 'latest-pending', $2, 'processing', 5, 2, 0, '2026-01-02 10:00Z'),
          ($1, 'latest-owned', $2, 'completed_with_errors', 3, 2, 1, '2026-01-03 10:00Z'),
          ($1, 'other-user', $3, 'queued', 8, 0, 0, '2026-01-04 10:00Z')`,
        [alpha, alphaAuth.userId, betaAuth.userId]);
      await client.query(`INSERT INTO public.order_import_rows (org_id, import_id, row_number, outcome, error_reason)
        VALUES ($1, 'latest-owned', 3, 'failed', 'Synthetic fixture diagnostic')`, [alpha]);
    });
    await scoped(beta, async (client) => {
      await client.query(`INSERT INTO public.order_imports (org_id, import_id, user_id, status, total_rows, created_at)
        VALUES ($1, 'other-company', $2, 'queued', 9, '2026-01-05 10:00Z')`, [beta, alphaAuth.userId]);
    });
    expect((await call("get_import_status", {})).structuredContent).toMatchObject({
      importId: "latest-owned", rowsFailed: 1, failures: [{ rowNumber: 3, reason: "Synthetic fixture diagnostic" }],
    });
    expect((await call("get_import_status", { pendingOnly: true })).structuredContent).toMatchObject({
      importId: "latest-pending", status: "processing", rowsRemaining: 3,
    });
    for (const id of ["other-user", "other-company"]) {
      expect((await call("get_import_status", { importId: id })).isError).toBe(true);
    }
  });

  it("finds the latest exact monthly run and enforces live role and company boundaries", async () => {
    for (const orgId of [alpha, beta]) {
      await scoped(orgId, async (client) => {
        await client.query(`INSERT INTO public.sales_reports
          (org_id, run_id, starter_user_id, report_year, window_start, window_end, status,
            current_step, summary_json, created_at, published_at)
          VALUES
            ($1, 'may-older', $2, 2026, '2026-05-01', '2026-06-01', 'published', 'published',
              $3::jsonb, '2026-06-01 10:00Z', '2026-06-01 12:00Z'),
            ($1, 'may-latest', $2, 2026, '2026-05-01', '2026-06-01', 'waiting_for_approval', 'waiting_for_approval',
              $3::jsonb, '2026-06-02 10:00Z', NULL),
            ($1, 'year-later', $2, 2026, '2026-01-01', '2027-01-01', 'queued', 'queued',
              NULL, '2026-06-03 10:00Z', NULL)`,
          [orgId, orgId === alpha ? alphaAuth.userId : betaAuth.userId, JSON.stringify(reportSummary)]);
      });
    }
    const month = { month: "2026-05" };
    const admin = await call("get_report_status", month);
    expect(admin.structuredContent).toMatchObject({ runId: "may-latest", status: "waiting_for_approval", summary: { totals: { revenue: 123.45 } } });

    await runtime.DB.prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`)
      .bind(alpha, alphaAuth.userId).run();
    const demoted = await call("get_report_status", month);
    expect(demoted.structuredContent).toMatchObject({ runId: "may-latest", status: "waiting_for_approval" });
    expect(demoted.structuredContent).not.toHaveProperty("summary");

    await scoped(alpha, (client) => client.query(`UPDATE public.sales_reports
      SET status = 'published', current_step = 'published', published_at = '2026-06-04 10:00Z'
      WHERE org_id = $1 AND run_id = 'may-latest'`, [alpha]));
    expect((await call("get_report_status", month)).structuredContent).toMatchObject({
      runId: "may-latest", status: "published", summary: { totals: { revenue: 123.45 } },
    });
    expect((await call("get_report_status", month, betaAuth.accessToken)).structuredContent).toMatchObject({
      runId: "may-latest", status: "waiting_for_approval",
    });
    expect((await call("get_report_status", month, enterpriseAuth.accessToken)).isError).toBe(true);
  });
});
