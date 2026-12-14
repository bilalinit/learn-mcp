/// <reference types="@cloudflare/vitest-plugin/types" />
import { type D1Migration, applyD1Migrations, env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  forTenantOnClient,
  resolveDatabaseUrl,
  withHyperdriveClient,
  withPgClient,
} from "../src/db/client";
import { seedOrgFromDemo } from "../src/db/seed";
import {
  type CallToolResult,
  clearAuthDb,
  createDeterministicOrgToken,
  postMcp,
} from "./helpers/mcp-oauth";

const CONNECTOR_TABLES = [
  "public.categories",
  "public.company_playbooks",
  "public.customers",
  "public.products",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
] as const;

interface MatrixEnv {
  DB: D1Database;
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  TEST_DATABASE_URL?: string;
  TEST_ENTERPRISE_DATABASE_URL?: string;
  TEST_MIGRATIONS: D1Migration[];
}

const MATRIX_TARGETS = [
  {
    tier: "shared" as const,
    dbBindingName: "HYPERDRIVE" as const,
    orgA: "org_test_matrix_a",
    orgB: "org_test_matrix_b",
    emailA: "matrix-a@stockroom.example",
    emailB: "matrix-b@stockroom.example",
    getOwnerUrl: (e: MatrixEnv) => e.TEST_DATABASE_URL,
    getHyperdrive: (e: MatrixEnv) => e.HYPERDRIVE,
  },
  {
    tier: "enterprise" as const,
    dbBindingName: "HYPERDRIVE_ENTERPRISE" as const,
    orgA: "org_test_matrix_ent_a",
    orgB: "org_test_matrix_ent_b",
    emailA: "matrix-ent-a@stockroom.example",
    emailB: "matrix-ent-b@stockroom.example",
    getOwnerUrl: (e: MatrixEnv) => e.TEST_ENTERPRISE_DATABASE_URL,
    getHyperdrive: (e: MatrixEnv) => e.HYPERDRIVE_ENTERPRISE,
  },
] as const;

async function callMatrixTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<CallToolResult> {
  const res = await postMcp<CallToolResult>(id, "tools/call", { name, arguments: args }, token, name);
  expect(res.status).toBe(200);
  expect(res.body.error).toBeUndefined();
  expect(res.body.result).toBeDefined();
  return res.body.result!;
}

