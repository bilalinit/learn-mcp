import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type TargetMode = "dev" | "test" | "STEP16";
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
 *    takes top precedence when intentionally set for one-off targets (for example `step-06`).
 * 2. `--target test` (`--test`) resolves strictly from `TEST_DATABASE_URL` (env then `.dev.vars.test`),
 *    never falling back to `DATABASE_URL`.
 * 3. `--target dev` (or default) resolves strictly from `DATABASE_URL` (env then `.dev.vars.db`),
 *    never falling back to `TEST_DATABASE_URL` or `.dev.vars`.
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

  if (options.target === "STEP16") {
    const envSTEP16 = process.env.STEP16_DATABASE_URL?.trim();
    if (envSTEP16) {
      return envSTEP16;
    }
    const devDbVars = parseEnvFile(path.join(stepDir, ".dev.vars.db"));
    const fileSTEP16 = devDbVars.STEP16_DATABASE_URL?.trim();
    if (fileSTEP16) {
      return fileSTEP16;
    }
    throw new Error(
      "STEP16_DATABASE_URL is not set in process.env or .dev.vars.db for --target STEP16."
    );
  }

  const envUrl = process.env.DATABASE_URL?.trim();
  if (envUrl) {
    return envUrl;
  }
  const devDbVars = parseEnvFile(path.join(stepDir, ".dev.vars.db"));
  const fileDevUrl = devDbVars.DATABASE_URL?.trim();
  if (fileDevUrl) {
    return fileDevUrl;
  }
  const overrideName =
    options.script === "migrate" ? "MIGRATE_DATABASE_URL" : "SEED_DATABASE_URL";
  throw new Error(
    `DATABASE_URL is not set in process.env or .dev.vars.db (and ${overrideName} is unset).`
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

export interface NamedMigrationTarget {
  name: string;
  connectionString: string;
}

/**
 * Resolve every tenant Postgres database (shared + dedicated enterprise databases)
 * for the requested CLI target (`dev`, `test`, or `STEP16`) strictly from git-ignored config.
 */
export function resolveAllMigrationTargets(
  stepDir: string,
  target: TargetMode
): NamedMigrationTarget[] {
  const sharedUrl = resolveScriptDatabaseUrl(stepDir, {
    script: "migrate",
    target,
  });
  const targets: NamedMigrationTarget[] = [
    { name: `${target}:shared`, connectionString: sharedUrl },
  ];

  if (target === "test") {
    const testVars = parseEnvFile(path.join(stepDir, ".dev.vars.test"));
    const entTestUrl =
      process.env.TEST_ENTERPRISE_DATABASE_URL?.trim() ||
      testVars.TEST_ENTERPRISE_DATABASE_URL?.trim() ||
      "";
    if (!entTestUrl) {
      throw new Error(
        "TEST_ENTERPRISE_DATABASE_URL is not set in process.env or .dev.vars.test for --target test."
      );
    }
    targets.push({ name: "test:enterprise", connectionString: entTestUrl });
  } else if (target === "STEP16") {
    const devDbVars = parseEnvFile(path.join(stepDir, ".dev.vars.db"));
    const entSTEP16Url =
      process.env.STEP16_ENTERPRISE_DATABASE_URL?.trim() ||
      devDbVars.STEP16_ENTERPRISE_DATABASE_URL?.trim() ||
      "";
    if (!entSTEP16Url) {
      throw new Error(
        "STEP16_ENTERPRISE_DATABASE_URL is not set in process.env or .dev.vars.db for --target STEP16."
      );
    }
    targets.push({ name: "STEP16:enterprise", connectionString: entSTEP16Url });
  } else {
    const devDbVars = parseEnvFile(path.join(stepDir, ".dev.vars.db"));
    const entDevUrl =
      process.env.ENTERPRISE_DATABASE_URL?.trim() ||
      devDbVars.ENTERPRISE_DATABASE_URL?.trim() ||
      "";
    if (!entDevUrl) {
      throw new Error(
        "ENTERPRISE_DATABASE_URL is not set in process.env or .dev.vars.db for --target dev."
      );
    }
    targets.push({ name: "dev:enterprise", connectionString: entDevUrl });
  }

  return targets;
}

export interface WorkersAiCliConfig {
  useTestEmbedder: boolean;
  apiToken?: string;
  accountId?: string;
}

/**
 * Resolve Workers AI embedding configuration for local CLI scripts strictly from
 * `.dev.vars.ai` / `WORKERS_AI_API_TOKEN` (never `CLOUDFLARE_API_TOKEN`) or `USE_TEST_EMBEDDER`.
 * Refuses `--test-embedder` / `USE_TEST_EMBEDDER` when targeting the production `STEP16` branch.
 */
export function resolveWorkersAiCliConfig(
  stepDir: string,
  options?: { forceTestEmbedder?: boolean; target?: TargetMode; allowTestOnSTEP16?: boolean }
): WorkersAiCliConfig {
  const envTest = process.env.USE_TEST_EMBEDDER?.trim().toLowerCase();
  const aiVars = parseEnvFile(path.join(stepDir, ".dev.vars.ai"));
  const fileTest = aiVars.USE_TEST_EMBEDDER?.trim().toLowerCase();
  const truthy = new Set(["1", "true", "yes", "on"]);

  const wantsTestEmbedder =
    Boolean(options?.forceTestEmbedder) ||
    Boolean(envTest && truthy.has(envTest)) ||
    Boolean(fileTest && truthy.has(fileTest));

  if (wantsTestEmbedder && options?.target === "STEP16" && !options?.allowTestOnSTEP16) {
    throw new Error(
      "Refusing --test-embedder / USE_TEST_EMBEDDER when --target STEP16 is selected so fake vectors are never written to the production step-16 Neon branch. Configure WORKERS_AI_API_TOKEN in .dev.vars.ai instead."
    );
  }

  if (wantsTestEmbedder) {
    return { useTestEmbedder: true };
  }

  const apiToken =
    process.env.WORKERS_AI_API_TOKEN?.trim() ||
    aiVars.WORKERS_AI_API_TOKEN?.trim() ||
    "";
  const accountId =
    process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ||
    aiVars.CLOUDFLARE_ACCOUNT_ID?.trim() ||
    "";

  if (!apiToken || !accountId) {
    throw new Error(
      "WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are not set in process.env or .dev.vars.ai. Add WORKERS_AI_API_TOKEN to .dev.vars.ai (never CLOUDFLARE_API_TOKEN) or pass --test-embedder / USE_TEST_EMBEDDER=1."
    );
  }

  return {
    useTestEmbedder: false,
    apiToken,
    accountId,
  };
}

const MIN_CONNECTOR_PASSWORD_LENGTH = 16;

function validateConnectorPassword(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_CONNECTOR_PASSWORD_LENGTH) {
    throw new Error(
      `CONNECTOR_ROLE_PASSWORD must be at least ${MIN_CONNECTOR_PASSWORD_LENGTH} characters.`
    );
  }
  if (/^(replace|change|your|placeholder|example)/i.test(trimmed)) {
    throw new Error(
      "CONNECTOR_ROLE_PASSWORD cannot use a placeholder value. Generate a strong random password."
    );
  }
  return trimmed;
}

