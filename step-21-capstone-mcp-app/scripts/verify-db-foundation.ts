import path from "node:path";
import { Client } from "pg";
import {
  EXPECTED_CONNECTOR_FLAGS,
  EXPECTED_FOUNDATION_TABLE_PRIVS,
  FORBIDDEN_RUNTIME_TABLES,
  MIGRATION_OWNER_ROLE,
  REQUIRED_FOUNDATION_RLS_TABLES,
  RUNTIME_CONNECTOR_ROLE,
} from "./connector-policy.ts";
import { resolvePostgresUrl, resolveVerifiedTestUrls, type TargetMode } from "./env.ts";

const stepDir = path.resolve(import.meta.dirname, "..");

function parseTargetArg(): TargetMode {
  const idx = process.argv.indexOf("--target");
  const raw = idx >= 0 ? process.argv[idx + 1] : "test";
  if (raw === "dev" || raw === "test" || raw === "staging" || raw === "STEP21") {
    return raw;
  }
  throw new Error(`Invalid --target "${raw}".`);
}

async function assertPermissionDenied(fn: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === "42501") {
      return;
    }
    throw new Error(`${label} failed with unexpected error code "${String(code)}" instead of 42501 (insufficient_privilege).`);
  }
  throw new Error(`${label} unexpectedly succeeded for ${RUNTIME_CONNECTOR_ROLE}.`);
}

async function verifyOwnerReadOnly(label: string, ownerUrl: string): Promise<void> {
  const owner = new Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const roleRes = await owner.query<{
      rolname: string;
      rolsuper: boolean;
      rolinherit: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolbypassrls: boolean;
      db_owner: boolean;
    }>(
      `SELECT r.rolname, r.rolsuper, r.rolinherit, r.rolcreatedb, r.rolcreaterole, r.rolbypassrls,
              (pg_get_userbyid(d.datdba) = r.rolname) AS db_owner
       FROM pg_roles r
       JOIN pg_database d ON d.datname = current_database()
       WHERE r.rolname = $1`,
      [RUNTIME_CONNECTOR_ROLE]
    );
    const info = roleRes.rows[0];
    if (!info || info.db_owner) {
      throw new Error(`[${label}] Invalid runtime role ownership state: ${JSON.stringify(info)}`);
    }
    for (const [k, expected] of Object.entries(EXPECTED_CONNECTOR_FLAGS)) {
      if (info[k as keyof typeof EXPECTED_CONNECTOR_FLAGS] !== expected) {
        throw new Error(`[${label}] Unsafe connector flag ${k}=${String(info[k as keyof typeof info])} (expected ${String(expected)}).`);
      }
    }

    const memberships = await owner.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM pg_auth_members m
       JOIN pg_roles r ON r.oid = m.member
       WHERE r.rolname = $1`,
      [RUNTIME_CONNECTOR_ROLE]
    );
    if (Number(memberships.rows[0]?.cnt ?? "0") !== 0) {
      throw new Error(`[${label}] ${RUNTIME_CONNECTOR_ROLE} must not inherit any role memberships.`);
    }

    const defAcl = await owner.query<{ defaclacl: string }>(
      `SELECT defaclacl::text AS defaclacl
       FROM pg_default_acl
       WHERE defaclnamespace = 'public'::regnamespace
         AND pg_get_userbyid(defaclrole) = $1
         AND defaclacl::text LIKE '%stockroom_connector%'`,
      [MIGRATION_OWNER_ROLE]
    );
    if (defAcl.rows.length > 0) {
      throw new Error(`[${label}] Unexpected default ACLs for ${RUNTIME_CONNECTOR_ROLE}: ${JSON.stringify(defAcl.rows)}`);
    }

    const schemaPrivs = await owner.query<{ can_create: boolean; can_usage: boolean }>(
      `SELECT
         has_schema_privilege($1, 'public', 'CREATE') AS can_create,
         has_schema_privilege($1, 'public', 'USAGE') AS can_usage`,
      [RUNTIME_CONNECTOR_ROLE]
    );
    if (schemaPrivs.rows[0]?.can_create !== false || schemaPrivs.rows[0]?.can_usage !== true) {
      throw new Error(`[${label}] Invalid public schema privileges: ${JSON.stringify(schemaPrivs.rows[0])}`);
    }

    for (const tbl of FORBIDDEN_RUNTIME_TABLES) {
      const privRes = await owner.query<{ privilege_type: string }>(
        `SELECT privilege_type
         FROM information_schema.role_table_grants
         WHERE grantee = $1 AND table_schema = 'public' AND table_name = $2`,
        [RUNTIME_CONNECTOR_ROLE, tbl]
      );
      if (privRes.rows.length > 0) {
        throw new Error(`[${label}] Runtime role still has privileges on ${tbl}: ${privRes.rows.map((r) => r.privilege_type).join(",")}`);
      }
    }

    for (const [tbl, expectedPrivs] of Object.entries(EXPECTED_FOUNDATION_TABLE_PRIVS)) {
      const privRes = await owner.query<{ privilege_type: string }>(
        `SELECT privilege_type
         FROM information_schema.role_table_grants
         WHERE grantee = $1 AND table_schema = 'public' AND table_name = $2
         ORDER BY privilege_type`,
        [RUNTIME_CONNECTOR_ROLE, tbl]
      );
      const actual = privRes.rows.map((r) => r.privilege_type);
      if (JSON.stringify(actual) !== JSON.stringify(expectedPrivs)) {
        throw new Error(`[${label}] Unexpected privileges on ${tbl}: got [${actual.join(",")}], expected [${expectedPrivs.join(",")}]`);
      }
    }

    for (const tbl of REQUIRED_FOUNDATION_RLS_TABLES) {
      const rlsRes = await owner.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = $1`,
        [tbl]
      );
      if (!rlsRes.rows[0]?.relrowsecurity || !rlsRes.rows[0]?.relforcerowsecurity) {
        throw new Error(`[${label}] Forced RLS missing on ${tbl}.`);
      }
    }
  } finally {
    await owner.end();
  }
}

