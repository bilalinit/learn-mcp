import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { normalizeNeonHostname, parseEnvFile } from "./scripts/env.ts";

function parsePostgresUrl(raw: string, varName: string): URL {
  if (raw.length === 0) {
    throw new Error(
      `${varName} is required to run npm test. Put your Neon test branch URLs in .dev.vars.test (git-ignored) or process.env.${varName}.`
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${varName} must be a valid postgres:// or postgresql:// URL.`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`${varName} must use postgres:// or postgresql://.`);
  }
  return parsed;
}

function assertNotDevOrProdTarget(parsedTest: URL, devCandidate: string | undefined, sourceLabel: string): void {
  const trimmed = devCandidate?.trim();
  if (!trimmed) {
    return;
  }
  let parsedDev: URL;
  try {
    parsedDev = new URL(trimmed);
  } catch {
    return;
  }
  if (
    normalizeNeonHostname(parsedDev.hostname) ===
      normalizeNeonHostname(parsedTest.hostname) &&
    (parsedDev.port || "5432") === (parsedTest.port || "5432") &&
    parsedDev.pathname === parsedTest.pathname
  ) {
    throw new Error(
      `Refusing to run Vitest: test database URL points to the same Neon host/database as ${sourceLabel}. Use a separate Neon test branch.`
    );
  }
}

function resolveTestDatabases(stepDir: string): {
  testDatabaseUrl: string;
  testEnterpriseDatabaseUrl: string;
  testHyperdriveUrl: string;
  testHyperdriveEnterpriseUrl: string;
} {
  const testVars = parseEnvFile(path.join(stepDir, ".dev.vars.test"));
  const testDatabaseUrl =
    process.env.TEST_DATABASE_URL?.trim() ||
    testVars.TEST_DATABASE_URL?.trim() ||
    "";
  const testEnterpriseDatabaseUrl =
    process.env.TEST_ENTERPRISE_DATABASE_URL?.trim() ||
    testVars.TEST_ENTERPRISE_DATABASE_URL?.trim() ||
    "";
  const testHyperdriveUrl =
    process.env.TEST_HYPERDRIVE_DATABASE_URL?.trim() ||
    testVars.TEST_HYPERDRIVE_DATABASE_URL?.trim() ||
    "";
  const testHyperdriveEnterpriseUrl =
    process.env.TEST_HYPERDRIVE_ENTERPRISE_DATABASE_URL?.trim() ||
    testVars.TEST_HYPERDRIVE_ENTERPRISE_DATABASE_URL?.trim() ||
    "";

  const parsedOwner = parsePostgresUrl(testDatabaseUrl, "TEST_DATABASE_URL");
  const parsedOwnerEnt = parsePostgresUrl(
    testEnterpriseDatabaseUrl,
    "TEST_ENTERPRISE_DATABASE_URL"
  );
  const parsedHyperdrive = parsePostgresUrl(
    testHyperdriveUrl,
    "TEST_HYPERDRIVE_DATABASE_URL"
  );
  const parsedHyperdriveEnt = parsePostgresUrl(
    testHyperdriveEnterpriseUrl,
    "TEST_HYPERDRIVE_ENTERPRISE_DATABASE_URL"
  );

  const devDbVars = parseEnvFile(path.join(stepDir, ".dev.vars.db"));
  const devVars = parseEnvFile(path.join(stepDir, ".dev.vars"));
  const dotEnv = parseEnvFile(path.join(stepDir, ".env"));

  for (const parsed of [
    parsedOwner,
    parsedOwnerEnt,
    parsedHyperdrive,
    parsedHyperdriveEnt,
  ]) {
    assertNotDevOrProdTarget(parsed, devDbVars.DATABASE_URL, ".dev.vars.db DATABASE_URL");
    assertNotDevOrProdTarget(
      parsed,
      devDbVars.ENTERPRISE_DATABASE_URL,
      ".dev.vars.db ENTERPRISE_DATABASE_URL"
    );
    assertNotDevOrProdTarget(
      parsed,
      devDbVars.STEP16_DATABASE_URL,
      ".dev.vars.db STEP16_DATABASE_URL"
    );
    assertNotDevOrProdTarget(
      parsed,
      devDbVars.STEP16_ENTERPRISE_DATABASE_URL,
      ".dev.vars.db STEP16_ENTERPRISE_DATABASE_URL"
    );
    assertNotDevOrProdTarget(parsed, devVars.DATABASE_URL, ".dev.vars DATABASE_URL");
    assertNotDevOrProdTarget(
      parsed,
      dotEnv.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
      ".env CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE"
    );
    assertNotDevOrProdTarget(
      parsed,
      dotEnv.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE,
      ".env CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE"
    );
  }

  return {
    testDatabaseUrl,
    testEnterpriseDatabaseUrl,
    testHyperdriveUrl,
    testHyperdriveEnterpriseUrl,
  };
}

const PURE_UNIT_TEST_FILES = new Set([
  "test/embed-unit.test.ts",
  "test/queues-unit.test.ts",
  "test/skills-unit.test.ts",
  "test/widgets-unit.test.ts",
  "test/workflows-unit.test.ts",
  "test/tasks-unit.test.ts",
  "test/events-unit.test.ts",
  "test/security-unit.test.ts",
]);

function isPureUnitOnlyInvocation(): boolean {
  const fileArgs = process.argv.filter((arg) => /\.test\.[cm]?ts$/.test(arg));
  return (
    fileArgs.length > 0 &&
    fileArgs.every((arg) =>
      Array.from(PURE_UNIT_TEST_FILES).some((suffix) =>
        arg.replace(/\\/g, "/").endsWith(suffix)
      )
    )
  );
}

export default defineConfig(async () => {
  if (isPureUnitOnlyInvocation()) {
    const fileArgs = process.argv
      .filter((arg) => /\.test\.[cm]?ts$/.test(arg))
      .map((arg) => arg.replace(/\\/g, "/"));
    const matched = Array.from(PURE_UNIT_TEST_FILES).filter((suffix) =>
      fileArgs.some((arg) => arg.endsWith(suffix))
    );
    return {
      test: {
        include: matched,
      },
    };
  }

  const stepDir = import.meta.dirname;
  const migrations = await readD1Migrations(path.join(stepDir, "migrations"));
  const {
    testDatabaseUrl,
    testEnterpriseDatabaseUrl,
    testHyperdriveUrl,
    testHyperdriveEnterpriseUrl,
  } = resolveTestDatabases(stepDir);

  // @cloudflare/vitest-plugin calls Wrangler's applyHyperdriveEnvVars while parsing
  // wrangler.jsonc; bind the dedicated test-branch connector URLs here so Vitest
  // never falls back to .env (dev) or requires localConnectionString in wrangler.jsonc.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testHyperdriveUrl;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
    testHyperdriveEnterpriseUrl;

  return {
    test: {
      fileParallelism: false,
      testTimeout: 120_000,
      hookTimeout: 120_000,
    },
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        remoteBindings: false,
        miniflare: {
          hyperdrives: {
            HYPERDRIVE: testHyperdriveUrl,
            HYPERDRIVE_ENTERPRISE: testHyperdriveEnterpriseUrl,
          },
          bindings: {
            BETTER_AUTH_SECRET: "test-only-better-auth-secret-minimum-32-chars",
            REQUEST_STATE_SECRET:
              "test-only-request-state-secret-minimum-32-chars",
            BETTER_AUTH_URL: "http://localhost",
            USE_TEST_EMBEDDER: "1",
            TEST_DATABASE_URL: testDatabaseUrl,
            TEST_ENTERPRISE_DATABASE_URL: testEnterpriseDatabaseUrl,
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
