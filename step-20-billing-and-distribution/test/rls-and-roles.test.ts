/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  DatabaseConfigurationError,
  redactConnectionStrings,
  resolveDatabaseUrl,
  withHyperdriveClient,
  withPgClient,
} from "../src/db/client";
import { logTenantError } from "../src/db/redact";
import { databaseToolError } from "../src/tools/errors";

const PROTECTED_TABLES = [
  {schema:"public",table:"billing_routes"},{schema:"public",table:"billing_events"},{schema:"public",table:"billing_checkout_sessions"},
  { schema: "public", table: "billing_job_entitlements" },
  { schema: "public", table: "billing_plans" },
  { schema: "public", table: "company_subscriptions" },
  { schema: "public", table: "categories" },
  { schema: "public", table: "company_playbooks" },
  { schema: "public", table: "company_settings" },
  { schema: "public", table: "customers" },
  { schema: "public", table: "policy_documents" },
  { schema: "public", table: "policy_passages" },
  { schema: "public", table: "products" },
  { schema: "public", table: "orders" },
  { schema: "public", table: "order_import_rows" },
  { schema: "public", table: "order_imports" },
  { schema: "public", table: "order_items" },
  { schema: "public", table: "sales_reports" },
  { schema: "public", table: "event_outbox" },
  { schema: "staging", table: "flat_sales" },
  { schema: "staging", table: "sales_1nf" },
] as const;

interface TestDbEnv {
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  TEST_DATABASE_URL?: string;
  TEST_ENTERPRISE_DATABASE_URL?: string;
}

const DB_TARGETS = [
  {
    label: "shared (step20_test_shared / HYPERDRIVE)",
    database: "step20_test_shared",
    getOwnerUrl: (e: TestDbEnv) => e.TEST_DATABASE_URL,
    getHyperdrive: (e: TestDbEnv) => e.HYPERDRIVE,
  },
  {
    label: "enterprise (step20_test_enterprise / HYPERDRIVE_ENTERPRISE)",
    database: "step20_test_enterprise",
    getOwnerUrl: (e: TestDbEnv) => e.TEST_ENTERPRISE_DATABASE_URL,
    getHyperdrive: (e: TestDbEnv) => e.HYPERDRIVE_ENTERPRISE,
  },
] as const;

