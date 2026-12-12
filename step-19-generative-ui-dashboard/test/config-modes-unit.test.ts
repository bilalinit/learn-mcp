import { describe, expect, it, vi } from "vitest";
import { createWorkerConfig } from "../cloudflare.config";
import { requireLocalPostgres } from "../scripts/env";
import { queueNames } from "../src/deployment";

vi.mock("../src/index.ts", () => ({}));

describe("Step 19 Cloudflare modes", () => {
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
      .toEqual(["19021", "19022"]);
    expect([production.worker.env.AUTH_RATE_LIMIT.namespace, production.worker.env.MCP_RATE_LIMIT.namespace])
      .toEqual(["19001", "19002"]);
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
      for (const binding of [worker.env.USER_STATE, worker.env.TENANT_EVENTS, worker.env.SALES_REPORT_WORKFLOW]) {
        expect(binding.worker).toMatchObject({ name: worker.name });
      }
    }
  });

  it("selects the exact OAuth origin and keeps the deterministic embedder local", () => {
    expect(development.worker.env.BETTER_AUTH_URL).toMatchObject({ value: "http://localhost:8787" });
    expect(staging.worker.env.BETTER_AUTH_URL).toMatchObject({
      value: "https://learn-mcp-step-19-staging.bilalsaeedwork4.workers.dev",
    });
    expect(production.worker.env.BETTER_AUTH_URL).toMatchObject({
      value: "https://learn-mcp-step-19.bilalsaeedwork4.workers.dev",
    });
    expect(development.worker.workersDev).toBe(false);
    expect(development.worker.env.USE_TEST_EMBEDDER).toBeDefined();
    for (const { worker } of [staging, production]) {
      expect(worker.workersDev).toBe(true);
      expect(worker.previewUrls).toBe(false);
      expect(worker.env.USE_TEST_EMBEDDER).toBeUndefined();
    }
    expect(createWorkerConfig("test").worker.name).toBe(development.worker.name);
    expect(() => createWorkerConfig("prod")).toThrow("Unsupported Step 19 Cloudflare mode");
  });

  it("pins both database routes to the correct hosted environments", () => {
    expect([staging, production].map(({ worker: { env } }) =>
      [env.HYPERDRIVE.id, env.HYPERDRIVE_ENTERPRISE.id])).toEqual([
      ["03e3ad418d0e42578ba6ac3109ee6356", "70cc4195880d42eb9fbecaa684c48f8d"],
      ["b3288feb0e2a4948b72c1cb53bc0b2dd", "a242cc9ad9df47cebb7942bd63ddfb26"],
    ]);
  });

  it("rejects a remote Hyperdrive connection in development before opening it", () => {
    const local = "postgresql://stockroom_connector@127.0.0.1:5432/neondb";
    expect(requireLocalPostgres(local, "HYPERDRIVE")).toBe(local);
    expect(() => requireLocalPostgres("postgresql://stockroom_connector@staging.example/neondb", "HYPERDRIVE"))
      .toThrow("HYPERDRIVE must use loopback Postgres");
  });
});
