import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type TargetMode = "dev" | "test" | "staging" | "STEP20";
export type ScriptKind = "migrate" | "seed";

/**
 * Strip Neon's `-pooler` hostname suffix so pooled and direct endpoints for the
 * same Neon compute/branch compare identically.
 */
export function normalizeNeonHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/-pooler(?=\.)/, "");
}

export function requireLocalPostgres(raw: string, name: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Set ${name} to a loopback Postgres URL.`);
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      [...url.searchParams.keys()].some(key => key !== "sslmode") ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error(`${name} must use loopback Postgres for development mode.`);
  }
  return raw;
}

// On exFAT use a private NTFS directory outside the checkout. Never redirect fixture paths.
function privateFile(stepDir: string, file: string) {
  if (process.platform === "win32" && process.env.LOCALAPPDATA &&
      path.resolve(stepDir) === path.resolve(import.meta.dirname, "..")) {
    return path.join(process.env.LOCALAPPDATA, "Stockroom", "learn-mcp-step-20", file);
  }
  return path.join(stepDir, file);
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

import { testEndpoint, stagingEndpoint, productionEndpoint } from "./neon-targets.ts";
export const testDatabaseTargets = {
  TEST_DATABASE_URL: { database: "step20_test_shared", role: "step20_test_owner" },
  TEST_ENTERPRISE_DATABASE_URL: { database: "step20_test_enterprise", role: "step20_test_owner" },
  TEST_HYPERDRIVE_DATABASE_URL: { database: "step20_test_shared", role: "stockroom_connector" },
  TEST_HYPERDRIVE_ENTERPRISE_DATABASE_URL: { database: "step20_test_enterprise", role: "stockroom_connector" },
} as const;

export function resolveVerifiedTestUrls(stepDir: string) {
  const file = parseEnvFile(privateFile(stepDir, ".dev.vars.test"));
  return Object.fromEntries(
    Object.entries(testDatabaseTargets).map(([key, { database, role }]) => {
      const value = process.env[key]?.trim() || file[key]?.trim() || "";
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw new Error(`${key} must contain a valid Step 20 test database URL.`);
      }
      // Reject extra query parameters because pg can use them to override URL fields.
      const sslMode = parsed.searchParams.getAll("sslmode");
      if (!['postgres:', 'postgresql:'].includes(parsed.protocol) ||
          testEndpoint.endsWith(".invalid") || parsed.hostname !== testEndpoint || (parsed.port && parsed.port !== "5432") ||
          parsed.pathname !== `/${database}` || parsed.username !== role ||
          !parsed.password || parsed.hash || sslMode.length !== 1 || sslMode[0] !== "verify-full" ||
          [...parsed.searchParams.keys()].some((name) => name !== "sslmode")) {
        throw new Error(`${key} must use the verified Step 20 test compute, database, role, and sslmode=verify-full.`);
      }
      return [key, value];
    })
  ) as Record<keyof typeof testDatabaseTargets, string>;
}

function requireDeployedValue(stepDir: string, target: "staging" | "STEP20", name: string): string {
  const key = (target === "staging" ? "STAGING" : "STEP20") + "_" + name;
  const file = parseEnvFile(privateFile(stepDir, ".dev.vars.db"));
  const value = process.env[key]?.trim() || file[key]?.trim();
  if (!value) throw new Error(key + " is required in the environment or .dev.vars.db for --target " + target + ".");
  if (name.endsWith("DATABASE_URL")) {
    const enterprise = name === "ENTERPRISE_DATABASE_URL";
    const endpoint = target === "staging" ? stagingEndpoint : productionEndpoint;
    const url = new URL(value);
    const database = enterprise ? "neondb_enterprise" : "neondb";
    if (!["postgres:", "postgresql:"].includes(url.protocol) || endpoint.endsWith(".invalid") || url.hostname !== endpoint || !url.password || url.hash ||
        url.searchParams.getAll("sslmode").length !== 1 ||
        url.pathname !== `/${database}` || url.username !== "neondb_owner" ||
        (url.port && url.port !== "5432") || url.searchParams.get("sslmode") !== "verify-full" ||
        [...url.searchParams.keys()].some((parameter) => !["sslmode", "channel_binding"].includes(parameter))) {
      throw new Error(`${key} must target the verified Step 20 ${target} database and owner.`);
    }
  }
  return value;
}

export function requireLocalDatabase(raw: string, label: string, database: string): string {
  requireLocalPostgres(raw, label);
  const url = new URL(raw);
  if (url.pathname !== `/${database}` || [...url.searchParams.keys()].some((key) => key !== "sslmode")) {
    throw new Error(`${label} must target the local ${database} database.`);
  }
  return raw;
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
  if (options.target === "test") {
    return resolveVerifiedTestUrls(stepDir).TEST_DATABASE_URL;
  }
  if (options.target === "staging" || options.target === "STEP20") {
    return requireDeployedValue(stepDir, options.target, "DATABASE_URL");
  }
  const scriptOverride =
    options.script === "migrate"
      ? process.env.MIGRATE_DATABASE_URL?.trim()
      : process.env.SEED_DATABASE_URL?.trim();
  if (scriptOverride) {
    return requireLocalDatabase(scriptOverride, "Database override", "step20_dev");
  }

  const envUrl = process.env.DATABASE_URL?.trim();
  if (envUrl) {
    return requireLocalDatabase(envUrl, "DATABASE_URL", "step20_dev");
  }
  const devDbVars = parseEnvFile(privateFile(stepDir, ".dev.vars.db"));
  const fileDevUrl = devDbVars.DATABASE_URL?.trim();
  if (fileDevUrl) {
    return requireLocalDatabase(fileDevUrl, "DATABASE_URL", "step20_dev");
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
 * for the requested CLI target from git-ignored config.
 */
export function resolveAllMigrationTargets(
  stepDir: string,
  target: TargetMode
): NamedMigrationTarget[] {
  if (target === "test") {
    const urls = resolveVerifiedTestUrls(stepDir);
    return [
      { name: "test:shared", connectionString: urls.TEST_DATABASE_URL },
      { name: "test:enterprise", connectionString: urls.TEST_ENTERPRISE_DATABASE_URL },
    ];
  }
  const sharedUrl = resolveScriptDatabaseUrl(stepDir, {
    script: "migrate",
    target,
  });
  const targets: NamedMigrationTarget[] = [
    { name: `${target}:shared`, connectionString: sharedUrl },
  ];

  if (target === "staging" || target === "STEP20") {
    targets.push({
      name: target + ":enterprise",
      connectionString: requireDeployedValue(stepDir, target, "ENTERPRISE_DATABASE_URL"),
    });
  } else {
    const devDbVars = parseEnvFile(privateFile(stepDir, ".dev.vars.db"));
    const entDevUrl =
      process.env.ENTERPRISE_DATABASE_URL?.trim() ||
      devDbVars.ENTERPRISE_DATABASE_URL?.trim() ||
      "";
    if (!entDevUrl) {
      throw new Error(
        "ENTERPRISE_DATABASE_URL is not set in process.env or .dev.vars.db for --target dev."
      );
    }
    targets.push({
      name: "dev:enterprise",
      connectionString: requireLocalDatabase(entDevUrl, "ENTERPRISE_DATABASE_URL", "step20_dev_enterprise"),
    });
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
 * Refuses `--test-embedder` / `USE_TEST_EMBEDDER` when targeting the production `STEP20` branch.
 */
export function resolveWorkersAiCliConfig(
  stepDir: string,
  options?: { forceTestEmbedder?: boolean; target?: TargetMode; allowTestOnSTEP20?: boolean }
): WorkersAiCliConfig {
  const envTest = process.env.USE_TEST_EMBEDDER?.trim().toLowerCase();
  const aiVars = parseEnvFile(path.join(stepDir, ".dev.vars.ai"));
  const fileTest = aiVars.USE_TEST_EMBEDDER?.trim().toLowerCase();
  const truthy = new Set(["1", "true", "yes", "on"]);

  const wantsTestEmbedder =
    Boolean(options?.forceTestEmbedder) ||
    Boolean(envTest && truthy.has(envTest)) ||
    Boolean(fileTest && truthy.has(fileTest));

  if (wantsTestEmbedder && options?.target === "STEP20" && !options?.allowTestOnSTEP20) {
    throw new Error(
      "Refusing --test-embedder / USE_TEST_EMBEDDER when --target STEP20 is selected so fake vectors are never written to the production step-20 Neon branch. Configure WORKERS_AI_API_TOKEN in .dev.vars.ai instead."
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

  if (options.target === "staging" || options.target === "STEP20") {
    return validateConnectorPassword(requireDeployedValue(stepDir, options.target, "CONNECTOR_ROLE_PASSWORD"));
  }

  if (options.target === "test") {
    const envTestPass = process.env.TEST_CONNECTOR_ROLE_PASSWORD?.trim();
    if (envTestPass) {
      return validateConnectorPassword(envTestPass);
    }
    const testVars = parseEnvFile(privateFile(stepDir, ".dev.vars.test"));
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
  const devDbVars = parseEnvFile(privateFile(stepDir, ".dev.vars.db"));
  const filePass = devDbVars.CONNECTOR_ROLE_PASSWORD?.trim() ?? "";
  if (filePass) {
    return validateConnectorPassword(filePass);
  }
  throw new Error(
    "CONNECTOR_ROLE_PASSWORD is not set in process.env or .dev.vars.db (and MIGRATE_CONNECTOR_ROLE_PASSWORD is unset)."
  );
}
