import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  requireLocalDatabase,
  resolvePostgresUrl,
} from "../scripts/env.ts";
import {
  neonProjectId,
  neonProjectName,
  productionBranch,
  productionEndpoint,
  stagingBranch,
  stagingEndpoint,
  testBranch,
  testEndpoint,
} from "../scripts/neon-targets.ts";

const stepDir = path.resolve(import.meta.dirname, "..");

describe("Step 21 environment & Neon target isolation", () => {
  it("targets learn-mcp-step-21 isolated branches and distinct endpoints", () => {
    expect(neonProjectId).toBe("little-breeze-48534060");
    expect(neonProjectName).toBe("learn-mcp-step-21");
    expect(testBranch).toBe("step-21-test");
    expect(stagingBranch).toBe("step-21-staging");
    expect(productionBranch).toBe("step-21");
    expect(new Set([testEndpoint, stagingEndpoint, productionEndpoint]).size).toBe(3);
  });

  it("enforces local-only Postgres URLs for development", () => {
    expect(
      requireLocalDatabase(
        "postgresql://neondb_owner:pw@127.0.0.1:5432/step21_dev",
        "DATABASE_URL",
        "step21_dev"
      )
    ).toContain("step21_dev");

    expect(() =>
      requireLocalDatabase(
        `postgresql://neondb_owner:pw@${productionEndpoint}/neondb`,
        "DATABASE_URL",
        "step21_dev"
      )
    ).toThrow(/local PostgreSQL host/i);

    expect(() =>
      requireLocalDatabase(
        "postgresql://neondb_owner:pw@127.0.0.1:5432/step20_dev",
        "DATABASE_URL",
        "step21_dev"
      )
    ).toThrow(/step21_dev/);
  });

  it("rejects mismatched branch endpoints in test and production target resolvers", () => {
    const prevTest = process.env.TEST_DATABASE_URL;
    const prevProd = process.env.STEP21_DATABASE_URL;
    try {
      process.env.TEST_DATABASE_URL = `postgresql://neondb_owner:pw@${productionEndpoint}/neondb?sslmode=verify-full`;
      expect(() => resolvePostgresUrl(stepDir, { target: "test" })).toThrow(
        /verified Step 21 test/i
      );

      process.env.STEP21_DATABASE_URL = `postgresql://neondb_owner:pw@${testEndpoint}/neondb?sslmode=verify-full`;
      expect(() => resolvePostgresUrl(stepDir, { target: "STEP21" })).toThrow(
        /verified Step 21 STEP21/i
      );
    } finally {
      if (prevTest === undefined) delete process.env.TEST_DATABASE_URL;
      else process.env.TEST_DATABASE_URL = prevTest;
      if (prevProd === undefined) delete process.env.STEP21_DATABASE_URL;
      else process.env.STEP21_DATABASE_URL = prevProd;
    }
  });
});