describe.each(DB_TARGETS)(
  "Step 07 RLS, least-privilege connector role, and Lesson 19.10 gap hardening — $label",
  (target) => {
    const testEnv = env as unknown as TestDbEnv;

    it("verifies stockroom_connector has NOBYPASSRLS, least privilege, and zero neon_superuser membership", async () => {
      const ownerUrl = resolveDatabaseUrl({
        DATABASE_URL: target.getOwnerUrl(testEnv),
      });

      await withPgClient(ownerUrl, async (client) => {
        const roleRes = await client.query<{
          rolname: string;
          rolcanlogin: boolean;
          rolbypassrls: boolean;
          rolsuper: boolean;
          rolcreatedb: boolean;
          rolcreaterole: boolean;
          rolinherit: boolean;
          rolreplication: boolean;
        }>(
          `SELECT
             rolname,
             rolcanlogin,
             rolbypassrls,
             rolsuper,
             rolcreatedb,
             rolcreaterole,
             rolinherit,
             rolreplication
           FROM pg_catalog.pg_roles
           WHERE rolname = 'stockroom_connector'`
        );

        expect(roleRes.rows).toEqual([
          {
            rolname: "stockroom_connector",
            rolcanlogin: true,
            rolbypassrls: false,
            rolsuper: false,
            rolcreatedb: false,
            rolcreaterole: false,
            rolinherit: false,
            rolreplication: false,
          },
        ]);

        const membershipsRes = await client.query<{
          granted_role: string;
          rolbypassrls: boolean;
          rolsuper: boolean;
        }>(
          `SELECT
             r.rolname::text AS granted_role,
             r.rolbypassrls,
             r.rolsuper
           FROM pg_catalog.pg_auth_members AS m
           JOIN pg_catalog.pg_roles AS r ON r.oid = m.roleid
           WHERE m.member = 'stockroom_connector'::regrole`
        );
        expect(membershipsRes.rows).toEqual([]);
      });

      // Also verify Hyperdrive actually authenticates as stockroom_connector (not neondb_owner).
      const activeRole = await withHyperdriveClient(
        target.getHyperdrive(testEnv),
        async (client) => {
          const res = await client.query<{ current_user: string }>(
            "SELECT current_user::text AS current_user"
          );
          return res.rows[0]?.current_user;
        }
      );
      expect(activeRole).toBe("stockroom_connector");
    });

    it("dynamically forces RLS with FOR ALL policies on ALL non-schema_migrations tables in public and staging", async () => {
      const ownerUrl = resolveDatabaseUrl({
        DATABASE_URL: target.getOwnerUrl(testEnv),
      });

      await withPgClient(ownerUrl, async (client) => {
        const rlsRes = await client.query<{
          schemaname: string;
          relname: string;
          relrowsecurity: boolean;
          relforcerowsecurity: boolean;
        }>(
          `SELECT
             n.nspname::text AS schemaname,
             c.relname::text AS relname,
             c.relrowsecurity,
             c.relforcerowsecurity
           FROM pg_catalog.pg_class AS c
           JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
           WHERE n.nspname IN ('public', 'staging')
             AND c.relkind IN ('r', 'p')
             AND NOT (n.nspname = 'public' AND c.relname = 'schema_migrations')
           ORDER BY n.nspname ASC, c.relname ASC`
        );

        const expectedTables = PROTECTED_TABLES.map(
          ({ schema, table }) => `${schema}.${table}`
        ).sort();
        const actualTables = rlsRes.rows.map((r) => `${r.schemaname}.${r.relname}`);
        expect(actualTables).toEqual(expectedTables);

        for (const row of rlsRes.rows) {
          expect(row.relrowsecurity, `${row.schemaname}.${row.relname} ENABLE RLS`).toBe(true);
          expect(row.relforcerowsecurity, `${row.schemaname}.${row.relname} FORCE RLS`).toBe(true);
        }

        const policyRes = await client.query<{
          schemaname: string;
          tablename: string;
          policyname: string;
          permissive: string;
          roles: string[];
          cmd: string;
          qual: string | null;
          with_check: string | null;
        }>(
          `SELECT
             schemaname::text,
             tablename::text,
             policyname::text,
             permissive::text,
             roles::text[] AS roles,
             cmd::text,
             qual,
             with_check
           FROM pg_catalog.pg_policies
           WHERE schemaname IN ('public', 'staging')
           ORDER BY schemaname ASC, tablename ASC`
        );

        expect(policyRes.rows.map((p) => `${p.schemaname}.${p.tablename}`)).toEqual(actualTables);
        for (const pol of policyRes.rows) {
          const fq = `${pol.schemaname}.${pol.tablename}`;
          expect(pol.permissive, `${fq} permissive`).toBe("PERMISSIVE");
          expect(pol.cmd, `${fq} cmd`).toBe("ALL");
          expect(pol.roles, `${fq} applies to all roles`).toContain("public");
          expect(pol.qual, `${fq} USING`).toContain("app.tenant_id");
          expect(pol.with_check, `${fq} WITH CHECK`).toContain("app.tenant_id");
          expect(pol.with_check, `${fq} WITH CHECK matches USING`).toBe(pol.qual);
        }
      });
    });

    it("denies TRUNCATE to the connected migration owner and connector, and denies connector DDL (42501)", async () => {
      const ownerUrl = resolveDatabaseUrl({
        DATABASE_URL: target.getOwnerUrl(testEnv),
      });

      await withPgClient(ownerUrl, async (client) => {
        const identity = await client.query<{ database: string; login: string; active_role: string }>(
          "SELECT current_database() AS database, session_user AS login, current_user AS active_role"
        );
        expect(identity.rows[0]).toEqual({
          database: target.database,
          login: "step20_test_owner",
          active_role: "step20_test_owner",
        });
        for (const { schema, table } of PROTECTED_TABLES) {
          const fq = `${schema}.${table}`;
          const privRes = await client.query<{
            conn_trunc: boolean;
            owner_trunc: boolean;
            table_owner: string;
          }>(
            `SELECT
               has_table_privilege('stockroom_connector', c.oid, 'TRUNCATE') AS conn_trunc,
               has_table_privilege(current_user, c.oid, 'TRUNCATE') AS owner_trunc,
               pg_get_userbyid(c.relowner) AS table_owner
             FROM pg_catalog.pg_class c
             WHERE c.oid = $1::regclass`,
            [fq]
          );
          expect(privRes.rows[0]?.conn_trunc, `${fq} connector TRUNCATE`).toBe(false);
          expect(privRes.rows[0]?.table_owner, `${fq} table ownership`).toBe(identity.rows[0]?.active_role);
          expect(privRes.rows[0]?.owner_trunc, `${fq} owner TRUNCATE`).toBe(false);
        }

        const schemaPrivRes = await client.query<{
          pub_create: boolean;
          stg_create: boolean;
          mig_sel: boolean;
          s1nf_sel: boolean;
          pb_sel: boolean;
          pb_ins: boolean;
          pb_upd: boolean;
          pb_del: boolean;
          imp_sel: boolean;
          imp_ins: boolean;
          imp_del: boolean;
          imp_upd_org: boolean;
          imp_upd_total: boolean;
          imp_upd_status: boolean;
          impr_sel: boolean;
          impr_ins: boolean;
          impr_upd: boolean;
          impr_del: boolean;
          sr_sel: boolean;
          sr_ins: boolean;
          sr_upd: boolean;
          sr_del: boolean;
          sr_upd_status: boolean;
          sr_upd_summary: boolean;
          sr_upd_org: boolean;
          sr_upd_year: boolean;
        }>(`
          SELECT
            has_schema_privilege('stockroom_connector', 'public', 'CREATE') AS pub_create,
            has_schema_privilege('stockroom_connector', 'staging', 'CREATE') AS stg_create,
            has_table_privilege('stockroom_connector', 'public.schema_migrations', 'SELECT') AS mig_sel,
            has_table_privilege('stockroom_connector', 'staging.sales_1nf', 'SELECT') AS s1nf_sel,
            has_table_privilege('stockroom_connector', 'public.company_playbooks', 'SELECT') AS pb_sel,
            has_table_privilege('stockroom_connector', 'public.company_playbooks', 'INSERT') AS pb_ins,
            has_table_privilege('stockroom_connector', 'public.company_playbooks', 'UPDATE') AS pb_upd,
            has_table_privilege('stockroom_connector', 'public.company_playbooks', 'DELETE') AS pb_del,
            has_table_privilege('stockroom_connector', 'public.order_imports', 'SELECT') AS imp_sel,
            has_table_privilege('stockroom_connector', 'public.order_imports', 'INSERT') AS imp_ins,
            has_table_privilege('stockroom_connector', 'public.order_imports', 'DELETE') AS imp_del,
            has_column_privilege('stockroom_connector', 'public.order_imports', 'org_id', 'UPDATE') AS imp_upd_org,
            has_column_privilege('stockroom_connector', 'public.order_imports', 'total_rows', 'UPDATE') AS imp_upd_total,
            has_column_privilege('stockroom_connector', 'public.order_imports', 'status', 'UPDATE') AS imp_upd_status,
            has_table_privilege('stockroom_connector', 'public.order_import_rows', 'SELECT') AS impr_sel,
            has_table_privilege('stockroom_connector', 'public.order_import_rows', 'INSERT') AS impr_ins,
            has_table_privilege('stockroom_connector', 'public.order_import_rows', 'UPDATE') AS impr_upd,
            has_table_privilege('stockroom_connector', 'public.order_import_rows', 'DELETE') AS impr_del,
            has_table_privilege('stockroom_connector', 'public.sales_reports', 'SELECT') AS sr_sel,
            has_table_privilege('stockroom_connector', 'public.sales_reports', 'INSERT') AS sr_ins,
            has_table_privilege('stockroom_connector', 'public.sales_reports', 'UPDATE') AS sr_upd,
            has_table_privilege('stockroom_connector', 'public.sales_reports', 'DELETE') AS sr_del,
            has_column_privilege('stockroom_connector', 'public.sales_reports', 'status', 'UPDATE') AS sr_upd_status,
            has_column_privilege('stockroom_connector', 'public.sales_reports', 'summary_json', 'UPDATE') AS sr_upd_summary,
            has_column_privilege('stockroom_connector', 'public.sales_reports', 'org_id', 'UPDATE') AS sr_upd_org,
            has_column_privilege('stockroom_connector', 'public.sales_reports', 'report_year', 'UPDATE') AS sr_upd_year,
            has_column_privilege('stockroom_connector', 'public.sales_reports', 'starter_user_id', 'UPDATE') AS sr_upd_starter,
            has_column_privilege('stockroom_connector', 'public.sales_reports', 'input_request_json', 'UPDATE') AS sr_upd_input,
            has_column_privilege('stockroom_connector', 'public.sales_reports', 'cancel_reason', 'UPDATE') AS sr_upd_cancel,
            has_table_privilege('stockroom_connector', 'public.event_outbox', 'SELECT') AS eo_sel,
            has_table_privilege('stockroom_connector', 'public.event_outbox', 'INSERT') AS eo_ins,
            has_table_privilege('stockroom_connector', 'public.event_outbox', 'UPDATE') AS eo_upd,
            has_table_privilege('stockroom_connector', 'public.event_outbox', 'DELETE') AS eo_del,
            has_column_privilege('stockroom_connector', 'public.event_outbox', 'published_at', 'UPDATE') AS eo_upd_published,
            has_column_privilege('stockroom_connector', 'public.event_outbox', 'payload', 'UPDATE') AS eo_upd_payload,
            has_column_privilege('stockroom_connector', 'public.event_outbox', 'org_id', 'UPDATE') AS eo_upd_org,
            has_column_privilege('stockroom_connector', 'public.event_outbox', 'event_type', 'UPDATE') AS eo_upd_type
        `);
        expect(schemaPrivRes.rows[0]).toEqual({
          pub_create: false,
          stg_create: false,
          mig_sel: false,
          s1nf_sel: false,
          pb_sel: true,
          pb_ins: true,
          pb_upd: true,
          pb_del: false,
          imp_sel: true,
          imp_ins: true,
          imp_del: false,
          imp_upd_org: false,
          imp_upd_total: false,
          imp_upd_status: true,
          impr_sel: true,
          impr_ins: true,
          impr_upd: false,
          impr_del: false,
          sr_sel: true,
          sr_ins: true,
          sr_upd: false,
          sr_del: false,
          sr_upd_status: true,
          sr_upd_summary: true,
          sr_upd_org: false,
          sr_upd_year: false,
          sr_upd_starter: false,
          sr_upd_input: true,
          sr_upd_cancel: true,
          eo_sel: true,
          eo_ins: true,
          eo_upd: false,
          eo_del: false,
          eo_upd_published: true,
          eo_upd_payload: false,
          eo_upd_org: false,
          eo_upd_type: false,
        });

        for (const { schema, table } of PROTECTED_TABLES) {
          const fq = `${schema}.${table}`;
          await client.query("BEGIN");
          let code = "";
          try {
            await client.query(`TRUNCATE TABLE ${fq}`);
          } catch (err) {
            code = (err as { code?: string }).code ?? "";
          } finally {
            await client.query("ROLLBACK");
          }
          expect(code, `owner TRUNCATE ${fq}`).toBe("42501");
        }
      });

      await withHyperdriveClient(target.getHyperdrive(testEnv), async (client) => {
        const identity = await client.query<{ database: string; login: string; active_role: string }>(
          "SELECT current_database() AS database, session_user AS login, current_user AS active_role"
        );
        expect(identity.rows[0]).toEqual({
          database: target.database,
          login: "stockroom_connector",
          active_role: "stockroom_connector",
        });
        const expect42501 = async (label: string, sql: string) => {
          await client.query("BEGIN");
          let code = "";
          try {
            await client.query(sql);
          } catch (err) {
            code = (err as { code?: string }).code ?? "";
          } finally {
            await client.query("ROLLBACK");
          }
          expect(code, label).toBe("42501");
        };

        for (const { schema, table } of PROTECTED_TABLES) {
          await expect42501(
            `connector TRUNCATE ${schema}.${table}`,
            `TRUNCATE TABLE ${schema}.${table}`
          );
        }

        await expect42501("connector CREATE TABLE public", "CREATE TABLE public.rogue_tbl (id int)");
        await expect42501("connector CREATE TABLE staging", "CREATE TABLE staging.rogue_tbl (id int)");
        await expect42501("connector ALTER TABLE", "ALTER TABLE public.orders ADD COLUMN rogue_col text");
        await expect42501("connector DROP TABLE", "DROP TABLE public.orders");
        await expect42501("connector SELECT schema_migrations", "SELECT * FROM public.schema_migrations");
        await expect42501("connector SELECT staging.sales_1nf", "SELECT * FROM staging.sales_1nf");
        await expect42501(
          "connector DELETE company_playbooks",
          "DELETE FROM public.company_playbooks"
        );
        await expect42501(
          "connector DELETE order_imports",
          "DELETE FROM public.order_imports"
        );
        await expect42501(
          "connector DELETE order_import_rows",
          "DELETE FROM public.order_import_rows"
        );
        await expect42501(
          "connector UPDATE immutable order_imports.total_rows",
          "UPDATE public.order_imports SET total_rows = 999"
        );
        await expect42501(
          "connector UPDATE order_import_rows",
          "UPDATE public.order_import_rows SET outcome = 'done'"
        );
        await expect42501(
          "connector DELETE sales_reports",
          "DELETE FROM public.sales_reports"
        );
        await expect42501(
          "connector UPDATE immutable sales_reports.report_year",
          "UPDATE public.sales_reports SET report_year = 2001"
        );
        await expect42501(
          "connector UPDATE immutable sales_reports.run_id",
          "UPDATE public.sales_reports SET run_id = 'rpt_forged'"
        );
        await expect42501(
          "connector DELETE event_outbox",
          "DELETE FROM public.event_outbox"
        );
        await expect42501(
          "connector UPDATE immutable event_outbox.payload",
          "UPDATE public.event_outbox SET payload = '{}'::jsonb"
        );
        await expect42501(
          "connector UPDATE immutable event_outbox.event_type",
          "UPDATE public.event_outbox SET event_type = 'order.created'"
        );
      });
    });

    it("ensures zero SECURITY DEFINER functions (or connector EXECUTE), zero matviews/unsafe views, and minimal schema USAGE", async () => {
      const ownerUrl = resolveDatabaseUrl({
        DATABASE_URL: target.getOwnerUrl(testEnv),
      });

      await withPgClient(ownerUrl, async (client) => {
        const secDefRes = await client.query<{
          schema: string;
          name: string;
        }>(
          `SELECT n.nspname::text AS schema, p.proname::text AS name
           FROM pg_catalog.pg_proc AS p
           JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
           WHERE n.nspname IN ('public', 'staging')
             AND p.prosecdef = true
             AND NOT EXISTS (
               SELECT 1
               FROM pg_catalog.pg_depend AS d
               WHERE d.objid = p.oid AND d.deptype = 'e'
             )`
        );
        expect(secDefRes.rows).toEqual([]);

        const connectorSecDefExecRes = await client.query<{
          schema: string;
          name: string;
        }>(
          `SELECT n.nspname::text AS schema, p.proname::text AS name
           FROM pg_catalog.pg_proc AS p
           JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
           WHERE p.prosecdef = true
             AND n.nspname NOT IN ('pg_catalog', 'information_schema')
             AND has_function_privilege('stockroom_connector', p.oid, 'EXECUTE')`
        );
        expect(connectorSecDefExecRes.rows).toEqual([]);

        const schemaUsageRes = await client.query<{ nspname: string }>(
          `SELECT nspname::text AS nspname
           FROM pg_catalog.pg_namespace
           WHERE has_schema_privilege('stockroom_connector', oid, 'USAGE')
           ORDER BY nspname ASC`
        );
        expect(schemaUsageRes.rows.map((r) => r.nspname)).toEqual([
          "information_schema",
          "pg_catalog",
          "public",
          "staging",
        ]);

        const viewsRes = await client.query<{
          schema: string;
          name: string;
          relkind: string;
          reloptions: string[] | null;
        }>(
          `SELECT
             n.nspname::text AS schema,
             c.relname::text AS name,
             c.relkind::text AS relkind,
             c.reloptions::text[] AS reloptions
           FROM pg_catalog.pg_class AS c
           JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
           WHERE n.nspname IN ('public', 'staging')
             AND c.relkind IN ('v', 'm')`
        );
        for (const v of viewsRes.rows) {
          expect(v.relkind, `${v.schema}.${v.name} cannot be materialized view`).not.toBe("m");
          expect(
            v.reloptions ?? [],
            `${v.schema}.${v.name} must enable security_invoker=true`
          ).toContain("security_invoker=true");
        }
      });
    });
  }
);

