import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { redactConnectionStrings } from "../src/db/client.ts";
import {
  describeTargetSafely,
  resolveConnectorRolePassword,
  type TargetMode,
} from "./env.ts";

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
      if (value !== "dev" && value !== "test" && value !== "staging" && value !== "STEP19") {
        throw new Error(
          `Invalid --target "${value ?? ""}". Expected "dev", "test", "staging", or "STEP19".`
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
      `Unknown argument "${arg}". Supported flags: --target dev|test|staging|STEP19, --test, --through <prefix>, --dry-run.`
    );
  }

  return { target, dryRun, through };
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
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
    `Neon migration target [${targetLabel}]: ${safeTarget}${dryRun ? " [dry-run]" : ""}`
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
    await client.query("SELECT pg_advisory_lock($1)", [
      MIGRATION_ADVISORY_LOCK_ID,
    ]);
    lockHeld = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const appliedResult = await client.query<{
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
        if (filename === CONNECTOR_ROLE_MIGRATION) {
          resolveConnectorRolePassword(stepDir, {
            target: targetMode === "test" ? "test" : "dev",
          });
        }
        console.log(`pend  ${filename} (would apply)`);
        continue;
      }

      const connectorPassword =
        filename === CONNECTOR_ROLE_MIGRATION
          ? resolveConnectorRolePassword(stepDir, {
              target: targetMode,
            })
          : undefined;

      console.log(`apply ${filename}...`);
      await client.query("BEGIN");
      try {
        if (filename === CONNECTOR_ROLE_MIGRATION) {
          const existingRole = await client.query<{
            rolsuper: boolean;
            rolcanlogin: boolean;
            rolcreatedb: boolean;
            rolcreaterole: boolean;
            rolinherit: boolean;
            rolreplication: boolean;
            rolbypassrls: boolean;
          }>(
            `SELECT rolsuper, rolcanlogin, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls
             FROM pg_catalog.pg_roles
             WHERE rolname = 'stockroom_connector'`
          );

          if (existingRole.rows.length > 0) {
            const r = existingRole.rows[0]!;
            if (r.rolsuper) {
              throw new Error(
                "Existing role stockroom_connector unexpectedly has SUPERUSER."
              );
            }
            // PG 18 forbids non-superusers from passing NOSUPERUSER to ALTER ROLE even when already false.
            // Harden all non-superuser flags and apply only the schema/table GRANT statements from 0005.
            await client.query(
              `ALTER ROLE stockroom_connector
                 WITH LOGIN NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`
            );
            const grantSectionMatch = /\bREVOKE ALL ON SCHEMA\b[\s\S]*$/m.exec(sql);
            if (!grantSectionMatch) {
              throw new Error(
                `Could not locate GRANT/REVOKE section in ${CONNECTOR_ROLE_MIGRATION}.`
              );
            }
            await client.query(grantSectionMatch[0]);
          } else {
            await client.query(sql);
          }
        } else {
          await client.query(sql);
        }
        if (connectorPassword !== undefined) {
          await client.query(
            "SELECT set_config('app.connector_password', $1, true)",
            [connectorPassword]
          );
          await client.query(`
            DO $$
            BEGIN
              EXECUTE format(
                'ALTER ROLE stockroom_connector WITH LOGIN PASSWORD %L',
                current_setting('app.connector_password', true)
              );
            END
            $$;
          `);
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
    if (lockHeld) {
      await client
        .query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_ID])
        .catch(() => {});
    }
    await client.end().catch(() => {});
  }
}
