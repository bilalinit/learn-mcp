import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { applyMigrationsToDatabase } from "../scripts/migrate-core";
import { parseProvisionArgs, provision } from "../scripts/provision-connector";
import { testBranch, testEndpoint } from "../scripts/neon-targets";

const state = vi.hoisted(() => ({
  calls: [] as string[],
  ledger: new Map<string, Map<string, string>>(),
  role: { rolcanlogin: true } as Record<string, boolean> | null,
  grants: { ownership: true, permissions: true },
  admin: false,
  failGrant: false,
}));

// No network. Exercise the real runner and SQL files against scripted catalog responses.
vi.mock("pg", () => ({ default: { Client: class {
  db: string;
  constructor(options: { connectionString: string }) {
    this.db = new URL(options.connectionString).pathname.slice(1);
  }
  on() {}
  async connect() {}
  async end() {}
  async query(sql: string, params: string[] = []) {
    const text = sql.trim();
    state.calls.push(text);
    const history = state.ledger.get(this.db) ?? new Map<string, string>();
    if (text.includes("current_database() AS db")) {
      const actor = state.admin ? "neondb_owner" : "step20_test_owner";
      return { rows: [{ db: this.db, branch: testBranch, actor, login: actor, owner: "step20_test_owner" }] };
    }
    if (text.includes("to_regclass")) return { rows: [{ present: history.size > 0 }] };
    if (text.startsWith("SELECT filename")) return { rows: Array.from(history, ([filename, checksum]) => ({ filename, checksum })) };
    if (text.startsWith("SELECT rolcanlogin")) return { rows: state.role ? [state.role] : [] };
    if (text.startsWith("WITH expected")) return { rows: [state.grants] };
    if (text.startsWith("REVOKE ALL ON SCHEMA") && state.failGrant) throw new Error("grant failed");
    if (text.startsWith("INSERT INTO public.schema_migrations")) {
      history.set(params[0], params[1]);
      state.ledger.set(this.db, history);
    }
    if (text.startsWith("CREATE ROLE") && state.admin) {
      if (state.role) throw new Error("already exists");
      state.role = { rolcanlogin: true };
    }
    if (!state.admin && /(?:CREATE|ALTER) ROLE stockroom_connector/.test(text)) {
      throw new Error("No ADMIN OPTION");
    }
    return { rows: [] };
  }
} } }));

const stepDir = path.resolve(import.meta.dirname, "..");
const filename = "0005_connector_role.sql";
const sql = readFileSync(path.join(stepDir, "db/migrations", filename), "utf8");
const checksum = createHash("sha256").update(sql).digest("hex");
function run(database = "shared", dryRun = false) {
  return applyMigrationsToDatabase({
    stepDir, targetLabel: database, targetMode: "test", dryRun,
    connectionString: "postgresql://step20_test_owner@" + testEndpoint + "/step20_test_" + database + "?sslmode=verify-full",
  });
}

describe("Step 20 connector administration and migration separation", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    state.ledger.clear();
    state.calls.length = 0;
    state.role = { rolcanlogin: true };
    state.grants = { ownership: true, permissions: true };
    state.failGrant = state.admin = false;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("applies the original grant section and full checksum without ADMIN OPTION on both databases", async () => {
    for (const db of ["shared", "enterprise"]) {
      expect(await run(db)).toEqual({ appliedCount: 21, skippedCount: 0 });
      expect(state.ledger.get("step20_test_" + db)?.get(filename)).toBe(checksum);
      expect(await run(db)).toEqual({ appliedCount: 0, skippedCount: 21 });
    }
    expect(state.calls.filter(q => q === sql.slice(sql.indexOf("REVOKE ALL ON SCHEMA")).trim())).toHaveLength(2);
    expect(state.calls.join("\n")).not.toMatch(/connector_password|(?:ALTER|CREATE) ROLE stockroom_connector/);
    expect(state.calls.filter(q => q.startsWith("WITH expected"))).toHaveLength(2);
  });

  it("dry-runs a fresh database without DDL or ledger writes and detects missing provisioning", async () => {
    expect((await run("shared", true)).appliedCount).toBe(0);
    expect(state.calls).toContain("BEGIN READ ONLY");
    expect(state.calls.join("\n")).not.toMatch(/^(CREATE|ALTER|INSERT|GRANT|REVOKE)/m);
    state.role = null;
    await expect(run("shared", true)).rejects.toThrow("Missing stockroom_connector");
    await expect(run()).rejects.toThrow("Missing stockroom_connector");
    expect(state.ledger.size).toBe(0);
  });

  it.each(["rolsuper", "rolcreatedb", "rolcreaterole", "rolinherit", "rolreplication",
    "rolbypassrls", "unsafe_membership", "can_create", "settings", "rolcanlogin"])("rejects unsafe %s", async flag => {
    state.role = { rolcanlogin: true, [flag]: flag !== "rolcanlogin" };
    await expect(run()).rejects.toThrow("Unsafe stockroom_connector");
    expect(state.ledger.size).toBe(0);
  });

  it.each(["ownership", "permissions", "grant execution"] as const)("rolls back failed %s before recording 0005", async cause => {
    if (cause === "grant execution") state.failGrant = true;
    else state.grants[cause] = false;
    await expect(run()).rejects.toThrow(/ownership|grants|grant failed/);
    expect(state.ledger.get("step20_test_shared")?.size).toBe(4);
    expect(state.ledger.get("step20_test_shared")?.has(filename)).toBe(false);
    expect(state.calls.slice(-2)).toEqual(["ROLLBACK", "SELECT pg_advisory_unlock($1)"]);
    state.grants = { ownership: true, permissions: true };
    state.failGrant = false;
    expect((await run()).appliedCount).toBe(17);
  });

  it("rejects a changed recorded checksum in both modes", async () => {
    await run();
    state.ledger.get("step20_test_shared")!.set(filename, "wrong");
    for (const dry of [true, false]) await expect(run("shared", dry)).rejects.toThrow("Checksum mismatch");
  });

  it("requires explicit provisioning intent and never rotates on verify", async () => {
    for (const args of [[], ["--target","test"], ["--target","test","--create","--rotate"]]) {
      expect(() => parseProvisionArgs(args)).toThrow();
    }
    state.admin = true;
    vi.stubEnv("STEP20_TEST_BRANCH_OWNER_URL", "postgresql://neondb_owner:fixture@" + testEndpoint + "/step20_test_shared?sslmode=verify-full");
    await provision(["--target","test","--verify"]);
    expect(state.calls.join("\n")).not.toMatch(/PASSWORD|CREATE ROLE|ALTER ROLE/);
    vi.stubEnv("STEP20_NEW_CONNECTOR_PASSWORD", "a".repeat(64));
    await expect(provision(["--target","test","--create"])).rejects.toThrow("already exists");
    expect(state.calls.join("\n")).not.toContain("ALTER ROLE");
    state.role = null;
    await provision(["--target","test","--create"]);
    expect(state.calls.at(-1)).toBe("COMMIT");
    expect(state.calls.filter(q => q.includes("ALTER ROLE"))).toHaveLength(1);
    vi.stubEnv("STEP20_NEW_CONNECTOR_PASSWORD", "");
    await expect(provision(["--target","test","--rotate"])).rejects.toThrow("fresh random password");
    expect(state.calls.at(-1)).toBe("ROLLBACK");
  });
});
