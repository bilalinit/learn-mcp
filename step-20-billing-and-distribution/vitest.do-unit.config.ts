import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Lightweight Workers-runtime Vitest config for running UserState and
// TenantEvents Durable Object unit tests in CI without Neon credentials,
// .dev.vars*, or .env files.
export default defineConfig(async () => {
  const stepDir = import.meta.dirname;
  const migrations = await readD1Migrations(path.join(stepDir, "migrations"));
  const dummyPgUrl = "postgresql://unused:unused@127.0.0.1:5432/unused";

  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = dummyPgUrl;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
    dummyPgUrl;

  return {
    test: {
      include: [
        "test/enforcement-do-unit.test.ts",
        "test/company-usage-do-unit.test.ts",
        "test/durable-objects-unit.test.ts",
        "test/events-do-unit.test.ts",
        "test/security-do-unit.test.ts",
      ],
      testTimeout: 60_000,
      hookTimeout: 60_000,
    },
    plugins: [
      cloudflareTest({
        config: true,
        remoteBindings: false,
        miniflare: {
          hyperdrives: {
            HYPERDRIVE: dummyPgUrl,
            HYPERDRIVE_ENTERPRISE: dummyPgUrl,
          },
          bindings: {
            BETTER_AUTH_SECRET: "test-only-better-auth-secret-minimum-32-chars",
            REQUEST_STATE_SECRET:
              "test-only-request-state-secret-minimum-32-chars",
            BETTER_AUTH_URL: "http://localhost",
            USE_TEST_EMBEDDER: "1",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