describe("Step 07 error and tenant log redaction", () => {
  it("redacts secrets, URLs, Bearer tokens, and raw business rows from error messages and logs", () => {
    const pgLikeErr = Object.assign(
      new Error(
        'duplicate key value violates unique constraint "customers_org_id_email_key" on postgresql://stockroom_connector:TopSecretPass42@ep-prod.neon.tech/neondb?sslmode=verify-full DETAIL: Key (org_id, email)=(org_secret_co, ceo@secret.example) already exists.'
      ),
      { code: "23505" }
    );

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const safeToolResult = databaseToolError(pgLikeErr, "creating order");
      expect(safeToolResult.isError).toBe(true);
      const text = safeToolResult.content[0]?.text ?? "";
      expect(text).toBe("Temporary database error while creating order. Please retry in a moment.");
      expect(text).not.toContain("TopSecretPass42");
      expect(text).not.toContain("ep-prod.neon.tech");
      expect(text).not.toContain("ceo@secret.example");
      expect(text).not.toContain("org_secret_co");

      logTenantError(
        "Tenant DB error:",
        { orgId: "org_a", userId: "user_a", requestId: "req_1", tier: "shared" },
        pgLikeErr
      );

      const cfgErr = databaseToolError(
        new DatabaseConfigurationError("bad postgresql://user:secret@host/db"),
        "querying sales"
      );
      expect(cfgErr.content[0]?.text).not.toContain("secret");

      const logged = JSON.stringify(errSpy.mock.calls);
      expect(logged).not.toContain("TopSecretPass42");
      expect(logged).not.toContain("ep-prod.neon.tech");
      expect(logged).not.toContain("ceo@secret.example");
      expect(logged).not.toContain("org_secret_co");
      expect(logged).not.toContain("secret@host");
    } finally {
      errSpy.mockRestore();
    }

    const redacted = redactConnectionStrings(pgLikeErr.message);
    expect(redacted).toContain("postgresql://[REDACTED]");
    expect(redacted).toContain("DETAIL: [REDACTED]");
    expect(redacted).not.toContain("TopSecretPass42");
    expect(redacted).not.toContain("ceo@secret.example");
  });
});
