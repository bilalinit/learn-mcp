import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { INFRA_MIGRATION_CEILING } from "./connector-policy.ts";
import { resolvePostgresUrl, type TargetMode } from "./env.ts";

const stepDir = path.resolve(import.meta.dirname, "..");
const migrationsDir = path.join(stepDir, "db", "migrations");

function parseTargetArg(): TargetMode {
  const idx = process.argv.indexOf("--target");
  const raw = idx >= 0 ? process.argv[idx + 1] : "dev";
  if (raw === "dev" || raw === "test" || raw === "staging" || raw === "STEP21") {
    return raw;
  }
  throw new Error(`Invalid --target "${raw}". Expected dev, test, staging, or STEP21.`);
}

function parseMaxMigrationArg(target: TargetMode): string | null {
  const idx = process.argv.indexOf("--max-migration");
  const explicit = idx >= 0 ? (process.argv[idx + 1] ?? null) : null;
  if (target === "staging" || target === "STEP21") {
    // Stage 2A safety ceiling: hosted staging/production may not apply 0003+ yet.
    const allowBusiness = process.argv.includes("--allow-business-migrations");
    if (!allowBusiness) {
      return explicit && explicit < INFRA_MIGRATION_CEILING
        ? explicit
        : INFRA_MIGRATION_CEILING;
    }
  }
  return explicit;
}

async function main() {
  const target = parseTargetArg();
  const maxMigration = parseMaxMigrationArg(target);
  const connectionString = resolvePostgresUrl(stepDir, { target });
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .filter((f) => maxMigration === null || f.slice(0, 4) <= maxMigration)
    .sort();

  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        id TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    for (const file of files) {
      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      const checksum = createHash("sha256").update(sql, "utf8").digest("hex");

      const existing = await client.query<{ checksum: string }>(
        `SELECT checksum FROM public.schema_migrations WHERE id = $1`,
        [file]
      );
      if (existing.rows[0]) {
        if (existing.rows[0].checksum !== checksum) {
          throw new Error(
            `Checksum mismatch for already-applied migration "${file}" on target "${target}".`
          );
        }
        console.log(`[${target}] Skipping already-applied migration: ${file}`);
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          `INSERT INTO public.schema_migrations (id, checksum) VALUES ($1, $2)`,
          [file, checksum]
        );
        await client.query("COMMIT");
        console.log(`[${target}] Applied migration: ${file}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
