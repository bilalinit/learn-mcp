import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { normalizeNeonHostname, parseEnvFile } from "./scripts/env.ts";

function resolveTestDatabaseUrl(stepDir: string): string {
  const fromEnv = process.env.TEST_DATABASE_URL?.trim();
  const fromTestFile = parseEnvFile(path.join(stepDir, ".dev.vars.test"))
    .TEST_DATABASE_URL?.trim();
  const testUrl = fromEnv || fromTestFile || "";

  if (testUrl.length === 0) {
    throw new Error(
      "TEST_DATABASE_URL is required to run npm test. Put your Neon test branch URL in .dev.vars.test (git-ignored) or process.env.TEST_DATABASE_URL."
    );
  }

  let parsedTest: URL;
  try {
    parsedTest = new URL(testUrl);
  } catch {
    throw new Error("TEST_DATABASE_URL must be a valid postgres:// or postgresql:// URL.");
  }
  if (parsedTest.protocol !== "postgres:" && parsedTest.protocol !== "postgresql:") {
    throw new Error("TEST_DATABASE_URL must use postgres:// or postgresql://.");
  }

  const devUrl = parseEnvFile(path.join(stepDir, ".dev.vars")).DATABASE_URL?.trim();
  if (devUrl) {
    try {
      const parsedDev = new URL(devUrl);
      if (
        normalizeNeonHostname(parsedDev.hostname) ===
          normalizeNeonHostname(parsedTest.hostname) &&
        (parsedDev.port || "5432") === (parsedTest.port || "5432") &&
        parsedDev.pathname === parsedTest.pathname
      ) {
        throw new Error(
          "Refusing to run Vitest: TEST_DATABASE_URL points to the same Neon host/database as .dev.vars DATABASE_URL. Use a separate Neon test branch."
        );
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Refusing to run Vitest")) {
        throw error;
      }
    }
  }

  return testUrl;
}

export default defineConfig(async () => {
  const stepDir = import.meta.dirname;
  const migrations = await readD1Migrations(path.join(stepDir, "migrations"));
  const testDatabaseUrl = resolveTestDatabaseUrl(stepDir);

  return {
    test: {
      fileParallelism: false,
      testTimeout: 45_000,
      hookTimeout: 45_000,
    },
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            BETTER_AUTH_SECRET: "test-only-better-auth-secret-minimum-32-chars",
            BETTER_AUTH_URL: "http://localhost",
            DATABASE_URL: testDatabaseUrl,
            TEST_DATABASE_URL: testDatabaseUrl,
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
