/// <reference types="@cloudflare/vitest-plugin/types" />
/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  forTenantOnClient,
  resolveDatabaseUrl,
  withPgClient,
} from "../src/db/client";
import {
  DESIGN_COMPARISON_IDS,
  runDesignComparison,
} from "../src/db/comparisons";
import { createOrderForTenant, listOrdersForTenant } from "../src/db/orders";
import { getCompanyPlaybookForTenant } from "../src/db/playbooks";
import {
  BUSINESS_QUESTION_IDS,
  queryNormalizedRevenueByCity,
  queryNormalizedTopProducts,
  runBusinessQuestion,
  runSalesSummary,
} from "../src/db/questions";
import { seedOrgFromDemo } from "../src/db/seed";

const ORG_AUDIT_A = "org_test_audit_a";
const ORG_AUDIT_B = "org_test_audit_b";

const TENANT_AUDIT_A = {
  orgId: ORG_AUDIT_A,
  userId: "user_audit_a",
  role: "admin" as const,
  tier: "shared" as const,
  dbBindingName: "HYPERDRIVE" as const,
  requestId: "req_audit_a",
  userName: "Audit Alpha",
  companyName: "Audit Alpha Co",
};

const BUSINESS_TABLES_REGEX =
  /\b(?:public\.)?(?:categories|company_playbooks|company_settings|customers|event_outbox|order_import_rows|order_imports|products|orders|order_items|sales_reports)\b|\bstaging\.(?:flat_sales|sales_1nf)\b/i;

const BUSINESS_JOIN_REGEX =
  /\b(?:(?:INNER|LEFT|RIGHT|FULL)\s+(?:OUTER\s+)?|CROSS\s+)?JOIN\s+((?:public|staging)\.[a-z_][a-z0-9_]*)(?:\s+(?:AS\s+)?([a-z_][a-z0-9_]*))?\s+ON\s+([\s\S]*?)(?=(?:\b(?:INNER|LEFT|RIGHT|FULL|CROSS)\s+(?:OUTER\s+)?JOIN\b|\bJOIN\b|\bWHERE\b|\bGROUP\s+BY\b|\bHAVING\b|\bORDER\s+BY\b|\bLIMIT\b|\bRETURNING\b|$))/gi;

const allSourceFiles = import.meta.glob("../src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

function maskSingleQuotes(sql: string): string {
  const out: string[] = [];
  let inSingleQuote = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (ch === "'" && sql[i - 1] !== "\\") {
      inSingleQuote = !inSingleQuote;
      out.push(" ");
      continue;
    }
    out.push(inSingleQuote ? " " : ch);
  }
  return out.join("");
}

/**
 * Extract the top-level SQL skeleton at paren depth 0 AND recursively collect
 * any inner `(SELECT ...)` CTE/subquery bodies so CTEs like `WITH monthly AS (...)`
 * are audited at their own scope while `EXISTS (...)` cannot satisfy an outer query.
 * Preserves non-SELECT parenthesized predicates such as `(p.org_id = oi.org_id)`.
 */
interface SelectScope {
  sql: string;
  isNestedSubquery: boolean;
}

function collectSelectScopes(sql: string, isNestedSubquery = false): SelectScope[] {
  const masked = maskSingleQuotes(sql);
  const scopes: SelectScope[] = [];
  const topLevelChars: string[] = [];
  let depth = 0;
  let blockStart = -1;

  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i]!;
    if (ch === "(") {
      if (depth === 0) {
        blockStart = i + 1;
      }
      depth += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && blockStart !== -1) {
        const inner = masked.slice(blockStart, i);
        if (/^\s*SELECT\b/i.test(inner)) {
          // A CTE inside WITH name AS (...) runs before the main SELECT/INSERT/UPDATE/DELETE,
          // whereas a subquery inside WHERE/EXISTS/IN is nested inside another statement.
          const prefixBeforeParen = topLevelChars.join("");
          const isCte =
            /\bWITH\b[\s\S]*\bAS\s*$/i.test(prefixBeforeParen) ||
            /,\s*[a-z_][a-z0-9_]*\s+AS\s*$/i.test(prefixBeforeParen);
          scopes.push(...collectSelectScopes(inner, !isCte));
          topLevelChars.push("()");
        } else if (/\bSELECT\b/i.test(inner)) {
          // Handle wrapper parens such as `SELECT (EXISTS (SELECT ...) OR ...)`.
          const nestedOnly = collectSelectScopes(inner, true).filter(
            (s) => s.isNestedSubquery || /^\s*SELECT\b/i.test(s.sql)
          );
          for (const nested of nestedOnly) {
            if (nested.sql !== inner) {
              scopes.push({ sql: nested.sql, isNestedSubquery: true });
            }
          }
          topLevelChars.push("()");
        } else {
          topLevelChars.push(`(${inner})`);
        }
        blockStart = -1;
      }
      continue;
    }
    if (depth === 0) {
      topLevelChars.push(ch);
    }
  }

  scopes.push({ sql: topLevelChars.join(""), isNestedSubquery });
  return scopes;
}

