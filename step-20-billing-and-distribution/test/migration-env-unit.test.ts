import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConnectorRolePassword, resolveScriptDatabaseUrl, resolveVerifiedTestUrls, testDatabaseTargets } from "../scripts/env";
import { seedOrgFromDemo } from "../src/db/seed";
import { parseSeedArgs, verifyStagingSeedIdentity } from "../scripts/seed";
import { parseMigrationCliArgs } from "../scripts/migrate-core";

vi.mock("../scripts/neon-targets.ts", () => ({
  stagingBranch: "br-fixture-staging",
  stagingEndpoint: "fixture-staging.example",
  productionEndpoint: "fixture-production.example",
  testEndpoint: "fixture-test.example",
}));

describe("Step 20 migration connector credentials", () => {
  let directory: string;
  let varsFile: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "step20-migration-env-"));
    varsFile = path.join(directory, ".dev.vars.db");
    writeFileSync(varsFile, "CONNECTOR_ROLE_PASSWORD=local-fixture-value\n");
    vi.stubEnv("MIGRATE_CONNECTOR_ROLE_PASSWORD", undefined);
    vi.stubEnv("CONNECTOR_ROLE_PASSWORD", "local-env-fixture-value");
    vi.stubEnv("STAGING_CONNECTOR_ROLE_PASSWORD", undefined);
    vi.stubEnv("STEP20_CONNECTOR_ROLE_PASSWORD", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    unlinkSync(varsFile);
    rmdirSync(directory);
  });

  it.each([true, false])("scopes seed reads and inserts with normalizedOnly=%s", async (normalizedOnly) => {
    const query = vi.fn(async (sql: string, _values?: unknown[]) => ({
      rows: sql.includes("FROM public.categories") ? [{ category_id: "sample", name: "Sample", tax_rate: "0" }] : [],
      rowCount: 1,
    }));
    const client = { query } as unknown as Parameters<typeof seedOrgFromDemo>[0];
    const result = await seedOrgFromDemo(client, "fixture_target", normalizedOnly ? { normalizedOnly } : {});
    const calls = query.mock.calls;
    expect(calls.filter(([sql]) => sql.includes("set_config")).map(([, args]) => args?.[0]))
      .toEqual(["org_demo_stockroom", "fixture_target"]);
    expect(calls.some(([sql]) => sql.includes("staging.flat_sales"))).toBe(!normalizedOnly);
    const inserts = calls.filter(([sql]) => sql.startsWith("INSERT"));
    expect(inserts).toHaveLength(normalizedOnly ? 5 : 6);
    expect(inserts.every(([, args]) => args?.[0] === "fixture_target")).toBe(true);
    expect(result.stagingRowsInserted).toBe(normalizedOnly ? 0 : 1);
    expect(calls.at(-1)?.[0]).toBe("COMMIT");
  });

  it("requires an unambiguous company and never permits a production seed", () => {
    const args = ["--org-id", "synthetic-org"];
    expect(parseSeedArgs(args).target).toBe("dev");
    expect(parseSeedArgs([...args, "--test"]).target).toBe("test");
    expect(parseSeedArgs([...args, "--target", "staging"]).target).toBe("staging");
    for (const invalid of [
      ["--target", "staging"], [...args, "--target", "STEP20"],
      [...args, "--test", "--target", "staging"], [...args, "--org-id", "other"],
    ]) expect(() => parseSeedArgs(invalid)).toThrow();
  });

  it("checks the actual Neon staging branch, database and session role", () => {
    const identity = { branch: "br-fixture-staging", db: "neondb", actor: "neondb_owner", login: "neondb_owner" };
    expect(() => verifyStagingSeedIdentity(identity)).not.toThrow();
    for (const change of [{ branch: null }, { branch: "another" }, { db: "neondb_enterprise" },
      { actor: "stockroom_connector" }, { login: "other" }]) {
      expect(() => verifyStagingSeedIdentity({ ...identity, ...change })).toThrow("Seed refused");
    }
  });

  it("keeps staging seeds on the validated shared endpoint even with overrides", () => {
    const resolve = () => resolveScriptDatabaseUrl(directory, { script: "seed", target: "staging" });
    const host = "fixture-staging.example";
    const valid = "postgresql://neondb_owner:synthetic@" + host + "/neondb?sslmode=verify-full";
    vi.stubEnv("SEED_DATABASE_URL", "postgresql://localhost/ignore");
    vi.stubEnv("STAGING_DATABASE_URL", valid);
    expect(resolve()).toBe(valid);
    for (const invalid of ["", valid.replace(host, "fixture-production.example"),
      valid.replace("/neondb?", "/neondb_enterprise?"), valid.replace("verify-full", "require"),
      valid + "&host=other.example"]) {
      vi.stubEnv("STAGING_DATABASE_URL", invalid);
      expect(resolve).toThrow("STAGING_DATABASE_URL");
    }
  });

  it("rejects cross-environment migration endpoints", () => {
    const staging = "fixture-staging.example";
    const production = "fixture-production.example";
    for (const [target, key, host, other] of [
      ["staging", "STAGING_DATABASE_URL", staging, production],
      ["STEP20", "STEP20_DATABASE_URL", production, staging],
    ] as const) {
      const resolve = () => resolveScriptDatabaseUrl(directory, { target, script: "migrate" });
      const url = new URL("postgresql://neondb_owner:synthetic@" + host + "/neondb?sslmode=verify-full");
      vi.stubEnv(key, url.href);
      expect(resolve()).toBe(url.href);
      url.hostname = other;
      vi.stubEnv(key, url.href);
      expect(resolve).toThrow("must target the verified Step 20");
    }
  });

  it("refuses the local password for both deployed targets", () => {
    expect(() => resolveConnectorRolePassword(directory, { target: "staging" }))
      .toThrow("STAGING_CONNECTOR_ROLE_PASSWORD is required");
    expect(() => resolveConnectorRolePassword(directory, { target: "STEP20" }))
      .toThrow("STEP20_CONNECTOR_ROLE_PASSWORD is required");
    expect(resolveConnectorRolePassword(directory, { target: "dev" })).toBe("local-env-fixture-value");
  });

  it("uses the chosen target's setting or an explicit migration override", () => {
    const staging = parseMigrationCliArgs(["--target", "staging"]).target;
    vi.stubEnv("STAGING_CONNECTOR_ROLE_PASSWORD", "staging-fixture-value");
    writeFileSync(varsFile, "STEP20_CONNECTOR_ROLE_PASSWORD=production-fixture-value\n");
    expect(resolveConnectorRolePassword(directory, { target: staging })).toBe("staging-fixture-value");
    expect(resolveConnectorRolePassword(directory, { target: "STEP20" })).toBe("production-fixture-value");
    vi.stubEnv("MIGRATE_CONNECTOR_ROLE_PASSWORD", "explicit-fixture-value");
    expect(resolveConnectorRolePassword(directory, { target: staging })).toBe("explicit-fixture-value");
  });

  it("validates all four test targets before allowing a test migration or seed", () => {
    const host = "fixture-test.example";
    const urls = Object.entries(testDatabaseTargets).map(([key, { database, role }]) => {
      const value = `postgresql://${role}:synthetic-fixture@${host}/${database}?sslmode=verify-full`;
      vi.stubEnv(key, value);
      return value;
    });

    expect(Object.values(resolveVerifiedTestUrls(directory))).toEqual(urls);
    vi.stubEnv("MIGRATE_DATABASE_URL", "postgresql://owner@earlier-step.example/neondb");
    expect(resolveScriptDatabaseUrl(directory, { script: "migrate", target: "test" })).toBe(urls[0]);
    for (const incorrect of [
      urls[3].replace(host, "fixture-production.example"),
      urls[3].replace("step20_test_enterprise", "step20_test_shared"),
      urls[3].replace("stockroom_connector", "step20_test_owner"),
      `${urls[3]}&host=earlier-step.example`,
      "",
    ]) {
      vi.stubEnv("TEST_HYPERDRIVE_ENTERPRISE_DATABASE_URL", incorrect);
      expect(() => resolveScriptDatabaseUrl(directory, { script: "migrate", target: "test" }))
        .toThrow("TEST_HYPERDRIVE_ENTERPRISE_DATABASE_URL");
    }
  });
});
