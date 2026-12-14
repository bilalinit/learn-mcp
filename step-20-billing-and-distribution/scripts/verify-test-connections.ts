import { testBranch } from "./neon-targets.ts";
import pg from "pg";
import path from "node:path";
import { resolveVerifiedTestUrls, testDatabaseTargets } from "./env.ts";

export async function verifyTestConnections(stepDir: string): Promise<void> {
  // Validate every destination before opening the first connection.
  const urls = resolveVerifiedTestUrls(stepDir);
  for (const key of Object.keys(testDatabaseTargets) as (keyof typeof testDatabaseTargets)[]) {
    const expected = testDatabaseTargets[key];
    const client = new pg.Client({ connectionString: urls[key], connectionTimeoutMillis: 15_000 });
    try {
      await client.connect();
      await client.query("BEGIN READ ONLY");
      const result = await client.query<{ branch: string; database: string; role: string; elevated: boolean }>(`
        SELECT current_setting('neon.branch_id', true) AS branch, current_database() AS database, current_user AS role,
               (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb) AS elevated
        FROM pg_catalog.pg_roles WHERE rolname = current_user
      `);
      await client.query("ROLLBACK");
      const identity = result.rows[0];
      if (identity?.branch !== testBranch || identity.database !== expected.database || identity.role !== expected.role ||
          (expected.role === "stockroom_connector" && identity.elevated)) {
        throw new Error("Unexpected connection identity or connector privileges.");
      }
    } catch {
      throw new Error(`${key} did not connect to the verified Step 20 test database with the required role.`);
    } finally {
      await client.end();
    }
  }
}

if (import.meta.main) {
  try {
    await verifyTestConnections(path.resolve(import.meta.dirname, ".."));
    console.log("Verified all four Step 20 test connections.");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Step 20 test database verification failed.");
    process.exitCode = 1;
  }
}