function extractWhereClause(scopeSql: string): string | null {
  const whereMatch =
    /\bWHERE\b([\s\S]*?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|\bRETURNING\b|$)/i.exec(
      scopeSql
    );
  return whereMatch?.[1] ?? null;
}

function extractSqlQueryCalls(source: string): string[] {
  const queries: string[] = [];
  const methodNames = [".query", ".prepare"] as const;

  for (const methodName of methodNames) {
    let idx = 0;
    while (idx < source.length) {
      const pos = source.indexOf(methodName, idx);
      if (pos === -1) break;
      let cursor = pos + methodName.length;
      while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1;

      // Skip balanced TypeScript generic type arguments such as <Record<string, unknown>>.
      if (source[cursor] === "<") {
        let depth = 1;
        cursor += 1;
        while (cursor < source.length && depth > 0) {
          const ch = source[cursor]!;
          if (ch === "<") depth += 1;
          else if (ch === ">" && source[cursor - 1] !== "=") depth -= 1;
          cursor += 1;
        }
        while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1;
      }

      if (source[cursor] === "(") {
        cursor += 1;
        while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1;
        const quote = source[cursor];
        if (quote === "`" || quote === '"' || quote === "'") {
          cursor += 1;
          const start = cursor;
          while (cursor < source.length) {
            const ch = source[cursor]!;
            if (ch === "\\") {
              cursor += 2;
              continue;
            }
            if (ch === quote) break;
            cursor += 1;
          }
          const sql = source.slice(start, cursor).trim();
          if (sql.length > 0) queries.push(sql);
        }
      }
      idx = pos + methodName.length;
    }
  }
  return queries;
}

