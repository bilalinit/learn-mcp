import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { resolveVerifiedTestUrls } from "./scripts/env.ts";
import { PURE_UNIT_TEST_FILES } from "./test/pure-unit-files.ts";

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
    TEST_DATABASE_URL: testDatabaseUrl,
    TEST_HYPERDRIVE_DATABASE_URL: testHyperdriveUrl,
  } = resolveVerifiedTestUrls(stepDir);

  // Bind the dedicated test connector URL so Vitest never uses the dev database.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
    testHyperdriveUrl;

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
          },
          bindings: {
            BETTER_AUTH_SECRET: "test-only-better-auth-secret-minimum-32-chars",
            REQUEST_STATE_SECRET:
              "test-only-request-state-secret-minimum-32-chars",
            BETTER_AUTH_URL: "http://localhost",
            TEST_DATABASE_URL: testDatabaseUrl,
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
