import { describe, expect, it, vi } from "vitest";
import { verifyHostedBindings, checkedWorkerConfig, createWorkerConfig } from "../cloudflare.config";
import { requireLocalPostgres, requireLocalDatabase, resolveVerifiedTestUrls, resolveScriptDatabaseUrl } from "../scripts/env";
import { queueNames } from "../src/deployment";

vi.mock("../src/index.ts", () => ({}));

describe("Step 20 Cloudflare modes", () => {
  const development = createWorkerConfig("development");
  const staging = createWorkerConfig("staging");
  const production = createWorkerConfig("production");

  it("keeps resources and rate-limit namespaces distinct in Account #4", () => {
    const configurations = [development, staging, production];
    const resourceIds = configurations.flatMap(({ accountId, worker }) => {
      expect(accountId).toBe("a8998e63c401b05224220e400983cd59");
      return [worker.name, worker.env.DB.id, worker.env.TENANT_SETTINGS.id,
        worker.env.HYPERDRIVE.id, worker.env.HYPERDRIVE_ENTERPRISE.id,
        worker.env.AUTH_RATE_LIMIT.namespace, worker.env.MCP_RATE_LIMIT.namespace,
        worker.env.SALES_REPORT_WORKFLOW.name];
    });
    expect(new Set(resourceIds).size).toBe(resourceIds.length);
    expect([staging.worker.env.AUTH_RATE_LIMIT.namespace, staging.worker.env.MCP_RATE_LIMIT.namespace])
      .toEqual(["20021", "20022"]);
    expect([production.worker.env.AUTH_RATE_LIMIT.namespace, production.worker.env.MCP_RATE_LIMIT.namespace])
      .toEqual(["20001", "20002"]);
  });

  it("wires each Worker to its own queues, Workflow and Durable Objects", () => {
    for (const { worker } of [development, staging, production]) {
      const queues = queueNames(worker.name);
      expect(worker.env.WORKER_NAME).toMatchObject({ value: worker.name });
      expect(worker.triggers.map((trigger) => trigger.name)).toEqual(Object.values(queues));
      expect(worker.triggers[0].deadLetterQueue).toBe(queues.orderImportsDlq);
      expect(worker.triggers[2].deadLetterQueue).toBe(queues.eventsDlq);
      expect(worker.env.ORDER_IMPORTS_QUEUE.name).toBe(queues.orderImports);
      expect(worker.env.EVENTS_QUEUE.name).toBe(queues.events);
      expect(worker.env.SALES_REPORT_WORKFLOW.name).toBe(worker.name + "-sales-report");
      for (const binding of [worker.env.COMPANY_USAGE, worker.env.USER_STATE, worker.env.TENANT_EVENTS, worker.env.SALES_REPORT_WORKFLOW]) {
        expect(binding.worker).toMatchObject({ name: worker.name });
      }
    }
  });

  it("selects the exact OAuth origin and keeps the deterministic embedder local", () => {
    expect(development.worker.env.BETTER_AUTH_URL).toMatchObject({ value: "http://localhost:8787" });
    expect(staging.worker.env.BETTER_AUTH_URL).toMatchObject({
      value: "https://learn-mcp-step-20-staging.bilalsaeedwork4.workers.dev",
    });
    expect(production.worker.env.BETTER_AUTH_URL).toMatchObject({
      value: "https://learn-mcp-step-20.bilalsaeedwork4.workers.dev",
    });
    expect(development.worker.workersDev).toBe(false);
    expect(development.worker.env.USE_TEST_EMBEDDER).toBeDefined();
    for (const { worker } of [staging, production]) {
      expect(worker.workersDev).toBe(true);
      expect(worker.previewUrls).toBe(false);
      expect(worker.env.USE_TEST_EMBEDDER).toBeUndefined();
    }
    expect(createWorkerConfig("test").worker.name).toBe(development.worker.name);
    expect(() => createWorkerConfig("prod")).toThrow("Unsupported Step 20 Cloudflare mode");
  });

  it("pins both database routes to the correct hosted environments", () => {
    expect([staging, production].map(({ worker: { env } }) =>
      [env.HYPERDRIVE.id, env.HYPERDRIVE_ENTERPRISE.id])).toEqual([
      ["92bd1f58790949e3b71b1126b558a8ef", "a99954eaab2a465b934fca87c7581d5c"],
      ["57dac5b869e6497ab4d975920d61990a", "a9e9d8a71c974009afaf71bbe9e52c1c"],
    ]);
  });

  it("rejects a remote Hyperdrive connection in development before opening it", () => {
    const local = "postgresql://stockroom_connector@127.0.0.1:5432/neondb";
    expect(requireLocalPostgres(local, "HYPERDRIVE")).toBe(local);
    expect(() => requireLocalPostgres("postgresql://stockroom_connector@staging.example/neondb", "HYPERDRIVE"))
      .toThrow("HYPERDRIVE must use loopback Postgres");
  });
});

