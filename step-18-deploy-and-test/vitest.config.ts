import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { normalizeNeonHostname, parseEnvFile } from "./scripts/env.ts";
import { PURE_UNIT_TEST_FILES } from "./test/pure-unit-files.ts";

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

  const testHost = "ep-shy-pond-amat3lmo.c-5.us-east-1.aws.neon.tech";
  for (const [url, database, role] of [
    [parsedOwner, "neondb", "neondb_owner"],
    [parsedOwnerEnt, "neondb_enterprise", "neondb_owner"],
    [parsedHyperdrive, "neondb", "stockroom_connector"],
    [parsedHyperdriveEnt, "neondb_enterprise", "stockroom_connector"],
  ] as const) {
    if (normalizeNeonHostname(url.hostname) !== testHost ||
        url.pathname !== "/" + database || url.username !== role) {
      throw new Error("Refusing to run Step 18 integration tests outside the dedicated learn-mcp-3 test branch, or with an unexpected database role.");
    }
  }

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
      devDbVars.STEP18_DATABASE_URL,
      ".dev.vars.db STEP18_DATABASE_URL"
    );
    assertNotDevOrProdTarget(
      parsed,
      devDbVars.STEP18_ENTERPRISE_DATABASE_URL,
      ".dev.vars.db STEP18_ENTERPRISE_DATABASE_URL"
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

  // Bind the dedicated test connector URLs so Vitest never uses the dev database.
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
        config: true,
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
