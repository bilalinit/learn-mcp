/// <reference types="@cloudflare/vitest-plugin/types" />
import { EventEmitter } from "node:events";
import { env } from "cloudflare:test";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import {
  ClientSafeDatabaseError,
  DatabaseConfigurationError,
  forTenant,
  forTenantOnClient,
  redactConnectionStrings,
  resolveDatabaseUrl,
  resolveHyperdriveConnectionString,
  withHyperdriveClient,
  withPgClient,
} from "../src/db/client";
import { inspectSalesSchema } from "../src/db/schema";
import { DEMO_ORG_ID, seedOrgFromDemo } from "../src/db/seed";
import { databaseToolError } from "../src/tools/errors";

const DEMO_TENANT = {
  orgId: DEMO_ORG_ID,
  userId: "user_test_demo",
  role: "admin" as const,
  userName: "Demo Tester",
  companyName: "Stockroom Demo",
};

describe("Neon Postgres client, Hyperdrive & workerd TLS connectivity", () => {
  it("validates DATABASE_URL and HYPERDRIVE bindings safely without leaking credentials", () => {
    expect(() => resolveDatabaseUrl({})).toThrow(DatabaseConfigurationError);
    expect(() => resolveDatabaseUrl({ DATABASE_URL: "   " })).toThrow(
      DatabaseConfigurationError
    );
    expect(() => resolveHyperdriveConnectionString(undefined)).toThrow(
      DatabaseConfigurationError
    );
    expect(() =>
      resolveHyperdriveConnectionString({ connectionString: "https://user:sec@evil.example/db" })
    ).toThrow(DatabaseConfigurationError);
    expect(
      resolveHyperdriveConnectionString({
        connectionString: "postgresql://stockroom_connector:pass@127.0.0.1:5432/neondb",
      })
    ).toBe("postgresql://stockroom_connector:pass@127.0.0.1:5432/neondb");

    const badSecretUrl = "https://user:supersecret@evil.example/neondb";
    let caughtMessage = "";
    try {
      resolveDatabaseUrl({ DATABASE_URL: badSecretUrl });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }
    expect(caughtMessage).toContain("postgres://");
    expect(caughtMessage).not.toContain("supersecret");
    expect(caughtMessage).not.toContain("evil.example");

    expect(
      resolveDatabaseUrl({
        DATABASE_URL: "  postgresql://user:pass@host.neon.tech/neondb?sslmode=verify-full  ",
      })
    ).toBe("postgresql://user:pass@host.neon.tech/neondb?sslmode=verify-full");
    expect(
      resolveDatabaseUrl({
        DATABASE_URL: "postgresql://user:pass@host.neon.tech/neondb?sslmode=require",
      })
    ).toBe("postgresql://user:pass@host.neon.tech/neondb?sslmode=require");

    for (const insecureUrl of [
      "postgresql://user:secretPass@host.neon.tech/neondb",
      "postgresql://user:secretPass@host.neon.tech/neondb?sslmode=disable",
      "postgresql://user:secretPass@host.neon.tech/neondb?sslmode=allow",
      "postgresql://user:secretPass@host.neon.tech/neondb?sslmode=prefer",
    ]) {
      let tlsErr = "";
      try {
        resolveDatabaseUrl({ DATABASE_URL: insecureUrl });
      } catch (error) {
        tlsErr = error instanceof Error ? error.message : String(error);
        expect(error).toBeInstanceOf(DatabaseConfigurationError);
      }
      expect(tlsErr).toContain("sslmode=verify-full");
      expect(tlsErr).not.toContain("secretPass");
    }

    const redacted = redactConnectionStrings(
      "connect failed for postgresql://user:mySecretPass@ep-test.neon.tech/neondb?sslmode=verify-full"
    );
    expect(redacted).not.toContain("mySecretPass");
    expect(redacted).toContain("postgresql://[REDACTED]");

    const configToolErr = databaseToolError(
      new DatabaseConfigurationError("missing"),
      "querying sales"
    );
    expect(configToolErr.isError).toBe(true);
    expect(configToolErr.content[0]?.text).toContain("HYPERDRIVE");

    const clientSafeToolErr = databaseToolError(
      new ClientSafeDatabaseError(
        "Whitelisted table public.orders missing while hitting postgresql://user:leakPass@bad.example/neondb"
      ),
      "inspecting sales schema metadata"
    );
    expect(clientSafeToolErr.isError).toBe(true);
    expect(clientSafeToolErr.content[0]?.text).toContain("Whitelisted table public.orders missing");
    expect(clientSafeToolErr.content[0]?.text).toContain("postgresql://[REDACTED]");
    expect(clientSafeToolErr.content[0]?.text).not.toContain("leakPass");
    expect(clientSafeToolErr.content[0]?.text).not.toContain("bad.example");
  });

  it("throws ClientSafeDatabaseError when sales catalog tables are unmigrated", async () => {
    const emptyCatalogClient = {
      query: async () => ({ rows: [] }),
    } as unknown as Client;

    await expect(
      inspectSalesSchema(emptyCatalogClient, { includeStaging: false })
    ).rejects.toThrow(ClientSafeDatabaseError);
    await expect(
      inspectSalesSchema(emptyCatalogClient, { includeStaging: false })
    ).rejects.toThrow(/Run database migrations first/);
  });

  it("attaches error listener before connect() and guarantees client.end() cleanup on error", async () => {
    const events: string[] = [];
    let endCalls = 0;

    class FakePgClient extends EventEmitter {
      async connect(): Promise<void> {
        events.push(`connect:listeners=${this.listenerCount("error")}`);
        this.emit("error", new Error("simulated dropped socket postgresql://u:secret@host/db"));
      }
      async end(): Promise<void> {
        endCalls += 1;
        events.push("end");
        throw new Error("simulated close failure");
      }
    }

    await expect(
      withPgClient(
        "postgresql://user:pass@localhost/neondb",
        async () => {
          events.push("query");
          throw new Error("query exploded");
        },
        {
          createClient: () => new FakePgClient() as unknown as Client,
        }
      )
    ).rejects.toThrow("query exploded");

    expect(events).toEqual(["connect:listeners=1", "query", "end"]);
    expect(endCalls).toBe(1);
  });

  it("connects via Hyperdrive and direct TLS from workerd to the dedicated Neon test branch and cleans up cleanly", async () => {
    const testEnv = env as unknown as {
      HYPERDRIVE?: Hyperdrive;
      TEST_DATABASE_URL?: string;
    };
    const dbUrl = resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL });

    const hdRow = await forTenant(testEnv.HYPERDRIVE, DEMO_TENANT, async (client) => {
      const result = await client.query<{
        db: string;
        current_user: string;
        tenant_setting: string;
        two: number;
      }>(
        "SELECT current_database() AS db, current_user::text AS current_user, current_setting('app.tenant_id', true) AS tenant_setting, (1 + 1)::int AS two"
      );
      return result.rows[0];
    });
    expect(hdRow?.db).toBeTruthy();
    expect(hdRow?.current_user).toBe("stockroom_connector");
    expect(hdRow?.tenant_setting).toBe(DEMO_ORG_ID);
    expect(hdRow?.two).toBe(2);

    // Direct owner connection still uses TLS via pg-cloudflare startTls.
    const row = await withPgClient(dbUrl, async (client) => {
      const result = await client.query<{
        db: string;
        version: string;
        org_probe: string;
        two: number;
        backend_ssl: boolean | null;
      }>(
        "SELECT current_database() AS db, current_setting('server_version') AS version, $1::text AS org_probe, (1 + 1)::int AS two, (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS backend_ssl",
        ["org_test_probe"]
      );
      const stream = (
        client as unknown as {
          connection?: { stream?: { _upgraded?: boolean; encrypted?: boolean } };
        }
      ).connection?.stream;
      return {
        ...result.rows[0],
        clientTlsUpgraded: Boolean(stream?._upgraded || stream?.encrypted),
      };
    });

    expect(row?.db).toBeTruthy();
    expect(row?.version).toMatch(/^\d+(\.\d+)?\b/);
    expect(row?.org_probe).toBe("org_test_probe");
    expect(row?.two).toBe(2);
    expect(row?.clientTlsUpgraded).toBe(true);
    expect(typeof row?.backend_ssl).toBe("boolean");

    const migrationsCheck = await withHyperdriveClient(testEnv.HYPERDRIVE, async (client) => {
      const result = await client.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND tablename = 'orders'"
      );
      return Number(result.rows[0]?.cnt ?? 0) === 1;
    });
    expect(migrationsCheck).toBe(true);

    // Also confirm a thrown error after a real Neon query rejects cleanly with full socket cleanup.
    await expect(
      withHyperdriveClient(testEnv.HYPERDRIVE, async (client) => {
        await client.query("SELECT 1");
        throw new Error("intentional post-query abort");
      })
    ).rejects.toThrow("intentional post-query abort");
  });

  it("records 0001_staging_flat_sales.sql idempotently and exposes staging anomalies on the test branch", async () => {
    const testEnv = env as unknown as {
      HYPERDRIVE?: Hyperdrive;
      TEST_DATABASE_URL?: string;
    };
    const dbUrl = resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL });

    await withPgClient(dbUrl, async (client) => {
      const migRes = await client.query<{
        filename: string;
        checksum: string;
      }>(
        "SELECT filename, checksum FROM public.schema_migrations WHERE filename = '0001_staging_flat_sales.sql'"
      );
      expect(migRes.rows).toHaveLength(1);
      expect(migRes.rows[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);

      // Duplicate migration tracking entry is rejected by schema_migrations PK (rollback keeps state clean).
      await client.query("BEGIN");
      let pkErrCode = "";
      try {
        await client.query(
          "INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)",
          ["0001_staging_flat_sales.sql", migRes.rows[0]!.checksum]
        );
      } catch (err) {
        pkErrCode = (err as { code?: string }).code ?? "";
      } finally {
        await client.query("ROLLBACK");
      }
      expect(pkErrCode).toBe("23505");
    });

    await forTenant(testEnv.HYPERDRIVE, DEMO_TENANT, async (client) => {

      const countRes = await client.query<{
        total_rows: string;
        multi_product_rows: string;
        earliest_month: string;
        latest_month: string;
      }>(`
        SELECT
          COUNT(*)::text AS total_rows,
          COUNT(*) FILTER (WHERE product_codes LIKE '%,%')::text AS multi_product_rows,
          TO_CHAR(MIN(order_date), 'YYYY-MM') AS earliest_month,
          TO_CHAR(MAX(order_date), 'YYYY-MM') AS latest_month
        FROM staging.flat_sales
        WHERE org_id = 'org_demo_stockroom'
      `);
      expect(Number(countRes.rows[0]?.total_rows)).toBe(40);
      expect(Number(countRes.rows[0]?.multi_product_rows)).toBe(4);
      expect(countRes.rows[0]?.earliest_month).toBe("2025-12");
      expect(countRes.rows[0]?.latest_month).toBe("2026-11");

      // Contradictory customer city update anomaly (Karachi Foods has both Karachi and Lahore).
      const cityConflict = await client.query<{ cities: string[] }>(`
        SELECT ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities
        FROM staging.flat_sales
        WHERE org_id = 'org_demo_stockroom' AND customer_id = 'cust_karachi_foods'
      `);
      expect(cityConflict.rows[0]?.cities).toEqual(["Karachi", "Lahore"]);

      // Contradictory SKU-102 price and drifted SKU-103 category name.
      const priceDrift = await client.query<{ prices: string[] }>(`
        SELECT ARRAY_AGG(DISTINCT catalog_prices ORDER BY catalog_prices) AS prices
        FROM staging.flat_sales
        WHERE org_id = 'org_demo_stockroom' AND product_codes = 'SKU-102'
      `);
      expect(priceDrift.rows[0]?.prices).toEqual(["42.00", "45.00"]);

      const categoryDrift = await client.query<{ categories: string[] }>(`
        SELECT ARRAY_AGG(DISTINCT category_name ORDER BY category_name) AS categories
        FROM staging.flat_sales
        WHERE org_id = 'org_demo_stockroom' AND product_codes = 'SKU-103'
      `);
      expect(categoryDrift.rows[0]?.categories).toEqual(["Dry Staples", "Pantry"]);

      // Connector role (Hyperdrive) has SELECT-only on staging.flat_sales and gets 42501 on INSERT.
      await client.query("SAVEPOINT sp_connector_ro_check");
      let connectorInsertErr = "";
      try {
        await client.query(`
          INSERT INTO staging.flat_sales (
            org_id, order_id, order_date, order_status, customer_id, customer_name,
            customer_email, customer_city, product_codes, product_names, category_name,
            category_tax_rate, catalog_prices, unit_prices, quantities, line_total
          ) VALUES (
            'org_demo_stockroom', 'ord_test_ro', '2026-12-01', 'pending', 'c1', 'C',
            'c@example.com', 'Lahore', 'SKU-1', 'P', 'Cat', '0.05', '10', '10', '1', 10
          )
        `);
      } catch (err) {
        connectorInsertErr = (err as { code?: string }).code ?? "";
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT sp_connector_ro_check");
      }
      expect(connectorInsertErr).toBe("42501");
    });

    // Insert/delete schema anomaly checks run as table owner inside forTenantOnClient.
    await withPgClient(dbUrl, async (client) => {
      await forTenantOnClient(client, DEMO_ORG_ID, async () => {
        // Insert anomaly: cannot insert SKU-999 without order & customer fields (23502 NOT NULL).
        await client.query("SAVEPOINT sp_insert_check");
        let insertErrCode = "";
        try {
          await client.query(`
            INSERT INTO staging.flat_sales (
              org_id, product_codes, product_names, category_name,
              category_tax_rate, catalog_prices, unit_prices
            ) VALUES (
              'org_demo_stockroom', 'SKU-999', 'Cold-Chain Thermal Box',
              'Packaging Supplies', '0.1500', '95.00', '95.00'
            )
          `);
        } catch (err) {
          insertErrCode = (err as { code?: string }).code ?? "";
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT sp_insert_check");
        }
        expect(insertErrCode).toBe("23502");

        // Delete anomaly: deleting ord_2026_034 wipes Quetta Grocers, SKU-112, and Gourmet Spices.
        await client.query("SAVEPOINT sp_delete_check");
        try {
          await client.query(
            "DELETE FROM staging.flat_sales WHERE org_id = 'org_demo_stockroom' AND order_id = 'ord_2026_034'"
          );
          const remaining = await client.query<{ cnt: string }>(`
            SELECT COUNT(*)::text AS cnt
            FROM staging.flat_sales
            WHERE org_id = 'org_demo_stockroom'
              AND (customer_id = 'cust_quetta_grocers' OR product_codes = 'SKU-112' OR category_name = 'Gourmet Spices')
          `);
          expect(Number(remaining.rows[0]?.cnt)).toBe(0);
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT sp_delete_check");
        }
      });
    });
  });

  it("verifies recorded migrations, normalization, cross-company constraints, and idempotent test seeding", async () => {
    const dbUrl = resolveDatabaseUrl({
      DATABASE_URL: (env as unknown as { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL,
    });

    await withPgClient(dbUrl, async (client) => {
      // 1. All numbered migrations recorded with valid SHA-256 checksums.
      const migs = await client.query<{ filename: string; checksum: string }>(
        "SELECT filename, checksum FROM public.schema_migrations ORDER BY filename ASC"
      );
      if (migs.rows.length === 0) {
        throw new Error(
          "public.schema_migrations is empty on the Neon test branch. Run `npm run db:migrate -- --target test` before running `npm test`."
        );
      }
      expect(migs.rows.map((r) => r.filename)).toEqual([
        "0001_staging_flat_sales.sql",
        "0002_first_normal_form.sql",
        "0003_second_normal_form.sql",
        "0004_third_normal_form.sql",
        "0005_connector_role.sql",
        "0006_row_level_security.sql",
        "0007_company_settings.sql",
        "0008_pgvector_policies.sql",
        "0009_pgvector_hnsw.sql",
        "0010_company_playbooks.sql",
        "0011_revoke_playbook_delete.sql",
        "0012_order_imports.sql",
        "0013_order_imports_hardening.sql",
        "0014_sales_reports.sql",
        "0015_sales_report_tasks.sql",
        "0016_event_outbox.sql",
        "0017_revoke_migration_owner_truncate.sql",
        "0018_billing_plans.sql",
        "0019_company_subscriptions.sql",
        "0020_billing_job_entitlements.sql",
        "0021_billing_checkout_events.sql",
      ]);
      for (const row of migs.rows) {
        expect(row.checksum).toMatch(/^[0-9a-f]{64}$/);
      }

      // Under FORCE ROW LEVEL SECURITY, set app.tenant_id for DEMO_ORG_ID reads/constraint checks.
      await forTenantOnClient(client, DEMO_ORG_ID, async () => {
        // 2. 1NF: 40 staging rows split into 44 atomic rows with zero comma-packed product_code cells.
        const nf1Stats = await client.query<{
          total_rows: string;
          comma_rows: string;
        }>(`
          SELECT
            COUNT(*)::text AS total_rows,
            COUNT(*) FILTER (WHERE product_code LIKE '%,%')::text AS comma_rows
          FROM staging.sales_1nf
          WHERE org_id = $1
        `, [DEMO_ORG_ID]);
        expect(Number(nf1Stats.rows[0]?.total_rows)).toBe(44);
        expect(Number(nf1Stats.rows[0]?.comma_rows)).toBe(0);

        const ord5Lines = await client.query<{
          line_number: number;
          product_code: string;
          quantity: number;
          unit_price: string;
        }>(`
          SELECT line_number, product_code, quantity, unit_price::text
          FROM staging.sales_1nf
          WHERE org_id = $1 AND order_id = 'ord_2026_005'
          ORDER BY line_number ASC
        `, [DEMO_ORG_ID]);
        expect(ord5Lines.rows).toEqual([
          { line_number: 1, product_code: "SKU-101", quantity: 5, unit_price: "38.00" },
          { line_number: 2, product_code: "SKU-104", quantity: 4, unit_price: "29.50" },
        ]);

        // 3. 2NF/3NF canonical resolution + intentional historical unit_price copy.
        const karachiCustomer = await client.query<{
          name: string;
          city: string;
        }>(`
          SELECT name, city
          FROM public.customers
          WHERE org_id = $1 AND customer_id = 'cust_karachi_foods'
        `, [DEMO_ORG_ID]);
        expect(karachiCustomer.rows).toEqual([{ name: "Karachi Foods", city: "Lahore" }]);

        const sku102Product = await client.query<{
          catalog_price: string;
        }>(`
          SELECT catalog_price::text
          FROM public.products
          WHERE org_id = $1 AND sku = 'SKU-102'
        `, [DEMO_ORG_ID]);
        expect(sku102Product.rows[0]?.catalog_price).toBe("45.00");

        const sku102LinePrices = await client.query<{
          order_id: string;
          order_date: string;
          unit_price: string;
        }>(`
          SELECT o.order_id, o.order_date::text, oi.unit_price::text
          FROM public.order_items AS oi
          JOIN public.orders AS o
            ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          JOIN public.products AS p
            ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = $1 AND p.sku = 'SKU-102'
          ORDER BY o.order_date ASC
        `, [DEMO_ORG_ID]);
        expect(sku102LinePrices.rows.slice(0, 3).map((r) => r.unit_price)).toEqual([
          "42.00",
          "42.00",
          "42.00",
        ]);
        expect(sku102LinePrices.rows.slice(3).map((r) => r.unit_price)).toEqual([
          "45.00",
          "45.00",
          "45.00",
          "45.00",
        ]);

        const sku103Category = await client.query<{ category_name: string }>(`
          SELECT c.name AS category_name
          FROM public.products AS p
          JOIN public.categories AS c
            ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE p.org_id = $1 AND p.sku = 'SKU-103'
        `, [DEMO_ORG_ID]);
        expect(sku103Category.rows[0]?.category_name).toBe("Dry Staples");

        const unpurchased = await client.query<{ sku: string; name: string }>(`
          SELECT p.sku, p.name
          FROM public.products AS p
          LEFT JOIN public.order_items AS oi
            ON oi.org_id = p.org_id AND oi.product_id = p.product_id
          WHERE p.org_id = $1 AND oi.order_id IS NULL
        `, [DEMO_ORG_ID]);
        expect(unpurchased.rows).toEqual([
          { sku: "SKU-999", name: "Cold-Chain Thermal Box" },
        ]);

        // 4. Database-level NOT NULL, CHECK, UNIQUE, and cross-company composite FK constraints.
        const expectPgCode = async (
          expectedCode: string,
          fn: () => Promise<unknown>
        ) => {
          await client.query("SAVEPOINT sp_constraint_chk");
          let code = "";
          try {
            await fn();
          } catch (err) {
            code = (err as { code?: string }).code ?? "";
          } finally {
            await client.query("ROLLBACK TO SAVEPOINT sp_constraint_chk");
          }
          expect(code).toBe(expectedCode);
        };

        // NOT NULL (23502)
        await expectPgCode("23502", async () => {
          await client.query("SELECT set_config('app.tenant_id', 'org_test_chk', true)");
          await client.query(
            "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ('org_test_chk', 'c1', 'Null City Co', 'nullcity@example.com', NULL)"
          );
        });

        // CHECK (23514): invalid tax_rate, invalid order status, non-positive quantity
        await expectPgCode("23514", async () => {
          await client.query("SELECT set_config('app.tenant_id', 'org_test_chk', true)");
          await client.query(
            "INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES ('org_test_chk', 'cat_bad', 'Bad Tax', 1.50)"
          );
        });
        await expectPgCode("23514", () =>
          client.query(
            "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ord_bad_status', 'cust_lahore_mart', '2026-11-01', 'refunded')",
            [DEMO_ORG_ID]
          )
        );
        await expectPgCode("23514", () =>
          client.query(
            "INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES ($1, 'ord_2025_001', 99, 'prod_sku_101', 0, 38.00)",
            [DEMO_ORG_ID]
          )
        );

        // UNIQUE (23505): duplicate customer email and duplicate SKU within same org_id
        await expectPgCode("23505", () =>
          client.query(
            "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust_dup_email', 'Dup Email', 'orders@karachifoods.example', 'Lahore')",
            [DEMO_ORG_ID]
          )
        );
        await expectPgCode("23505", () =>
          client.query(
            "INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price) VALUES ($1, 'prod_dup_sku', 'cat_dry_staples', 'SKU-101', 'Dup SKU', 10.00)",
            [DEMO_ORG_ID]
          )
        );

        // Cross-company composite FK rejection (23503): org_test_alpha order pointing at org_test_beta customer
        await expectPgCode("23503", async () => {
          await client.query("SELECT set_config('app.tenant_id', 'org_test_beta', true)");
          await client.query(
            "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ('org_test_beta', 'cust_beta_only', 'Beta Co', 'beta@example.com', 'Lahore')"
          );
          await client.query("SELECT set_config('app.tenant_id', 'org_test_alpha', true)");
          await client.query(
            "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ('org_test_alpha', 'ord_cross_tenant', 'cust_beta_only', '2026-11-01', 'pending')"
          );
        });

        // ON DELETE RESTRICT raises Postgres SQLSTATE 23001 (restrict_violation) on customer with orders
        await expectPgCode("23001", () =>
          client.query(
            "DELETE FROM public.customers WHERE org_id = $1 AND customer_id = 'cust_lahore_mart'",
            [DEMO_ORG_ID]
          )
        );
      });

      // 5. Idempotent seedOrgFromDemo for synthetic org_test_% org ID + clean cleanup under FORCE RLS.
      const cleanupSeedTestOrg = async () => {
        await forTenantOnClient(client, "org_test_seed_check", async (_tx, orgId) => {
          await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
        });
      };

      await cleanupSeedTestOrg();
      try {
        const firstSeed = await seedOrgFromDemo(client, "org_test_seed_check");
        expect(firstSeed).toEqual({
          orgId: "org_test_seed_check",
          categoriesInserted: 5,
          customersInserted: 7,
          productsInserted: 12,
          ordersInserted: 37,
          orderItemsInserted: 44,
          stagingRowsInserted: 40,
        });

        const secondSeed = await seedOrgFromDemo(client, "org_test_seed_check");
        expect(secondSeed).toEqual({
          orgId: "org_test_seed_check",
          categoriesInserted: 0,
          customersInserted: 0,
          productsInserted: 0,
          ordersInserted: 0,
          orderItemsInserted: 0,
          stagingRowsInserted: 0,
        });

        const countsAfterRepeat = await forTenantOnClient(
          client,
          "org_test_seed_check",
          async (_tx, orgId) => {
            const countsRes = await client.query<{
              cats: string;
              custs: string;
              prods: string;
              ords: string;
              items: string;
              flat: string;
            }>(`
              SELECT
                (SELECT COUNT(*)::text FROM public.categories WHERE org_id = $1) AS cats,
                (SELECT COUNT(*)::text FROM public.customers WHERE org_id = $1) AS custs,
                (SELECT COUNT(*)::text FROM public.products WHERE org_id = $1) AS prods,
                (SELECT COUNT(*)::text FROM public.orders WHERE org_id = $1) AS ords,
                (SELECT COUNT(*)::text FROM public.order_items WHERE org_id = $1) AS items,
                (SELECT COUNT(*)::text FROM staging.flat_sales WHERE org_id = $1) AS flat
            `, [orgId]);
            return countsRes.rows[0];
          }
        );
        expect(countsAfterRepeat).toEqual({
          cats: "5",
          custs: "7",
          prods: "12",
          ords: "37",
          items: "44",
          flat: "40",
        });

        await expect(seedOrgFromDemo(client, DEMO_ORG_ID)).rejects.toThrow(
          /Refusing to seed/
        );
        await expect(seedOrgFromDemo(client, "bad:org")).rejects.toThrow(
          /disallowed delimiter/
        );
      } finally {
        await cleanupSeedTestOrg();
      }
    });
  });
});