it.each(["staging", "production"])("checks the verified %s inventory", mode => {
  const ids = (target: string) => {
    const { worker: { env } } = checkedWorkerConfig(target);
    return [env.DB.id!, env.TENANT_SETTINGS.id!, env.HYPERDRIVE.id!, env.HYPERDRIVE_ENTERPRISE.id!];
  };
  const good = ids(mode);
  const other = ids(mode === "staging" ? "production" : "staging");
  for (let i = 0; i < good.length; i++) {
    for (const bad of ["PENDING_20", "", good[(i + 1) % 4], other[i], "03e3ad418d0e42578ba6ac3109ee6356"]) {
      const changed = [...good];
      changed[i] = bad;
      expect(() => verifyHostedBindings(mode, changed)).toThrow();
    }
  }
});

it("rejects prior, swapped, wrong-role and wrong-database hosted URLs", async () => {
  const { stagingEndpoint, productionEndpoint } = await import("../scripts/neon-targets.ts");
  for (const target of ["staging", "STEP20"] as const) {
    const key = target === "staging" ? "STAGING_DATABASE_URL" : "STEP20_DATABASE_URL";
    const host = target === "staging" ? stagingEndpoint : productionEndpoint;
    const resolve = () => resolveScriptDatabaseUrl("nonexistent", { target, script: "migrate" });
    const valid = "postgresql://neondb_owner:fixture@" + host + "/neondb?sslmode=verify-full";
    try {
      vi.stubEnv(key, valid);
      expect(resolve()).toBe(valid);
      for (const url of [valid.replace(host, "ep-round-art-amlyfuq4.c-5.us-east-1.aws.neon.tech"),
        valid.replace(host, target === "staging" ? productionEndpoint : stagingEndpoint),
        valid.replace("neondb_owner", "stockroom_connector"), valid.replace("/neondb?", "/neondb_enterprise?"),
        valid + "&sslmode=disable", valid + "&host=localhost"]) {
        vi.stubEnv(key, url);
        expect(resolve).toThrow();
      }
    } finally { vi.unstubAllEnvs(); }
  }
});

it("rejects earlier local databases and host overrides", () => {
  const local = "postgresql://stockroom_connector@127.0.0.1:5432/";
  expect(requireLocalDatabase(local + "step20_dev", "dev", "step20_dev")).toBe(local + "step20_dev");
  for (const db of ["neondb", "step20_dev_enterprise", "step20_dev?host=remote.example"]) {
    expect(() => requireLocalDatabase(local + db, "dev", "step20_dev")).toThrow();
  }
});

it("rejects unresolved Neon pins before connecting", () => {
  try {
    vi.stubEnv("TEST_DATABASE_URL", "postgresql://step20_test_owner:fixture@pending-step20-test.invalid/step20_test_shared?sslmode=verify-full");
    expect(() => resolveVerifiedTestUrls("nonexistent")).toThrow("TEST_DATABASE_URL");
    vi.stubEnv("STEP20_DATABASE_URL", "postgresql://neondb_owner:fixture@pending-step20-production.invalid/neondb?sslmode=verify-full");
    expect(() => resolveScriptDatabaseUrl("nonexistent", { target: "STEP20", script: "migrate" })).toThrow("STEP20_DATABASE_URL");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("fixes distribution at build time and rejects unrecognized modes",()=>{try{vi.stubEnv("BILLING_DISTRIBUTION","chatgpt_public");expect(createWorkerConfig("development").worker.env.BILLING_DISTRIBUTION.value).toBe("chatgpt_public");vi.stubEnv("BILLING_DISTRIBUTION","unknown");expect(()=>createWorkerConfig("development")).toThrow();}finally{vi.unstubAllEnvs()}});

it("isolates the cutover binding and fails closed on incompatible modes", async () => {
  const { permitsCutoverRequest } = await import("../src/staging-admission");
  const rpc = (method: string, name?: string) => new Request("https://example.test/mcp", {
    method:"POST", body:JSON.stringify({method,params:{name}}),
  });
  const plan = rpc("tools/call","get_my_plan");
  expect(await permitsCutoverRequest(plan,"closed")).toBe(false);
  expect(await permitsCutoverRequest(plan,"verify")).toBe(true);
  expect(await permitsCutoverRequest(plan,"invalid")).toBe(false);
  expect(await permitsCutoverRequest(rpc("tools/list"),"verify")).toBe(true);
  expect(await permitsCutoverRequest(rpc("tasks/cancel"),"verify")).toBe(false);
  for (const name of ["upgrade_plan","who_am_i","start_sales_report","bulk_import_orders"]) {
    expect(await permitsCutoverRequest(rpc("tools/call",name),"verify")).toBe(false);
    expect(await permitsCutoverRequest(rpc("tools/call",name),"open")).toBe(true);
  }
  try {
    vi.stubEnv("STEP20_STAGING_ADMISSION","closed");
    expect(checkedWorkerConfig("staging").worker.env.STAGING_ADMISSION).toBeDefined();
    expect(()=>checkedWorkerConfig("production")).toThrow("Invalid staging admission");
    vi.stubEnv("STEP20_STAGING_ADMISSION","unknown");
    expect(()=>checkedWorkerConfig("staging")).toThrow("Invalid staging admission");
  } finally { vi.unstubAllEnvs(); }
});
