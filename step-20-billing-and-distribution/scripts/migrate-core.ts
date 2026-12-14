import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { redactConnectionStrings } from "../src/db/client.ts";
import {
  describeTargetSafely,
  type TargetMode,
} from "./env.ts";

import { verifyConnector, verifyConnectorGrants, verifySession } from "./connector-policy.ts";

const { Client } = pg;

// Fixed advisory lock key so concurrent migration runs serialize safely on Postgres.
const MIGRATION_ADVISORY_LOCK_ID = 84729105;
const CONNECTOR_ROLE_MIGRATION = "0005_connector_role.sql";

export interface MigrationCliOptions {
  target: TargetMode;
  dryRun: boolean;
  through?: string;
}

export function parseMigrationCliArgs(argv: string[]): MigrationCliOptions {
  let target: TargetMode = "dev";
  let dryRun = false;
  let through: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--target") {
      const value = argv[i + 1];
      if (value !== "dev" && value !== "test" && value !== "staging" && value !== "STEP20") {
        throw new Error(
          `Invalid --target "${value ?? ""}". Expected "dev", "test", "staging", or "STEP20".`
        );
      }
      target = value;
      i += 1;
      continue;
    }
    if (arg === "--test") {
      target = "test";
      continue;
    }
    if (arg === "--through") {
      const value = argv[i + 1]?.trim();
      if (!value) {
        throw new Error(
          "--through requires a migration filename or prefix (for example 0005)."
        );
      }
      through = value;
      i += 1;
      continue;
    }
    throw new Error(
      `Unknown argument "${arg}". Supported flags: --target dev|test|staging|STEP20, --test, --through <prefix>, --dry-run.`
    );
  }

  return { target, dryRun, through };
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function grantSection(sql: string, normalizedLfChecksum: string) {
  // 0005 combines cluster administration and per-database grants.
  // Fail closed if the immutable migration or its boundary changes.
  const marker = "REVOKE ALL ON SCHEMA public, staging FROM stockroom_connector;";
  const start = sql.indexOf(marker);
  if (start < 0 || start !== sql.lastIndexOf(marker) ||
      normalizedLfChecksum !== "2efbf85b62e9d8d13534353fb0032e9e9c392f49c952aef647924c6924cc0c3f") {
    throw new Error("Unexpected 0005 migration source. Review the branch and database boundary.");
  }
  return sql.slice(start);
}

/**
 * Apply all numbered SQL migrations in `db/migrations/` to one Postgres database
 * using an advisory lock and checksum verification.
 */
export async function applyMigrationsToDatabase(params: {
  stepDir: string;
  targetLabel: string;
  connectionString: string;
  targetMode: TargetMode;
  dryRun: boolean;
  through?: string;
}): Promise<{ appliedCount: number; skippedCount: number }> {
  const { stepDir, targetLabel, connectionString, targetMode, dryRun, through } =
    params;
  const migrationsDir = path.join(stepDir, "db", "migrations");
  const safeTarget = describeTargetSafely(connectionString);

  console.log(
    `PostgreSQL migration target [${targetLabel}]: ${safeTarget}${dryRun ? " [dry-run]" : ""}`
  );

  if (!existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  const allMigrationFiles = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b, "en"));

  let migrationFiles = allMigrationFiles;
  if (through) {
    const matchIndex = allMigrationFiles.findIndex(
      (name) => name === through || name.startsWith(through)
    );
    if (matchIndex === -1) {
      throw new Error(
        `No migration matched --through "${through}" in db/migrations/.`
      );
    }
    migrationFiles = allMigrationFiles.slice(0, matchIndex + 1);
  }

  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 15_000,
    query_timeout: 30_000,
  });

  client.on("error", (err: Error) => {
    console.error(
      "Postgres migration client error:",
      redactConnectionStrings(err.message)
    );
  });

  let lockHeld = false;

  try {
    await client.connect();
    if (dryRun) await client.query("BEGIN READ ONLY");
    await verifySession(client, targetMode, connectionString);
    await client.query("SELECT pg_advisory_lock($1)", [
      MIGRATION_ADVISORY_LOCK_ID,
    ]);
    lockHeld = true;

    if (migrationFiles.includes(CONNECTOR_ROLE_MIGRATION)) await verifyConnector(client);
    if (!dryRun) await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const hasHistory = !dryRun || (await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present")).rows[0]?.present;
    const appliedResult = !hasHistory ? { rows: [] } : await client.query<{
      filename: string;
      checksum: string;
    }>(
      "SELECT filename, checksum FROM public.schema_migrations ORDER BY filename ASC"
    );
    const appliedByFile = new Map(
      appliedResult.rows.map((row) => [row.filename, row.checksum])
    );

    if (migrationFiles.length === 0) {
      console.log(
        "No .sql migration files found in db/migrations/. schema_migrations table is ready."
      );
      return { appliedCount: 0, skippedCount: 0 };
    }

    let appliedCount = 0;
    let skippedCount = 0;

    for (const filename of migrationFiles) {
      const sqlPath = path.join(migrationsDir, filename);
      const sql = readFileSync(sqlPath, "utf8");
      const checksum = sha256Hex(sql);
      const normalizedLfChecksum = sha256Hex(sql.replace(/\r\n/g, "\n"));
      const grants = filename === CONNECTOR_ROLE_MIGRATION ? grantSection(sql, normalizedLfChecksum) : undefined;
      const recordedChecksum = appliedByFile.get(filename);

      if (recordedChecksum !== undefined) {
        if (
          recordedChecksum !== checksum &&
          recordedChecksum !== normalizedLfChecksum
        ) {
          throw new Error(
            `Checksum mismatch for already-applied migration "${filename}". Never edit applied migrations; add a new numbered migration instead.`
          );
        }
        console.log(`skip  ${filename} (already applied)`);
        skippedCount += 1;
        continue;
      }

      if (dryRun) {
        console.log(`pend  ${filename} (would apply, postconditions checked on execution)`);
        continue;
      }

      console.log(`apply ${filename}...`);
      await client.query("BEGIN");
      try {
        if (grants !== undefined) {
          await verifyConnector(client);
          await client.query(grants);
          await verifyConnectorGrants(client);
          await verifyConnector(client);
        } else {
          await client.query(sql);
        }
        await client.query(
          "INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)",
          [filename, checksum]
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
      appliedCount += 1;
      console.log(`done  ${filename}`);
    }

    console.log(
      `Migrations complete [${targetLabel}]: ${appliedCount} applied, ${skippedCount} skipped.`
    );
    return { appliedCount, skippedCount };
  } finally {
    if (dryRun) await client.query("ROLLBACK").catch(() => {});
    if (lockHeld) {
      await client
        .query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_ID])
        .catch(() => {});
    }
    await client.end().catch(() => {});
  }
}