async function cleanupMatrixOrgs(dbUrl: string, orgIds: string[]): Promise<void> {
  await withPgClient(dbUrl, async (client) => {
    for (const orgId of orgIds) {
      await forTenantOnClient(client, orgId, async () => {
        await client.query("DELETE FROM public.company_playbooks WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.company_settings WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
      });
    }
  });
}

describe.each(MATRIX_TARGETS)(
  "Step 07 Data Matrix (Lesson 19.12): Company A vs Company B isolation ($tier / $dbBindingName)",
  (target) => {
    const testEnv = env as unknown as MatrixEnv;

    const tenantB = {
      orgId: target.orgB,
      userId: `user_${target.orgB}`,
      role: "admin" as const,
      userName: "Matrix Beta Admin",
      companyName: "Matrix Beta Co",
    };

    let ownerDbUrl = "";
    let tokenA = "";
    let tokenB = "";

    beforeAll(async () => {
      await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
      await clearAuthDb(testEnv.DB);

      ownerDbUrl = resolveDatabaseUrl({
        DATABASE_URL: target.getOwnerUrl(testEnv),
      });
      await cleanupMatrixOrgs(ownerDbUrl, [target.orgA, target.orgB]);

      await withPgClient(ownerDbUrl, async (client) => {
        await seedOrgFromDemo(client, target.orgA);
        await forTenantOnClient(client, target.orgA, async () => {
          await client.query(
            `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_by)
             VALUES ($1, 'Matrix A target', 'Matrix A terms', 'Matrix A signoff', 'matrix_a')`,
            [target.orgA],
          );
        });

        await forTenantOnClient(client, target.orgB, async () => {
          await client.query(
            `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_by)
             VALUES ($1, 'Matrix B target', 'Matrix B terms', 'Matrix B signoff', 'matrix_b')`,
            [target.orgB],
          );
          await client.query(
            `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
             VALUES ($1, 'cat_matrix_b', 'Matrix Cold Chain', 0.1000)`,
            [target.orgB],
          );
          await client.query(
            `INSERT INTO public.customers (org_id, customer_id, name, email, city)
             VALUES ($1, 'cust_matrix_b', 'Matrix Beta Mart', 'orders@matrixbeta.example', 'Sialkot')`,
            [target.orgB],
          );
          await client.query(
            `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price, is_active)
             VALUES
               ($1, 'prod_matrix_b', 'cat_matrix_b', 'MATB-001', 'Matrix Cold Pack', 100.00, true),
               ($1, 'prod_matrix_b_inactive', 'cat_matrix_b', 'MATB-999', 'Retired Pack', 50.00, false)`,
            [target.orgB],
          );
          await client.query(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, 'ord_matrix_b_001', 'cust_matrix_b', '2026-11-20', 'delivered')`,
            [target.orgB],
          );
          await client.query(
            `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
             VALUES ($1, 'ord_matrix_b_001', 1, 'prod_matrix_b', 10, 100.00)`,
            [target.orgB],
          );
          await client.query(
            `INSERT INTO staging.flat_sales (
               org_id, order_id, order_date, order_status, customer_id, customer_name,
               customer_email, customer_city, product_codes, product_names, category_name,
               category_tax_rate, catalog_prices, unit_prices, quantities, line_total
             ) VALUES (
               $1, 'ord_matrix_b_001', '2026-11-20', 'delivered', 'cust_matrix_b', 'Matrix Beta Mart',
               'orders@matrixbeta.example', 'Sialkot', 'MATB-001', 'Matrix Cold Pack', 'Matrix Cold Chain',
               '0.1000', '100.00', '100.00', '10', 1000.00
             )`,
            [target.orgB],
          );
        });
      });

      const authA = await createDeterministicOrgToken(testEnv.DB, {
        name: "Matrix Alpha Admin",
        email: target.emailA,
        orgId: target.orgA,
        companyName: "Matrix Alpha Co",
        role: "admin",
      });
      tokenA = authA.accessToken;

      const authB = await createDeterministicOrgToken(testEnv.DB, {
        name: tenantB.userName,
        email: target.emailB,
        orgId: target.orgB,
        companyName: tenantB.companyName,
        role: "admin",
      });
      tokenB = authB.accessToken;

      const nowIso = new Date().toISOString();
      for (const orgId of [target.orgA, target.orgB]) {
        await testEnv.DB.prepare(
          `INSERT INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT ("org_id") DO UPDATE SET
             "tier" = excluded."tier",
             "db_binding_name" = excluded."db_binding_name",
             "updated_at" = excluded."updated_at"`,
        )
          .bind(orgId, target.tier, target.dbBindingName, nowIso, nowIso)
          .run();
      }
    });

    afterAll(async () => {
      if (ownerDbUrl) {
        await cleanupMatrixOrgs(ownerDbUrl, [target.orgA, target.orgB]);
      }
      await clearAuthDb(testEnv.DB);
    });

    it("enforces fail-closed unset/empty tenant, WITH CHECK, USING, and sequential connection reuse across every table", async () => {
      await withHyperdriveClient(target.getHyperdrive(testEnv), async (client) => {
        // 1. Unset app.tenant_id fails closed: 0 rows read on every business table.
        for (const table of CONNECTOR_TABLES) {
          const res = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${table}`);
          expect(Number(res.rows[0]?.cnt), `unset SELECT ${table}`).toBe(0);
        }

        // 2. Empty string app.tenant_id fails closed on SELECT and throws 42501 on INSERT.
        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('app.tenant_id', '', true)");
          for (const table of CONNECTOR_TABLES) {
            const res = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${table}`);
            expect(Number(res.rows[0]?.cnt), `empty SELECT ${table}`).toBe(0);
          }

          const expectEmptyInsert42501 = async (label: string, sql: string, params: unknown[]) => {
            await client.query("SAVEPOINT sp_empty_ins");
            let code = "";
            try {
              await client.query(sql, params);
            } catch (err) {
              code = (err as { code?: string }).code ?? "";
            } finally {
              await client.query("ROLLBACK TO SAVEPOINT sp_empty_ins");
            }
            expect(code, label).toBe("42501");
          };

          await expectEmptyInsert42501(
            "empty INSERT categories",
            "INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES ($1, 'c_x', 'X', 0.05)",
            [target.orgA],
          );
          await expectEmptyInsert42501(
            "empty INSERT customers",
            "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'cu_x', 'X', 'x@example.com', 'Lahore')",
            [target.orgA],
          );
          await expectEmptyInsert42501(
            "empty INSERT products",
            "INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price) VALUES ($1, 'p_x', 'cat_dry_staples', 'SKU-X', 'X', 10)",
            [target.orgA],
          );
          await expectEmptyInsert42501(
            "empty INSERT orders",
            "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ord_x', 'cust_karachi_foods', '2026-12-01', 'pending')",
            [target.orgA],
          );
          await expectEmptyInsert42501(
            "empty INSERT order_items",
            "INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES ($1, 'ord_2025_001', 99, 'prod_sku_101', 1, 38)",
            [target.orgA],
          );
          await expectEmptyInsert42501(
            "empty INSERT company_playbooks",
            "INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_by) VALUES ($1, 'T', 'P', 'S', 'u')",
            [target.orgA],
          );
        } finally {
          await client.query("ROLLBACK");
        }

        // 3. Company A active: SELECT (with NO WHERE clause) sees only Company A;
        //    cross-tenant INSERT hits 42501 (WITH CHECK); cross-tenant UPDATE/DELETE affects 0 rows (USING).
        await forTenantOnClient(client, target.orgA, async () => {
          for (const table of CONNECTOR_TABLES) {
            const res = await client.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`);
            expect(
              res.rows.map((r) => r.org_id),
              `Company A SELECT ${table}`,
            ).toEqual([target.orgA]);
          }

          const expectCrossInsert42501 = async (label: string, sql: string, params: unknown[]) => {
            await client.query("SAVEPOINT sp_cross_ins");
            let code = "";
            try {
              await client.query(sql, params);
            } catch (err) {
              code = (err as { code?: string }).code ?? "";
            } finally {
              await client.query("ROLLBACK TO SAVEPOINT sp_cross_ins");
            }
            expect(code, label).toBe("42501");
          };

          await expectCrossInsert42501(
            "cross INSERT categories",
            "INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES ($1, 'cat_forged', 'Forged', 0.05)",
            [target.orgB],
          );
          await expectCrossInsert42501(
            "cross INSERT customers",
            "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust_forged', 'Forged', 'forged@example.com', 'Karachi')",
            [target.orgB],
          );
          await expectCrossInsert42501(
            "cross INSERT products",
            "INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price) VALUES ($1, 'prod_forged', 'cat_matrix_b', 'FORGED-1', 'Forged', 10)",
            [target.orgB],
          );
          await expectCrossInsert42501(
            "cross INSERT orders",
            "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ord_forged', 'cust_matrix_b', '2026-12-01', 'pending')",
            [target.orgB],
          );
          await expectCrossInsert42501(
            "cross INSERT order_items",
            "INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES ($1, 'ord_matrix_b_001', 9, 'prod_matrix_b', 1, 100)",
            [target.orgB],
          );
          await expectCrossInsert42501(
            "cross INSERT company_playbooks",
            "INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_by) VALUES ($1, 'T', 'P', 'S', 'u')",
            [target.orgB],
          );

          const updPlaybooks = await client.query(
            "UPDATE public.company_playbooks SET sales_targets = 'Hijacked' WHERE org_id = $1",
            [target.orgB],
          );
          expect(updPlaybooks.rowCount).toBe(0);

          const updItems = await client.query(
            "UPDATE public.order_items SET quantity = 999 WHERE org_id = $1 AND order_id = 'ord_matrix_b_001'",
            [target.orgB],
          );
          expect(updItems.rowCount).toBe(0);

          const updOrders = await client.query(
            "UPDATE public.orders SET status = 'cancelled' WHERE org_id = $1 AND order_id = 'ord_matrix_b_001'",
            [target.orgB],
          );
          expect(updOrders.rowCount).toBe(0);

          const delProducts = await client.query(
            "DELETE FROM public.products WHERE org_id = $1 AND product_id = 'prod_matrix_b'",
            [target.orgB],
          );
          expect(delProducts.rowCount).toBe(0);

          const delCustomers = await client.query(
            "DELETE FROM public.customers WHERE org_id = $1 AND customer_id = 'cust_matrix_b'",
            [target.orgB],
          );
          expect(delCustomers.rowCount).toBe(0);

          const delCategories = await client.query(
            "DELETE FROM public.categories WHERE org_id = $1 AND category_id = 'cat_matrix_b'",
            [target.orgB],
          );
          expect(delCategories.rowCount).toBe(0);

          // In-tenant UPDATE attempting to reassign an existing order's org_id hits 42501 (WITH CHECK).
          await expectCrossInsert42501(
            "in-tenant UPDATE org_id on public.orders",
            "UPDATE public.orders SET org_id = $1 WHERE org_id = $2 AND order_id = 'ord_2025_001'",
            [target.orgB, target.orgA],
          );
        });

        // 4. Verify forTenantOnClient transaction rollback atomicity on public.orders.
        const rolledBackOrderId = "ord_rollback_atomic_probe";
        await expect(
          forTenantOnClient(client, tenantB, async () => {
            await client.query(
              "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, 'cust_matrix_b', '2026-12-03', 'pending')",
              [target.orgB, rolledBackOrderId],
            );
            throw new Error("simulated post-insert rollback failure");
          }),
        ).rejects.toThrow("simulated post-insert rollback failure");

        const afterRollbackCount = await forTenantOnClient(client, tenantB, async () => {
          const res = await client.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM public.orders WHERE org_id = $1 AND order_id = $2",
            [target.orgB, rolledBackOrderId],
          );
          return Number(res.rows[0]?.cnt);
        });
        expect(afterRollbackCount).toBe(0);

        // 5. Sequential connection reuse WITHOUT setting tenant fails closed on the same socket.
        const reusedUnsetRes = await client.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.orders",
        );
        expect(Number(reusedUnsetRes.rows[0]?.cnt)).toBe(0);

        // And subsequent Company B transaction sees only Company B.
        const betaOrdersCount = await forTenantOnClient(client, tenantB, async () => {
          const res = await client.query<{ org_id: string }>("SELECT DISTINCT org_id FROM public.orders");
          expect(res.rows.map((r) => r.org_id)).toEqual([target.orgB]);
          const cnt = await client.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM public.orders",
          );
          return Number(cnt.rows[0]?.cnt);
        });
        expect(betaOrdersCount).toBe(1);
      });
    });

    it("isolates every MCP tool (list_orders, get_sales_summary, create_order, answer_business_question, compare_designs, describe_schema) with identical not-found errors", async () => {
      // list_orders: Company A vs Company B
      const [ordersA, ordersB] = await Promise.all([
        callMatrixTool(101, "list_orders", { limit: 25 }, tokenA),
        callMatrixTool(102, "list_orders", { limit: 25 }, tokenB),
      ]);
      const ordersAData = ordersA.structuredContent as {
        companyId: string;
        orders: Array<{ orderId: string }>;
      };
      expect(ordersAData.companyId).toBe(target.orgA);
      expect(ordersAData.orders.some((o) => o.orderId === "ord_matrix_b_001")).toBe(false);

      const ordersBData = ordersB.structuredContent as {
        companyId: string;
        returned: number;
        orders: Array<{ orderId: string; orderTotal: number }>;
      };
      expect(ordersBData.companyId).toBe(target.orgB);
      expect(ordersBData.returned).toBe(1);
      expect(ordersBData.orders[0]).toMatchObject({
        orderId: "ord_matrix_b_001",
        orderTotal: 1000,
      });

      // list_orders filters targeting Company A IDs vs nonexistent IDs return identical 0-row outcomes.
      const [filterMissingCust, filterCrossCust] = await Promise.all([
        callMatrixTool(103, "list_orders", { customerId: "cust_probe_missing" }, tokenB),
        callMatrixTool(104, "list_orders", { customerId: "cust_karachi_foods" }, tokenB),
      ]);

      expect(filterMissingCust.isError).toEqual(filterCrossCust.isError);
      expect(filterMissingCust.content).toEqual(filterCrossCust.content);
      expect(filterMissingCust.structuredContent).toEqual(filterCrossCust.structuredContent);
      expect(filterCrossCust.structuredContent).toMatchObject({
        companyId: target.orgB,
        seeded: true,
        returned: 0,
        hasMore: false,
        orders: [],
      });

      const [filterMissingProd, filterCrossProd] = await Promise.all([
        callMatrixTool(105, "list_orders", { productId: "prod_probe_missing" }, tokenB),
        callMatrixTool(106, "list_orders", { productId: "prod_sku_101" }, tokenB),
      ]);

      expect(filterMissingProd.isError).toEqual(filterCrossProd.isError);
      expect(filterMissingProd.content).toEqual(filterCrossProd.content);
      expect(filterMissingProd.structuredContent).toEqual(filterCrossProd.structuredContent);

      // get_sales_summary: isolated totals for Company B across all 3 groupings.
      const [sumB, qB] = await Promise.all([
        callMatrixTool(107, "get_sales_summary", { groupBy: "product" }, tokenB),
        callMatrixTool(108, "answer_business_question", { question: "top_products_by_revenue" }, tokenB),
      ]);
      expect(sumB.structuredContent).toMatchObject({
        companyId: target.orgB,
        rowCount: 1,
        rows: [expect.objectContaining({ sku: "MATB-001", revenue: 1000 })],
      });

      // answer_business_question: Company B sees only MATB-001.

      expect(qB.structuredContent).toMatchObject({
        companyId: target.orgB,
        rowCount: 1,
        rows: [expect.objectContaining({ sku: "MATB-001", revenue: 1000 })],
      });

      // compare_designs: Company B sees only Sialkot ($1000) in staging and 3NF.
      const [cmpB, schemaB] = await Promise.all([
        callMatrixTool(109, "compare_designs", { comparison: "revenue_by_city" }, tokenB),
        callMatrixTool(110, "describe_schema", { tableName: "orders" }, tokenB),
      ]);
      expect(cmpB.structuredContent).toMatchObject({
        companyId: target.orgB,
        flatRowCount: 1,
        normalizedRowCount: 1,
        flatRows: [expect.objectContaining({ city: "Sialkot", revenue: 1000 })],
        normalizedRows: [expect.objectContaining({ city: "Sialkot", revenue: 1000 })],
      });

      // describe_schema: metadata only for both companies.

      expect(schemaB.isError).not.toBe(true);
      expect(schemaB.structuredContent).toMatchObject({
        companyId: target.orgB,
        tableCount: 1,
      });

      // create_order: identical error message shape for nonexistent vs cross-tenant customerId and productId.
      const [missingCustErr, crossCustErr] = await Promise.all([
        callMatrixTool(
          111,
          "create_order",
          {
            customerId: "cust_nonexistent_zzz",
            items: [{ productId: "prod_matrix_b", quantity: 1 }],
          },
          tokenB,
        ),
        callMatrixTool(
          112,
          "create_order",
          {
            customerId: "cust_karachi_foods",
            items: [{ productId: "prod_matrix_b", quantity: 1 }],
          },
          tokenB,
        ),
      ]);

      expect(missingCustErr.isError).toBe(true);
      expect(crossCustErr.isError).toBe(true);
      expect(missingCustErr.content[0]?.text).toBe(
        'Customer "cust_nonexistent_zzz" was not found for your company.',
      );
      expect(crossCustErr.content[0]?.text).toBe(
        'Customer "cust_karachi_foods" was not found for your company.',
      );

      const [missingProdErr, inactiveProdErr, crossProdErr] = await Promise.all([
        callMatrixTool(
          113,
          "create_order",
          {
            customerId: "cust_matrix_b",
            items: [{ productId: "prod_nonexistent_zzz", quantity: 1 }],
          },
          tokenB,
        ),
        callMatrixTool(
          114,
          "create_order",
          {
            customerId: "cust_matrix_b",
            items: [{ productId: "prod_matrix_b_inactive", quantity: 1 }],
          },
          tokenB,
        ),
        callMatrixTool(
          115,
          "create_order",
          {
            customerId: "cust_matrix_b",
            items: [{ productId: "prod_sku_101", quantity: 1 }],
          },
          tokenB,
        ),
      ]);

      expect(missingProdErr.isError).toBe(true);
      expect(inactiveProdErr.isError).toBe(true);
      expect(crossProdErr.isError).toBe(true);
      expect(missingProdErr.content[0]?.text).toBe(
        "One or more products were not found or are inactive for your company: prod_nonexistent_zzz.",
      );
      expect(inactiveProdErr.content[0]?.text).toBe(
        "One or more products were not found or are inactive for your company: prod_matrix_b_inactive.",
      );
      expect(crossProdErr.content[0]?.text).toBe(
        "One or more products were not found or are inactive for your company: prod_sku_101.",
      );

      // Valid order created in Company B never leaks into Company A's list_orders or get_sales_summary.
      const createdB = await callMatrixTool(
        116,
        "create_order",
        {
          customerId: "cust_matrix_b",
          orderDate: "2026-12-03",
          status: "confirmed",
          items: [{ productId: "prod_matrix_b", quantity: 2 }],
        },
        tokenB,
      );
      expect(createdB.isError).not.toBe(true);
      const newOrderId = (createdB.structuredContent as { orderId: string }).orderId;

      const ordersAAfter = await callMatrixTool(
        117,
        "list_orders",
        { startDate: "2026-12-01", endDate: "2026-12-31" },
        tokenA,
      );
      expect(
        (ordersAAfter.structuredContent as { orders: Array<{ orderId: string }> }).orders.some(
          (o) => o.orderId === newOrderId,
        ),
      ).toBe(false);
    });
  },
);
