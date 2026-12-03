import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type TargetMode = "dev" | "test";
export type ScriptKind = "migrate" | "seed";

/**
 * Strip Neon's `-pooler` hostname suffix so pooled and direct endpoints for the
 * same Neon compute/branch compare identically.
 */
export function normalizeNeonHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/-pooler(?=\.)/, "");
}

export function parseEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) {
    return {};
  }
  const values: Record<string, string> = {};
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    values[key] = val;
  }
  return values;
}

/**
 * Resolve the Neon Postgres connection string for CLI scripts with strict scoping:
 * 1. Script-specific override (`MIGRATE_DATABASE_URL` for migrate, `SEED_DATABASE_URL` for seed)
 *    takes top precedence when intentionally set for one-off targets (for example `step-05`).
 * 2. `--target test` (`--test`) resolves strictly from `TEST_DATABASE_URL` (env then `.dev.vars.test`),
 *    never falling back to `DATABASE_URL`.
 * 3. `--target dev` (or default) resolves strictly from `DATABASE_URL` (env then `.dev.vars`),
 *    never falling back to `TEST_DATABASE_URL`.
 */
export function resolveScriptDatabaseUrl(
  stepDir: string,
  options: { script: ScriptKind; target: TargetMode }
): string {
  const scriptOverride =
    options.script === "migrate"
      ? process.env.MIGRATE_DATABASE_URL?.trim()
      : process.env.SEED_DATABASE_URL?.trim();
  if (scriptOverride) {
    return scriptOverride;
  }

  if (options.target === "test") {
    const envTestUrl = process.env.TEST_DATABASE_URL?.trim();
    if (envTestUrl) {
      return envTestUrl;
    }
    const testVars = parseEnvFile(path.join(stepDir, ".dev.vars.test"));
    const fileTestUrl = testVars.TEST_DATABASE_URL?.trim();
    if (fileTestUrl) {
      return fileTestUrl;
    }
    throw new Error(
      "TEST_DATABASE_URL is not set in process.env or .dev.vars.test for --target test."
    );
  }

  const envUrl = process.env.DATABASE_URL?.trim();
  if (envUrl) {
    return envUrl;
  }
  const devVars = parseEnvFile(path.join(stepDir, ".dev.vars"));
  const fileDevUrl = devVars.DATABASE_URL?.trim();
  if (fileDevUrl) {
    return fileDevUrl;
  }
  const overrideName =
    options.script === "migrate" ? "MIGRATE_DATABASE_URL" : "SEED_DATABASE_URL";
  throw new Error(
    `DATABASE_URL is not set in process.env or .dev.vars (and ${overrideName} is unset).`
  );
}

export function describeTargetSafely(connectionString: string): string {
  const parsed = new URL(connectionString);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("Database URL must use postgres:// or postgresql://.");
  }
  const dbName = parsed.pathname.replace(/^\/+/, "") || "(default)";
  const sslMode = parsed.searchParams.get("sslmode") ?? "default";
  return `${parsed.hostname}/${dbName} (sslmode=${sslMode})`;
}
