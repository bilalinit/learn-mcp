import type { Client } from "pg";
import type { TargetMode } from "./env.ts";
import * as pins from "./neon-targets.ts";

export async function verifySession(client: Client, target: TargetMode, url: string, admin = false) {
  const { rows: [row] } = await client.query(`
    SELECT current_database() AS db, current_user AS actor, session_user AS login,
           pg_get_userbyid(datdba) AS owner, current_setting('neon.branch_id', true) AS branch
    FROM pg_database WHERE datname = current_database()`);
  const branch = target === "dev" ? null : target === "test" ? pins.testBranch :
    target === "staging" ? pins.stagingBranch : pins.productionBranch;
  const owner = target === "test" ? "step20_test_owner" :
    target === "dev" ? row?.owner : "neondb_owner";
  const role = admin ? "neondb_owner" : owner;
  if (!row || row.db !== new URL(url).pathname.slice(1) || row.login !== role ||
      row.actor !== role || row.branch !== branch || row.owner !== owner) {
    throw new Error("Unexpected database, owner, session identity or branch. Check the target before retrying.");
  }
}

export async function verifyConnector(client: Client) {
  const { rows: [role] } = await client.query(`
    SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls,
      rolconfig IS NOT NULL OR EXISTS (SELECT FROM pg_db_role_setting WHERE setrole = r.oid) AS settings,
      EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid OR
        (m.roleid = r.oid AND (pg_get_userbyid(m.member) <> 'neondb_owner'
          OR NOT m.admin_option OR m.inherit_option OR m.set_option))) AS unsafe_membership,
      has_database_privilege(r.oid, current_database(), 'CREATE') AS can_create
    FROM pg_roles r WHERE rolname = 'stockroom_connector'`);
  if (!role) throw new Error("Missing stockroom_connector. Provision the branch with db:connector --create first.");
  if (role.rolcanlogin !== true || role.rolsuper || role.rolcreatedb || role.rolcreaterole ||
      role.rolinherit || role.rolreplication || role.rolbypassrls || role.settings ||
      role.unsafe_membership || role.can_create) {
    throw new Error("Unsafe stockroom_connector attributes, privileges or membership. Review branch provisioning.");
  }
}

// This is the exact 0005 boundary. Later migrations legitimately add privileges.
export async function verifyConnectorGrants(client: Client) {
  const { rows: [result] } = await client.query(`
    WITH expected(tbl, grants) AS (VALUES
      ('public.categories', 'SELECT INSERT UPDATE DELETE'),
      ('public.customers', 'SELECT INSERT UPDATE DELETE'),
      ('public.products', 'SELECT INSERT UPDATE DELETE'),
      ('public.orders', 'SELECT INSERT UPDATE DELETE'),
      ('public.order_items', 'SELECT INSERT UPDATE DELETE'),
      ('staging.flat_sales', 'SELECT'), ('staging.sales_1nf', ''),
      ('public.schema_migrations', '')
    ), objects AS (
      SELECT c.oid, c.relowner, c.relkind, n.nspname || '.' || c.relname AS tbl
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public','staging') AND c.relkind IN ('r','p','v','m','f','S')
    ), checked AS (
      SELECT o.*, string_to_array(e.grants, ' ') AS allowed
      FROM objects o FULL JOIN expected e USING (tbl)
      WHERE o.relkind IS DISTINCT FROM 'S'
    )
    SELECT
      NOT EXISTS (SELECT FROM checked WHERE oid IS NULL OR allowed IS NULL
        OR relkind <> 'r' OR pg_get_userbyid(relowner) <> current_user)
      AND NOT EXISTS (SELECT FROM objects WHERE relkind = 'S' AND
        (pg_get_userbyid(relowner) <> current_user OR
         has_sequence_privilege('stockroom_connector', oid, 'USAGE, SELECT, UPDATE')))
      AND (SELECT count(*) = 2 FROM pg_namespace WHERE nspname IN ('public','staging')
        AND (pg_get_userbyid(nspowner) = current_user OR
             (nspname = 'public' AND pg_get_userbyid(nspowner) = 'pg_database_owner'))
        AND has_schema_privilege('stockroom_connector',oid,'USAGE')
        AND NOT has_schema_privilege('stockroom_connector',oid,'CREATE, USAGE WITH GRANT OPTION'))
      AS ownership,
      NOT EXISTS (
        SELECT FROM checked CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE',
          'TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p
        WHERE has_table_privilege('stockroom_connector',oid,p) <> (p = ANY(allowed))
           OR has_table_privilege('stockroom_connector',oid,p || ' WITH GRANT OPTION')
      ) AND NOT EXISTS (
        SELECT FROM checked CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
        WHERE has_any_column_privilege('stockroom_connector',oid,p) <> (p = ANY(allowed))
           OR has_any_column_privilege('stockroom_connector',oid,p || ' WITH GRANT OPTION')
      ) AND NOT EXISTS (
        SELECT FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
        WHERE n.nspname IN ('public','staging') AND has_function_privilege('stockroom_connector', f.oid, 'EXECUTE')
          AND (f.prosecdef OR NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass
            AND d.objid=f.oid AND d.deptype='e'))
      ) AS permissions`);
  if (result?.ownership !== true) throw new Error("0005 object ownership or schema access verification failed.");
  if (result.permissions !== true) throw new Error("0005 effective connector grants verification failed.");
}