/**
 * Resolve the least-privilege Postgres connector role password strictly from
 * git-ignored target config or explicit migration override (never from SQL files).
 */
export function resolveConnectorRolePassword(
  stepDir: string,
  options: { target: TargetMode }
): string {
  const migrateOverride = process.env.MIGRATE_CONNECTOR_ROLE_PASSWORD?.trim();
  if (migrateOverride) {
    return validateConnectorPassword(migrateOverride);
  }

  if (options.target === "test") {
    const envTestPass = process.env.TEST_CONNECTOR_ROLE_PASSWORD?.trim();
    if (envTestPass) {
      return validateConnectorPassword(envTestPass);
    }
    const testVars = parseEnvFile(path.join(stepDir, ".dev.vars.test"));
    const filePass =
      testVars.CONNECTOR_ROLE_PASSWORD?.trim() ??
      testVars.TEST_CONNECTOR_ROLE_PASSWORD?.trim() ??
      "";
    if (filePass) {
      return validateConnectorPassword(filePass);
    }
    throw new Error(
      "CONNECTOR_ROLE_PASSWORD is not set in process.env or .dev.vars.test for --target test."
    );
  }

  const envDevPass = process.env.CONNECTOR_ROLE_PASSWORD?.trim();
  if (envDevPass) {
    return validateConnectorPassword(envDevPass);
  }
  const devDbVars = parseEnvFile(path.join(stepDir, ".dev.vars.db"));
  const filePass = devDbVars.CONNECTOR_ROLE_PASSWORD?.trim() ?? "";
  if (filePass) {
    return validateConnectorPassword(filePass);
  }
  throw new Error(
    "CONNECTOR_ROLE_PASSWORD is not set in process.env or .dev.vars.db (and MIGRATE_CONNECTOR_ROLE_PASSWORD is unset)."
  );
}