async function verifyTestRuntimeProbes(runtimeUrl: string): Promise<void> {
  const client = new Client({ connectionString: runtimeUrl });
  await client.connect();
  try {
    const who = await client.query<{ current_user: string }>(`SELECT current_user`);
    if (who.rows[0]?.current_user !== RUNTIME_CONNECTOR_ROLE) {
      throw new Error(`Expected runtime user ${RUNTIME_CONNECTOR_ROLE}, got ${who.rows[0]?.current_user}`);
    }

    await client.query("BEGIN");
    await assertPermissionDenied(
      () => client.query(`CREATE TABLE public._unauthorized_ddl_probe (id int)`),
      "CREATE TABLE probe"
    );
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    await assertPermissionDenied(
      () => client.query(`SELECT id FROM public.schema_migrations LIMIT 1`),
      "SELECT schema_migrations probe"
    );
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    const emptyRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.company_settings`
    );
    await client.query("ROLLBACK");
    if (emptyRes.rows[0]?.cnt !== 0) {
      throw new Error("Missing app.tenant_id did not fail closed.");
    }
  } finally {
    await client.end();
  }
}

async function main() {
  const target = parseTargetArg();
  if (target === "test") {
    const urls = resolveVerifiedTestUrls(stepDir);
    await verifyOwnerReadOnly("step-21-test", urls.TEST_DATABASE_URL);
    await verifyTestRuntimeProbes(urls.TEST_HYPERDRIVE_DATABASE_URL);
    console.log("Verified step-21-test: NOINHERIT, NOSUPERUSER, NOBYPASSRLS, no schema_migrations access, no broad default ACLs, 42501 DDL/migration probes, forced RLS.");
    return;
  }

  const ownerUrl = resolvePostgresUrl(stepDir, { target });
  await verifyOwnerReadOnly(target, ownerUrl);
  console.log(`Verified ${target} (read-only): NOINHERIT, NOSUPERUSER, NOBYPASSRLS, no schema_migrations access, no broad default ACLs, forced RLS.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