function auditSelectStatementScopes(
  filePath: string,
  sql: string,
  violations: string[]
): void {
  const scopes = collectSelectScopes(sql);
  const scopesTouchingBusinessTables = scopes.filter((scope) =>
    BUSINESS_TABLES_REGEX.test(scope.sql)
  );
  if (scopesTouchingBusinessTables.length === 0) {
    violations.push(`${filePath}: expected at least one business-table SQL scope`);
    return;
  }

  for (const scope of scopesTouchingBusinessTables) {
    const whereClause = extractWhereClause(scope.sql);
    const predicateRegex = scope.isNestedSubquery
      ? /(?:^|[\s(])(?:[a-z_]+\.)?org_id\s*=\s*(?:\$\d+|[a-z_]+\.org_id)/i
      : /(?:^|[\s(])(?:[a-z_]+\.)?org_id\s*=\s*\$\d+/i;
    const hasOrgIdPredicate =
      whereClause !== null && predicateRegex.test(whereClause);

    if (!hasOrgIdPredicate) {
      violations.push(
        `${filePath}: business query scope lacks WHERE <alias.>org_id = $N predicate (${scope.sql.trim().slice(0, 90).replace(/\s+/g, " ")}...)`
      );
    }

    BUSINESS_JOIN_REGEX.lastIndex = 0;
    let joinMatch: RegExpExecArray | null;
    while ((joinMatch = BUSINESS_JOIN_REGEX.exec(scope.sql)) !== null) {
      const tableName = joinMatch[1]!;
      const alias = joinMatch[2];
      const onClause = joinMatch[3] ?? "";
      const shortTable = tableName.split(".")[1]!;
      const joinedRef = alias ?? shortTable;
      const forward = new RegExp(
        `\\b${joinedRef}\\.org_id\\s*=\\s*(?:[a-z_][a-z0-9_]*\\.org_id|\\$\\d+)\\b`,
        "i"
      );
      const reverse = new RegExp(
        `\\b(?:[a-z_][a-z0-9_]*\\.org_id|\\$\\d+)\\s*=\\s*${joinedRef}\\.org_id\\b`,
        "i"
      );
      if (!forward.test(onClause) && !reverse.test(onClause)) {
        violations.push(
          `${filePath}: JOIN ${tableName} (${joinedRef}) lacks ON ${joinedRef}.org_id = ... equality predicate`
        );
      }
    }
  }
}

function auditSqlSourceFiles(files: Record<string, string>): {
  auditedBusinessQueries: number;
  violations: string[];
} {
  let auditedBusinessQueries = 0;
  const violations: string[] = [];

  for (const [filePath, source] of Object.entries(files)) {
    const queries = extractSqlQueryCalls(source);
    const isSchemaCatalogFile = filePath.endsWith("/db/schema.ts");

    for (const sql of queries) {
      if (isSchemaCatalogFile) {
        if (!sql.includes("pg_catalog.") || BUSINESS_TABLES_REGEX.test(sql)) {
          violations.push(`${filePath}: schema inspection query touched unexpected tables`);
        }
        continue;
      }

      if (!BUSINESS_TABLES_REGEX.test(sql)) {
        continue;
      }

      if (!filePath.includes("/src/db/")) {
        violations.push(`${filePath}: business-table SQL must live inside src/db/`);
      }

      auditedBusinessQueries += 1;

      if (/^\s*INSERT\b/i.test(sql)) {
        const maskedInsert = maskSingleQuotes(sql);
        const hasOrgCol = /\(\s*org_id\b/i.test(maskedInsert);
        const hasOrgParam = /\b(?:VALUES|SELECT)\s+(?:[\s\S]*?\$\d+\b)/i.test(
          maskedInsert
        );
        if (!hasOrgCol || !hasOrgParam) {
          violations.push(
            `${filePath}: INSERT lacks explicit org_id column/$N binding`
          );
        }
        const selectSourceMatch =
          /\bINSERT\s+INTO\b[\s\S]*?\)\s*(SELECT\b[\s\S]*)$/i.exec(maskedInsert);
        if (selectSourceMatch?.[1] && BUSINESS_TABLES_REGEX.test(selectSourceMatch[1])) {
          auditSelectStatementScopes(filePath, selectSourceMatch[1], violations);
        }
        continue;
      }

      auditSelectStatementScopes(filePath, sql, violations);
    }
  }

  return { auditedBusinessQueries, violations };
}

async function cleanupAuditOrgs(dbUrl: string): Promise<void> {
  await withPgClient(dbUrl, async (client) => {
    for (const orgId of [ORG_AUDIT_A, ORG_AUDIT_B]) {
      await forTenantOnClient(client, orgId, async () => {
        await client.query("DELETE FROM public.company_playbooks WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
      });
    }
  });
}

describe("Step 06 Query-Level Audit (BYPASSRLS runtime + static SQL org_id check)", () => {
  const testEnv = env as unknown as { TEST_DATABASE_URL?: string };
  let ownerDbUrl = "";

  beforeAll(async () => {
    ownerDbUrl = resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL });
    await cleanupAuditOrgs(ownerDbUrl);

    await withPgClient(ownerDbUrl, async (client) => {
      await seedOrgFromDemo(client, ORG_AUDIT_A);

      await forTenantOnClient(client, ORG_AUDIT_B, async () => {
        // Seed colliding IDs/SKUs matching ORG_AUDIT_A (cat_dry_staples, cust_karachi_foods,
        // prod_sku_101, prod_sku_102, ord_2025_001, ord_2025_002, ord_2026_005) with distinct
        // Beta values so any missing JOIN/CTE org_id predicate leaks immediately under BYPASSRLS.
        await client.query(
          `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
           VALUES
             ($1, 'cat_dry_staples', 'Beta Colliding Dry Cat', 0.0900),
             ($1, 'cat_audit_b', 'Audit Beta Cat', 0.0500)`,
          [ORG_AUDIT_B]
        );
        await client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES
             ($1, 'cust_karachi_foods', 'Beta Colliding Foods', 'beta-karachi@audit.example', 'Gwadar'),
             ($1, 'cust_audit_b', 'Audit Beta Store', 'audit@beta.example', 'Sibi')`,
          [ORG_AUDIT_B]
        );
        await client.query(
          `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price, is_active)
           VALUES
             ($1, 'prod_sku_101', 'cat_dry_staples', 'SKU-101', 'Beta Colliding Item 101', 999.00, true),
             ($1, 'prod_sku_102', 'cat_dry_staples', 'SKU-102', 'Beta Colliding Item 102', 120.00, true),
             ($1, 'prod_audit_b', 'cat_audit_b', 'AUDIT-B-01', 'Audit Beta Widget', 500.00, true),
             ($1, 'prod_audit_b_idle', 'cat_audit_b', 'AUDIT-B-IDLE', 'Audit Beta Idle', 99.00, true)`,
          [ORG_AUDIT_B]
        );
        await client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES
             ($1, 'ord_2025_001', 'cust_karachi_foods', '2025-12-05', 'delivered'),
             ($1, 'ord_2025_002', 'cust_karachi_foods', '2025-12-12', 'delivered'),
             ($1, 'ord_2026_005', 'cust_karachi_foods', '2026-01-18', 'delivered'),
             ($1, 'ord_audit_b_001', 'cust_audit_b', '2026-11-28', 'delivered')`,
          [ORG_AUDIT_B]
        );
        await client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
           VALUES
             ($1, 'ord_2025_001', 1, 'prod_sku_101', 2, 999.00),
             ($1, 'ord_2025_002', 1, 'prod_sku_102', 3, 75.00),
             ($1, 'ord_2026_005', 1, 'prod_sku_101', 1, 999.00),
             ($1, 'ord_2026_005', 2, 'prod_sku_102', 2, 120.00),
             ($1, 'ord_audit_b_001', 1, 'prod_audit_b', 4, 500.00)`,
          [ORG_AUDIT_B]
        );
        await client.query(
          `INSERT INTO staging.flat_sales (
             org_id, order_id, order_date, order_status, customer_id, customer_name,
             customer_email, customer_city, product_codes, product_names, category_name,
             category_tax_rate, catalog_prices, unit_prices, quantities, line_total
           ) VALUES
             ($1, 'ord_2025_001', '2025-12-05', 'delivered', 'cust_karachi_foods', 'Beta Colliding Foods',
              'beta-karachi@audit.example', 'Gwadar', 'SKU-101', 'Beta Colliding Item 101', 'Beta Colliding Dry Cat',
              '0.0900', '999.00', '999.00', '2', 1998.00),
             ($1, 'ord_2025_002', '2025-12-12', 'delivered', 'cust_karachi_foods', 'Beta Colliding Foods',
              'beta-karachi@audit.example', 'Turbat', 'SKU-102', 'Beta Colliding Item 102', 'Beta Colliding Dry Cat',
              '0.0900', '120.00', '75.00', '3', 225.00),
             ($1, 'ord_2026_005', '2026-01-18', 'delivered', 'cust_karachi_foods', 'Beta Colliding Foods',
              'beta-karachi@audit.example', 'Gwadar', 'SKU-101, SKU-102', 'Beta Colliding Item 101, Beta Colliding Item 102', 'Beta Colliding Dry Cat, Beta Colliding Dry Cat',
              '0.0900, 0.0900', '999.00, 120.00', '999.00, 120.00', '1, 2', 1239.00),
             ($1, 'ord_audit_b_001', '2026-11-28', 'delivered', 'cust_audit_b', 'Audit Beta Store',
              'audit@beta.example', 'Sibi', 'AUDIT-B-01', 'Audit Beta Widget', 'Audit Beta Cat',
              '0.0500', '500.00', '500.00', '4', 2000.00)`,
          [ORG_AUDIT_B]
        );
      });
    });
  });

  afterAll(async () => {
    if (ownerDbUrl) {
      await cleanupAuditOrgs(ownerDbUrl);
    }
  });

  it("runtime BYPASSRLS check: all src/db query helpers isolate Company A without relying on RLS", async () => {
    await withPgClient(ownerDbUrl, async (client) => {
      // Confirm this test client genuinely holds BYPASSRLS and app.tenant_id is unset.
      const bypassCheck = await client.query<{
        rolbypassrls: boolean;
        tenant: string | null;
      }>(
        "SELECT rolbypassrls, NULLIF(current_setting('app.tenant_id', true), '') AS tenant FROM pg_catalog.pg_roles WHERE rolname = current_user"
      );
      expect(bypassCheck.rows[0]?.rolbypassrls).toBe(true);
      expect(bypassCheck.rows[0]?.tenant).toBeNull();

      // 1. listOrdersForTenant (unfiltered + customerId + productId EXISTS filter)
      const ordersRes = await listOrdersForTenant(client, TENANT_AUDIT_A, { limit: 25 });
      expect(ordersRes.ok).toBe(true);
      if (ordersRes.ok) {
        expect(ordersRes.data.orders.some((o) => o.orderId === "ord_audit_b_001")).toBe(false);
        expect(ordersRes.data.orders.some((o) => o.customerId === "cust_audit_b")).toBe(false);
      }

      const ordersPage2 = await listOrdersForTenant(client, TENANT_AUDIT_A, {
        limit: 25,
        cursor: ordersRes.ok ? ordersRes.data.nextCursor : undefined,
      });
      expect(ordersPage2.ok).toBe(true);
      if (ordersRes.ok && ordersPage2.ok) {
        expect(ordersRes.data.returned + ordersPage2.data.returned).toBe(37);
        const multiColliding = ordersPage2.data.orders.find((o) => o.orderId === "ord_2026_005");
        expect(multiColliding).toMatchObject({
          orderId: "ord_2026_005",
          customerName: "Lahore Mart",
          lineCount: 2,
          totalQuantity: 9,
          orderTotal: 308,
        });
        const ord1 = ordersPage2.data.orders.find((o) => o.orderId === "ord_2025_001");
        expect(ord1).toMatchObject({
          orderId: "ord_2025_001",
          customerName: "Karachi Foods",
          lineCount: 1,
          totalQuantity: 10,
          orderTotal: 380,
        });
      }

      const custFilterRes = await listOrdersForTenant(client, TENANT_AUDIT_A, {
        limit: 25,
        customerId: "cust_karachi_foods",
      });
      expect(custFilterRes.ok).toBe(true);
      if (custFilterRes.ok) {
        expect(custFilterRes.data.returned).toBe(9);
        expect(custFilterRes.data.orders.every((o) => o.customerName === "Karachi Foods")).toBe(true);
        expect(custFilterRes.data.orders.some((o) => o.orderId === "ord_2026_005")).toBe(false);
      }

      const crossProdFilter = await listOrdersForTenant(client, TENANT_AUDIT_A, {
        limit: 25,
        productId: "prod_audit_b",
      });
      expect(crossProdFilter.ok).toBe(true);
      if (crossProdFilter.ok) {
        expect(crossProdFilter.data.orders).toEqual([]);
      }

      // 2. queryNormalizedTopProducts & queryNormalizedRevenueByCity
      const topProdsRes = await queryNormalizedTopProducts(client, ORG_AUDIT_A, true, 25);
      expect(topProdsRes.totalGroupCount).toBe(11);
      expect(topProdsRes.fullPeriodRevenue).toBe(12231.5);
      expect(topProdsRes.items.some((p) => p.sku === "AUDIT-B-01")).toBe(false);
      expect(topProdsRes.items.find((p) => p.sku === "SKU-101")).toMatchObject({
        sku: "SKU-101",
        productName: "Basmati Rice 25kg",
        categoryName: "Dry Staples",
        catalogPrice: 38,
        orderCount: 7,
        unitsSold: 76,
        revenue: 2888,
      });

      const cityRev = await queryNormalizedRevenueByCity(client, ORG_AUDIT_A, true, 25);
      expect(cityRev.some((c) => c.city === "Gwadar" || c.city === "Turbat" || c.city === "Sibi")).toBe(false);
      expect(cityRev.find((c) => c.city === "Lahore")?.revenue).toBe(5906);

      // 3. runSalesSummary across all 3 groupings
      for (const groupBy of ["month", "product", "customer"] as const) {
        const sumRes = await runSalesSummary(client, TENANT_AUDIT_A, {
          groupBy,
          includeCancelled: true,
          limit: 25,
        });
        expect(sumRes.ok).toBe(true);
        if (sumRes.ok) {
          expect(sumRes.data.fullPeriodRevenue).toBe(12231.5);
          expect(sumRes.data.truncated).toBe(false);
          expect(sumRes.data.rows.some((r) => r.sku === "AUDIT-B-01")).toBe(false);
          expect(sumRes.data.rows.some((r) => r.customerId === "cust_audit_b")).toBe(false);
          expect(sumRes.data.rows.some((r) => r.customerName === "Beta Colliding Foods")).toBe(false);
          expect(sumRes.data.rows.some((r) => r.productName === "Beta Colliding Item 101")).toBe(false);
          if (groupBy === "month") {
            expect(sumRes.data.totalGroupCount).toBe(12);
            const totalRev = sumRes.data.rows.reduce((s, r) => s + (r.revenue ?? 0), 0);
            expect(totalRev).toBe(12231.5);
          }
        }
      }

      // 4. Exact assertions across ALL 10 answer_business_question handlers under BYPASSRLS
      for (const question of BUSINESS_QUESTION_IDS) {
        const qRes = await runBusinessQuestion(client, TENANT_AUDIT_A, {
          question,
          includeCancelled: true,
          limit: 25,
        });
        expect(qRes.rows.some((r) => r.sku === "AUDIT-B-01")).toBe(false);
        expect(qRes.rows.some((r) => r.sku === "AUDIT-B-IDLE")).toBe(false);
        expect(qRes.rows.some((r) => r.customerId === "cust_audit_b")).toBe(false);
        expect(qRes.rows.some((r) => r.customerName === "Beta Colliding Foods")).toBe(false);
        expect(qRes.rows.some((r) => r.productName === "Beta Colliding Item 101")).toBe(false);

        switch (question) {
          case "monthly_revenue": {
            expect(qRes.rowCount).toBe(12);
            expect(qRes.rows[0]).toMatchObject({ month: "2025-12", orderCount: 3, revenue: 1070 });
            expect(qRes.rows[11]).toMatchObject({ month: "2026-11", revenue: 1146 });
            break;
          }
          case "top_products_by_revenue": {
            expect(qRes.rowCount).toBe(11);
            expect(qRes.rows[0]).toMatchObject({
              sku: "SKU-101",
              productName: "Basmati Rice 25kg",
              categoryName: "Dry Staples",
              revenue: 2888,
            });
            break;
          }
          case "top_customers_by_spend": {
            expect(qRes.rowCount).toBe(7);
            expect(qRes.rows[0]).toMatchObject({
              customerId: "cust_karachi_foods",
              customerName: "Karachi Foods",
              city: "Lahore",
              orderCount: 9,
              totalSpend: 3673,
            });
            break;
          }
          case "revenue_by_category": {
            expect(qRes.rows.map((r) => [r.categoryName, r.revenue])).toEqual([
              ["Dry Staples", 6530],
              ["Beverages", 2341.5],
              ["Cooking Oils", 2064],
              ["Packaging Supplies", 936],
              ["Gourmet Spices", 360],
            ]);
            break;
          }
          case "revenue_by_city": {
            expect(qRes.rows.map((r) => [r.city, r.revenue])).toEqual([
              ["Lahore", 5906],
              ["Islamabad", 2310.5],
              ["Multan", 1764],
              ["Peshawar", 1681],
              ["Quetta", 360],
              ["Faisalabad", 210],
            ]);
            break;
          }
          case "order_status_breakdown": {
            expect(qRes.rowCount).toBe(5);
            expect(qRes.rows[0]).toMatchObject({ status: "delivered", orderCount: 29 });
            expect(qRes.rows.reduce((s, r) => s + (r.orderCount ?? 0), 0)).toBe(37);
            break;
          }
          case "average_order_value": {
            expect(qRes.rows[0]).toMatchObject({
              orderCount: 37,
              totalRevenue: 12231.5,
              averageOrderValue: 330.58,
            });
            break;
          }
          case "repeat_vs_one_time_customers": {
            expect(qRes.rows).toEqual([
              expect.objectContaining({ segment: "repeat", customerCount: 5, orderCount: 35, totalSpend: 11661.5 }),
              expect.objectContaining({ segment: "one_time", customerCount: 2, orderCount: 2, totalSpend: 570 }),
            ]);
            break;
          }
          case "price_drift_from_catalog": {
            expect(qRes.rowCount).toBe(3);
            expect(qRes.rows.map((r) => r.orderId)).toEqual(["ord_2025_002", "ord_2026_009", "ord_2026_015"]);
            for (const r of qRes.rows) {
              expect(r).toMatchObject({
                sku: "SKU-102",
                historicalUnitPrice: 42,
                catalogPrice: 45,
                unitPriceDiff: -3,
              });
            }
            break;
          }
          case "products_without_orders": {
            expect(qRes.rows.map((r) => r.sku)).toEqual(["SKU-999"]);
            break;
          }
        }
      }

      // 5. Exact assertions across ALL 4 compare_designs comparisons under BYPASSRLS
      for (const comparison of DESIGN_COMPARISON_IDS) {
        const cmpRes = await runDesignComparison(client, TENANT_AUDIT_A, {
          comparison,
          includeCancelled: true,
          limit: 25,
        });
        expect(cmpRes.flatRows.some((r) => r.orderId === "ord_audit_b_001")).toBe(false);
        expect(cmpRes.normalizedRows.some((r) => r.orderId === "ord_audit_b_001")).toBe(false);
        expect(cmpRes.flatRows.some((r) => r.customerName === "Beta Colliding Foods")).toBe(false);
        expect(cmpRes.normalizedRows.some((r) => r.customerName === "Beta Colliding Foods")).toBe(false);

        switch (comparison) {
          case "revenue_by_city": {
            expect(cmpRes.flatRows.map((r) => [r.city, r.revenue])).toEqual([
              ["Lahore", 4630],
              ["Islamabad", 2310.5],
              ["Multan", 1764],
              ["Peshawar", 1681],
              ["Karachi", 1276],
              ["Quetta", 360],
              ["Faisalabad", 210],
            ]);
            expect(cmpRes.normalizedRows.map((r) => [r.city, r.revenue])).toEqual([
              ["Lahore", 5906],
              ["Islamabad", 2310.5],
              ["Multan", 1764],
              ["Peshawar", 1681],
              ["Quetta", 360],
              ["Faisalabad", 210],
            ]);
            break;
          }
          case "top_products_by_revenue": {
            expect(cmpRes.normalizedRows[0]).toMatchObject({
              sku: "SKU-101",
              productName: "Basmati Rice 25kg",
              categoryName: "Dry Staples",
              revenue: 2888,
            });
            break;
          }
          case "customer_city_conflicts": {
            expect(cmpRes.flatRowCount).toBe(2);
            expect(cmpRes.flatRows).toEqual([
              expect.objectContaining({ customerId: "cust_karachi_foods", city: "Karachi", rowCount: 4 }),
              expect.objectContaining({ customerId: "cust_karachi_foods", city: "Lahore", rowCount: 6 }),
            ]);
            expect(cmpRes.normalizedRowCount).toBe(1);
            expect(cmpRes.normalizedRows[0]).toMatchObject({
              customerId: "cust_karachi_foods",
              customerName: "Karachi Foods",
              city: "Lahore",
              orderCount: 9,
            });
            break;
          }
          case "multi_product_cells": {
            expect(cmpRes.flatRowCount).toBe(4);
            expect(cmpRes.normalizedRowCount).toBe(8);
            const ord5Flat = cmpRes.flatRows.find((r) => r.orderId === "ord_2026_005");
            expect(ord5Flat).toMatchObject({ productCodes: "SKU-101, SKU-104" });
            const ord5Norm = cmpRes.normalizedRows.filter((r) => r.orderId === "ord_2026_005");
            expect(ord5Norm).toEqual([
              expect.objectContaining({ orderId: "ord_2026_005", lineNumber: 1, sku: "SKU-101", quantity: 5 }),
              expect.objectContaining({ orderId: "ord_2026_005", lineNumber: 2, sku: "SKU-104", quantity: 4 }),
            ]);
            break;
          }
        }
      }

      // 6. createOrderForTenant rejects cross-tenant customerId and productId even under BYPASSRLS
      const badCust = await createOrderForTenant(client, TENANT_AUDIT_A, {
        customerId: "cust_audit_b",
        status: "pending",
        items: [{ productId: "prod_sku_101", quantity: 1 }],
      });
      expect(badCust.ok).toBe(false);

      const badProd = await createOrderForTenant(client, TENANT_AUDIT_A, {
        customerId: "cust_karachi_foods",
        status: "pending",
        items: [{ productId: "prod_audit_b", quantity: 1 }],
      });
      expect(badProd.ok).toBe(false);

      // 7. getCompanyPlaybookForTenant isolates Company A from Company B even under BYPASSRLS
      await client.query(
        `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_by)
         VALUES ($1, 'Beta Only Target', 'Beta Only Terms', 'Beta Only Signoff', 'audit_b')
         ON CONFLICT (org_id) DO UPDATE SET sales_targets = EXCLUDED.sales_targets`,
        [ORG_AUDIT_B]
      );
      const playbookA = await getCompanyPlaybookForTenant(client, TENANT_AUDIT_A);
      expect(playbookA.configured).toBe(false);
      expect(playbookA.salesTargets).not.toContain("Beta Only Target");
    });
  });

  it("static SQL check: every business query across src/**/*.ts filters WHERE, JOIN ON, and INSERT ... SELECT by org_id", () => {
    const fileEntries = Object.entries(allSourceFiles);
    expect(fileEntries.length).toBeGreaterThanOrEqual(10);

    const { auditedBusinessQueries, violations } = auditSqlSourceFiles(allSourceFiles);
    expect(auditedBusinessQueries).toBeGreaterThanOrEqual(20);
    expect(violations).toEqual([]);
  });

  it("static SQL negative fixtures: catches missing WHERE org_id, missing JOIN org_id, and unscoped INSERT ... SELECT", () => {
    const missingWhere = auditSqlSourceFiles({
      "../src/db/bad-where.ts": `
        await client.query<Record<string, unknown>>(
          \`SELECT o.order_id FROM public.orders AS o WHERE ($1::text IS NOT NULL)\`,
          [orgId]
        );
      `,
    });
    expect(missingWhere.violations.some((v) => v.includes("lacks WHERE <alias.>org_id = $N"))).toBe(true);

    const missingJoinOrg = auditSqlSourceFiles({
      "../src/db/bad-join.ts": `
        await client.query(
          \`SELECT o.order_id
           FROM public.orders AS o
           JOIN public.customers AS cu ON cu.customer_id = o.customer_id
           WHERE o.org_id = $1\`,
          [orgId]
        );
      `,
    });
    expect(missingJoinOrg.violations.some((v) => v.includes("JOIN public.customers (cu) lacks ON cu.org_id"))).toBe(true);

    const badInsertSelect = auditSqlSourceFiles({
      "../src/db/bad-insert-select.ts": `
        await client.query(
          \`INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
           SELECT $1, $2, 1, p.product_id, 1, p.catalog_price
           FROM public.products AS p
           WHERE p.product_id = $3\`,
          [orgId, orderId, productId]
        );
      `,
    });
    expect(badInsertSelect.violations.some((v) => v.includes("lacks WHERE <alias.>org_id = $N"))).toBe(true);

    const businessSqlOutsideDb = auditSqlSourceFiles({
      "../src/tools/rogue.ts": `
        await client.query(\`SELECT order_id FROM public.orders WHERE org_id = $1\`, [orgId]);
      `,
    });
    expect(businessSqlOutsideDb.violations.some((v) => v.includes("must live inside src/db/"))).toBe(true);
  });
});
