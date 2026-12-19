import path from "node:path";
import { Client } from "pg";
import { RUNTIME_CONNECTOR_ROLE } from "./connector-policy.ts";
import { resolvePostgresUrl, type TargetMode } from "./env.ts";

const stepDir = path.resolve(import.meta.dirname, "..");

function parseTargetArg(): TargetMode {
  const idx = process.argv.indexOf("--target");
  const raw = idx >= 0 ? process.argv[idx + 1] : "dev";
  if (raw === "dev" || raw === "test" || raw === "staging" || raw === "STEP21") {
    return raw;
  }
  throw new Error(`Invalid --target "${raw}". Expected dev, test, staging, or STEP21.`);
}

async function main() {
  const target = parseTargetArg();
  const password = process.env.STEP21_NEW_CONNECTOR_PASSWORD?.trim();
  if (!password || password.length < 24) {
    throw new Error(
      "STEP21_NEW_CONNECTOR_PASSWORD must be provided via process environment (>= 24 chars)."
    );
  }

  const connectionString = resolvePostgresUrl(stepDir, { target });
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    const exists = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM pg_roles WHERE rolname = $1`,
      [RUNTIME_CONNECTOR_ROLE]
    );
    const escaped = password.replaceAll("'", "''");
    if (Number(exists.rows[0]?.cnt ?? "0") === 0) {
      await client.query(
        `CREATE ROLE ${RUNTIME_CONNECTOR_ROLE} LOGIN PASSWORD '${escaped}' NOINHERIT`
      );
    } else {
      await client.query(
        `ALTER ROLE ${RUNTIME_CONNECTOR_ROLE} WITH LOGIN PASSWORD '${escaped}' NOINHERIT`
      );
    }
    // Never grant ALL TABLES/SEQUENCES here; migrations grant explicit per-table privileges.
    await client.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
    await client.query(`GRANT USAGE ON SCHEMA public TO ${RUNTIME_CONNECTOR_ROLE}`);
    await client.query("COMMIT");
    console.log(`[${target}] Provisioned least-privilege ${RUNTIME_CONNECTOR_ROLE} role (NOINHERIT).`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
