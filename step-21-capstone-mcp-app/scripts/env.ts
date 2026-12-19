import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  productionEndpoint,
  stagingEndpoint,
  testEndpoint,
} from "./neon-targets.ts";

export type TargetMode = "dev" | "test" | "staging" | "STEP21";

export function parseEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) {
    return {};
  }
  const out: Record<string, string> = {};
  const text = readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function loadDevDbVars(stepDir: string): Record<string, string> {
  return parseEnvFile(path.join(stepDir, ".dev.vars.db"));
}

export function loadTestVars(stepDir: string): Record<string, string> {
  return parseEnvFile(path.join(stepDir, ".dev.vars.test"));
}

function isLocalPostgresHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]"
  );
}

export function requireLocalDatabase(
  url: string,
  label: string,
  expectedDatabase: string
): string {
  const trimmed = url.trim();
  if (!trimmed) {
    throw new Error(`${label} is missing for local development.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid PostgreSQL connection URL.`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`${label} must use postgres:// or postgresql://.`);
  }
  if (!isLocalPostgresHostname(parsed.hostname)) {
    throw new Error(
      `${label} must point at a local PostgreSQL host (localhost / 127.0.0.1), never a hosted Neon branch.`
    );
  }
  const dbName = parsed.pathname.replace(/^\/+/, "");
  if (dbName !== expectedDatabase) {
    throw new Error(
      `${label} must target local database "${expectedDatabase}" (got "${dbName}").`
    );
  }
  return trimmed;
}

const EXPECTED_TEST_URLS = {
  TEST_DATABASE_URL: { database: "neondb", role: "neondb_owner" },
  TEST_HYPERDRIVE_DATABASE_URL: {
    database: "neondb",
    role: "stockroom_connector",
  },
} as const;

export function resolveVerifiedTestUrls(stepDir: string): {
  TEST_DATABASE_URL: string;
  TEST_HYPERDRIVE_DATABASE_URL: string;
} {
  if (testEndpoint.startsWith("PENDING_")) {
    throw new Error(
      "Step 21 Neon test endpoint is still PENDING_STEP_21_TEST_ENDPOINT. Provision Stage 1C Neon project learn-mcp-step-21 before running database integration tests."
    );
  }

  const fileVars = loadTestVars(stepDir);
  const resolved = {} as {
    TEST_DATABASE_URL: string;
    TEST_HYPERDRIVE_DATABASE_URL: string;
  };

  for (const [key, expected] of Object.entries(EXPECTED_TEST_URLS) as Array<
    [keyof typeof EXPECTED_TEST_URLS, { database: string; role: string }]
  >) {
    const raw = (process.env[key] ?? fileVars[key] ?? "").trim();
    if (!raw) {
      throw new Error(`${key} must be set in .dev.vars.test or process.env.`);
    }
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`${key} must contain a valid Step 21 test database URL.`);
    }
    if (
      parsed.hostname !== testEndpoint ||
      parsed.pathname !== `/${expected.database}` ||
      parsed.username !== expected.role ||
      parsed.searchParams.get("sslmode") !== "verify-full"
    ) {
      throw new Error(
        `${key} must target the verified Step 21 test compute, database, role, and sslmode=verify-full.`
      );
    }
    resolved[key] = raw;
  }

  return resolved;
}

export function resolveHostedDatabaseUrl(
  stepDir: string,
  target: "staging" | "STEP21"
): string {
  const endpoint = target === "staging" ? stagingEndpoint : productionEndpoint;
  if (endpoint.startsWith("PENDING_")) {
    throw new Error(
      `Step 21 ${target} Neon endpoint is still pending Stage 1C provisioning.`
    );
  }
  const key = target === "staging" ? "STAGING_DATABASE_URL" : "STEP21_DATABASE_URL";
  const fileVars = loadDevDbVars(stepDir);
  const raw = (process.env[key] ?? fileVars[key] ?? "").trim();
  if (!raw) {
    throw new Error(`${key} is missing in .dev.vars.db or process.env.`);
  }
  const parsed = new URL(raw);
  if (
    parsed.hostname !== endpoint ||
    parsed.pathname !== "/neondb" ||
    parsed.username !== "neondb_owner" ||
    parsed.searchParams.get("sslmode") !== "verify-full"
  ) {
    throw new Error(`${key} must target the verified Step 21 ${target} database and owner.`);
  }
  return raw;
}

export function resolvePostgresUrl(
  stepDir: string,
  options: { target: TargetMode; explicitUrl?: string }
): string {
  if (options.target === "test") {
    return resolveVerifiedTestUrls(stepDir).TEST_DATABASE_URL;
  }
  if (options.target === "staging" || options.target === "STEP21") {
    return resolveHostedDatabaseUrl(stepDir, options.target);
  }
  const fileVars = loadDevDbVars(stepDir);
  const raw =
    options.explicitUrl?.trim() ||
    process.env.DATABASE_URL?.trim() ||
    fileVars.DATABASE_URL?.trim() ||
    "";
  return requireLocalDatabase(raw, "DATABASE_URL", "step21_dev");
}
