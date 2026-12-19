import { describe, expect, it, vi } from "vitest";
vi.mock("../src/index.ts", () => ({}));
import {
  checkedWorkerConfig,
  createWorkerConfig,
  verifyHostedBindings,
} from "../cloudflare.config.ts";
import {
  DEVELOPMENT_WORKER_NAME,
  PRODUCTION_WORKER_NAME,
  STAGING_WORKER_NAME,
  queueNames,
} from "../src/deployment";

describe("Step 21 cloudflare.config.ts modes and isolation", () => {
  it("uses isolated development Worker config without enterprise or sales bindings", () => {
    const dev = createWorkerConfig("development");
    expect(dev.worker.name).toBe(DEVELOPMENT_WORKER_NAME);
    expect(dev.worker.observability?.redactQueryString).toBe(true);
    expect(dev.worker.env.HYPERDRIVE).toBeDefined();
    expect("HYPERDRIVE_ENTERPRISE" in dev.worker.env).toBe(false);
    expect("ORDER_IMPORTS_QUEUE" in dev.worker.env).toBe(false);
    expect("SALES_REPORT_WORKFLOW" in dev.worker.env).toBe(false);
    expect("BILLING_DISTRIBUTION" in dev.worker.env).toBe(false);
    expect("AI" in dev.worker.env).toBe(false);

    const queues = queueNames(DEVELOPMENT_WORKER_NAME);
    expect(queues.events).toBe("learn-mcp-step-21-dev-events");
    expect(queues.eventsDlq).toBe("learn-mcp-step-21-dev-events-dlq");
  });

  it("keeps verified staging and production Worker bindings distinct and isolated", () => {
    const staging = checkedWorkerConfig("staging");
    const prod = checkedWorkerConfig("production");

    expect(staging.worker.name).toBe(STAGING_WORKER_NAME);
    expect(prod.worker.name).toBe(PRODUCTION_WORKER_NAME);
    expect(staging.worker.name).not.toBe(prod.worker.name);
    expect(staging.worker.env.DB).not.toEqual(prod.worker.env.DB);
    expect(staging.worker.env.HYPERDRIVE).not.toEqual(prod.worker.env.HYPERDRIVE);
    expect(staging.worker.env.TENANT_SETTINGS).not.toEqual(prod.worker.env.TENANT_SETTINGS);
  });

  it("rejects duplicate or pending hosted binding IDs in verifyHostedBindings", () => {
    expect(() =>
      verifyHostedBindings("staging", ["PENDING_STEP_21_STAGING_D1_ID", "b", "c"])
    ).toThrow(/pending/i);
    expect(() =>
      verifyHostedBindings("production", ["same-id", "same-id", "other-id"])
    ).toThrow(/duplicated/i);
  });

  it("rejects unknown Cloudflare modes", () => {
    expect(() => createWorkerConfig("preview")).toThrow(/Unsupported Step 21/);
  });
});
