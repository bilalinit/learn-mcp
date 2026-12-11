import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConnectorRolePassword } from "../scripts/env";
import { parseMigrationCliArgs } from "../scripts/migrate-core";

describe("Step 18 migration connector credentials", () => {
  let directory: string;
  let varsFile: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "step18-migration-env-"));
    varsFile = path.join(directory, ".dev.vars.db");
    writeFileSync(varsFile, "CONNECTOR_ROLE_PASSWORD=local-fixture-value\n");
    vi.stubEnv("MIGRATE_CONNECTOR_ROLE_PASSWORD", undefined);
    vi.stubEnv("CONNECTOR_ROLE_PASSWORD", "local-env-fixture-value");
    vi.stubEnv("STAGING_CONNECTOR_ROLE_PASSWORD", undefined);
    vi.stubEnv("STEP18_CONNECTOR_ROLE_PASSWORD", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    unlinkSync(varsFile);
    rmdirSync(directory);
  });

  it("refuses the local password for both deployed targets", () => {
    expect(() => resolveConnectorRolePassword(directory, { target: "staging" }))
      .toThrow("STAGING_CONNECTOR_ROLE_PASSWORD is required");
    expect(() => resolveConnectorRolePassword(directory, { target: "STEP18" }))
      .toThrow("STEP18_CONNECTOR_ROLE_PASSWORD is required");
    expect(resolveConnectorRolePassword(directory, { target: "dev" })).toBe("local-env-fixture-value");
  });

  it("uses the chosen target's setting or an explicit migration override", () => {
    const staging = parseMigrationCliArgs(["--target", "staging"]).target;
    vi.stubEnv("STAGING_CONNECTOR_ROLE_PASSWORD", "staging-fixture-value");
    writeFileSync(varsFile, "STEP18_CONNECTOR_ROLE_PASSWORD=production-fixture-value\n");
    expect(resolveConnectorRolePassword(directory, { target: staging })).toBe("staging-fixture-value");
    expect(resolveConnectorRolePassword(directory, { target: "STEP18" })).toBe("production-fixture-value");
    vi.stubEnv("MIGRATE_CONNECTOR_ROLE_PASSWORD", "explicit-fixture-value");
    expect(resolveConnectorRolePassword(directory, { target: staging })).toBe("explicit-fixture-value");
  });
});
