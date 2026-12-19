import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migrationsDir = path.resolve(import.meta.dirname, "..", "migrations");

describe("Step 21 D1 authentication & business-role migrations", () => {
  it("keeps 0003_tenants.sql on shared Hyperdrive tier only", () => {
    const sql = readFileSync(path.join(migrationsDir, "0003_tenants.sql"), "utf8");
    expect(sql).toContain("'shared'");
    expect(sql).toContain("'HYPERDRIVE'");
    expect(sql).not.toContain("HYPERDRIVE_ENTERPRISE");
    expect(sql).not.toContain("'enterprise'");
  });

  it("defines all 5 business roles and 4 invitable roles in 0004_business_roles.sql", () => {
    const sql = readFileSync(path.join(migrationsDir, "0004_business_roles.sql"), "utf8");
    expect(sql).toContain("company_member_roles");
    expect(sql).toContain("invitation_business_roles");
    for (const role of [
      "'owner'",
      "'warehouse_supervisor'",
      "'warehouse_staff'",
      "'purchasing_officer'",
      "'administrator'",
    ]) {
      expect(sql).toContain(role);
    }
  });
});
