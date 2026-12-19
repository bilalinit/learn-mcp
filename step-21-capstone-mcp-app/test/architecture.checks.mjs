import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { check, sources } from "../scripts/check-boundaries.mjs";

const stepDir = resolve(import.meta.dirname, "..");

const negativeCases = [
  ["src/tools/example.ts", 'import { Client } from "pg";', "db-driver-import"],
  ["src/tools/example.ts", 'import { x } from "../../step-20-billing-and-distribution/src/index";', "cross-step-import"],
  ["src/tools/example.ts", 'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";', "legacy-mcp-sdk"],
  ["src/tools/example.ts", 'import { registerBilledTool } from "../billing/register";', "obsolete-billing-import"],
  ["src/tools/example.ts", "const x = normalizeCompanyRole(role);", "obsolete-step20-symbol"],
  ["src/tools/example.ts", "const y = env.HYPERDRIVE_ENTERPRISE;", "obsolete-step20-symbol"],
  ["src/tools/example.ts", "const s = env.REQUEST_STATE_SECRET;", "secret-outside-boundary"],
  ["src/tools/example.ts", "const id = env.USER_STATE.idFromName(userKey);", "durable-object-lookup"],
  ["src/tools/example.ts", "const cfg = { inputSchema: z.object({ orgId: z.string() }) };", "tool-tenant-input"],
  ["src/tools/example.ts", "console.error(connectionString, accessToken);", "sensitive-log"],
  ["src/db/example.ts", 'server.registerTool("sneaky", {}, fn);', "tool-registration-boundary"],
  ["widgets/src/example.tsx", "const x = window.openai;", "client-specific-api"],
  ["migrations/future.sql", "CREATE FUNCTION f() RETURNS int SECURITY DEFINER;", "privileged-sql"],
  ["migrations/future.sql", "ALTER ROLE stockroom_connector BYPASSRLS;", "privileged-sql"],
  ["migrations/future.sql", "ALTER TABLE items DISABLE ROW LEVEL SECURITY;", "privileged-sql"],
  ["src/events/delivery.ts", "export function fanOutEvent() { return JSON.stringify(outboxRowToOccurrence(row)); }", "unprojected-webhook-delivery"],
];

for (const [i, [file, code, rule]] of negativeCases.entries()) {
  test(`rejects ${rule} (#${i})`, () => {
    const errors = check(new Map([[file, code]]));
    assert.ok(
      errors.some((e) => e.startsWith(`[${rule}]`)),
      `Expected [${rule}] in errors: ${errors.join("; ")}`
    );
  });
}

test("accepts clean Stockroom Inventory module shapes", () => {
  const errors = check(
    new Map([
      ["src/db/example.ts", 'import { Client } from "pg"; export const x = Client;'],
      ["src/do/user-state-helpers.ts", "export function stub(ns, name) { return ns.idFromName(name); }"],
      ["src/tools/example.ts", "export const cfg = { inputSchema: z.object({ limit: z.number() }) }; server.registerTool('ok', cfg, fn);"],
      ["migrations/0001_init.sql", "ALTER TABLE public.items ENABLE ROW LEVEL SECURITY; ALTER TABLE public.items FORCE ROW LEVEL SECURITY;"],
    ])
  );
  assert.deepEqual(errors, []);
});

test("current Step 21 repository passes boundary checks cleanly", () => {
  const errors = check(sources(stepDir));
  assert.deepEqual(errors, []);
});

test("check-architecture.mjs exits 0 on current Step 21 codebase", () => {
  const res = spawnSync(process.execPath, [join(stepDir, "scripts/check-architecture.mjs")], {
    cwd: stepDir,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
});

test("temp directory helper cleans up reliably on Windows", () => {
  const dir = mkdtempSync(join(tmpdir(), "step21-arch-"));
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "sub", "ok.txt"), "ok");
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
