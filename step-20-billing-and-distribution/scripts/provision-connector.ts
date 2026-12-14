import pg from "pg";
import { requireLocalDatabase, resolveScriptDatabaseUrl, type TargetMode } from "./env.ts";
import { testEndpoint } from "./neon-targets.ts";
import { verifyConnector, verifySession } from "./connector-policy.ts";
import path from "node:path";

export function parseProvisionArgs(argv: string[]) {
  const [flag, target, action] = argv;
  if (argv.length !== 3 || flag !== "--target" ||
      (target !== "dev" && target !== "test" && target !== "staging" && target !== "STEP20") ||
      (action !== "--create" && action !== "--rotate" && action !== "--verify")) {
    throw new Error("Specify --target dev|test|staging|STEP20 and exactly one of --verify, --create or --rotate.");
  }
  return { target, action } as const;
}

function ownerConnection(target: TargetMode): string {
  const dir = path.resolve(import.meta.dirname, "..");
  if (target === "test") {
    // The test database owner deliberately cannot administer branch roles.
    const raw = process.env.STEP20_TEST_BRANCH_OWNER_URL ?? "";
    const url = new URL(raw);
    if (url.protocol !== "postgresql:" || url.hostname !== testEndpoint ||
        url.username !== "neondb_owner" || !url.password || url.hash ||
        (url.port && url.port !== "5432") || url.pathname !== "/step20_test_shared" ||
        url.search !== "?sslmode=verify-full") throw new Error("Invalid test branch owner target.");
    return raw;
  }
  const raw = resolveScriptDatabaseUrl(dir, { script: "migrate", target });
  if (target === "dev") requireLocalDatabase(raw, "DATABASE_URL", "step20_dev");
  return raw;
}

export async function provision(argv: string[]) {
  const { target, action } = parseProvisionArgs(argv);
  const connectionString = ownerConnection(target);
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15000, query_timeout: 30000 });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query(action === "--verify" ? "BEGIN READ ONLY" : "BEGIN");
    await verifySession(client, target, connectionString, true);
    await client.query("SELECT pg_advisory_xact_lock(84729105)");
    if (action === "--create") {
      // No IF NOT EXISTS. A second create must never change an existing login.
      await client.query("CREATE ROLE stockroom_connector LOGIN NOINHERIT NOCREATEDB NOCREATEROLE");
    }
    await verifyConnector(client);
    if (action !== "--verify") {
      const password = process.env.STEP20_NEW_CONNECTOR_PASSWORD;
      if (!password || !/^[a-f0-9]{64,128}$/i.test(password)) {
        throw new Error("Supply a fresh random password privately.");
      }
      await client.query("SET LOCAL password_encryption = 'scram-sha-256'");
      await client.query("SELECT set_config('app.connector_password', $1, true)", [password]);
      await client.query(`DO $$
        BEGIN
          EXECUTE format('ALTER ROLE stockroom_connector PASSWORD %L',
                         current_setting('app.connector_password'));
        END $$`);
      await verifyConnector(client);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

if (import.meta.main) {
  try {
    await provision(process.argv.slice(2));
    console.log("Branch connector operation completed.");
  } catch {
    // Driver errors and PL/pgSQL context can include credential material.
    console.error("Connector operation refused. Check target, branch owner, role state, explicit action and private input.");
    process.exitCode = 1;
  }
}
