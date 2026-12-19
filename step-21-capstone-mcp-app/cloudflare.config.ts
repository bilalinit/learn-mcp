import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import {
  DEVELOPMENT_WORKER_NAME,
  PRODUCTION_WORKER_NAME,
  STAGING_WORKER_NAME,
  queueNames,
} from "./src/deployment.ts";

const accountId = "a8998e63c401b05224220e400983cd59";
const workersDomain = "bilalsaeedwork4.workers.dev";

function environment(mode: string | undefined) {
  switch (mode) {
    case "staging":
      return {
        name: STAGING_WORKER_NAME,
        d1: "202fcb13-f501-4ad9-86b3-8aef1066b2cd",
        kv: "81fc10e6167a4f05af8f64aceaee2872",
        hyperdrive: "cb51fb5661984e51b2e958eef750ffa5",
        authRateLimit: "21021",
        mcpRateLimit: "21022",
        local: false,
      };
    case "production":
      return {
        name: PRODUCTION_WORKER_NAME,
        d1: "4f7c6baf-dd62-41a8-9b05-6ca2b2a36182",
        kv: "5427d5f3e02e46c48d24fb6a02aa434c",
        hyperdrive: "40d829169c74464d8ca342006914673d",
        authRateLimit: "21001",
        mcpRateLimit: "21002",
        local: false,
      };
    case undefined:
    case "test": // The Workers Vitest plugin supplies its own test-only database connections.
    case "development":
      return {
        name: DEVELOPMENT_WORKER_NAME,
        // Stable simulator IDs, with no corresponding account resources.
        d1: "00000000-0000-4000-8000-000000021001",
        kv: "00000000000000000000000000021011",
        hyperdrive: "00000000000000000000000000021012",
        authRateLimit: "21011",
        mcpRateLimit: "21012",
        local: true,
      };
    default:
      throw new Error(`Unsupported Step 21 Cloudflare mode: ${mode}`);
  }
}

export function createWorkerConfig(mode?: string) {
  const target = environment(mode);
  const queues = queueNames(target.name);
  const origin = target.local
    ? "http://localhost:8787"
    : `https://${target.name}.${workersDomain}`;
  const workerExports = defineWorker({
    name: target.name,
    compatibilityDate: "2026-12-14",
    entrypoint,
    exports: {
      PurchaseOrderWorkflow: exports.workflow({ name: `${target.name}-purchase-orders` }),
      UserState: exports.durableObject({ storage: "sqlite" }),
      TenantEvents: exports.durableObject({ storage: "sqlite" }),
    },
  });

  return {
    accountId,
    worker: {
      ...workerExports,
      workersDev: !target.local,
      previewUrls: false,
      observability: {
        redactQueryString: true,
        logs: { enabled: true, invocationLogs: false },
        traces: { enabled: true },
      },
      compatibilityFlags: ["global_fetch_strictly_public"],
      triggers: [
        triggers.scheduled({ schedule: "0 3 * * *" }),
        triggers.queue({
          deadLetterQueue: queues.eventsDlq,
          maxBatchSize: 1,
          maxBatchTimeout: 5,
          maxConcurrency: 5,
          maxRetries: 3,
          name: queues.events,
        }),
        triggers.queue({
          maxBatchSize: 1,
          maxBatchTimeout: 5,
          maxRetries: 1,
          name: queues.eventsDlq,
        }),
      ],
      env: {
        BETTER_AUTH_SECRET: bindings.secret(),
        REQUEST_STATE_SECRET: bindings.secret(),
        BETTER_AUTH_URL: bindings.text(origin),
        WORKER_NAME: bindings.text(target.name),
        DB: bindings.d1({
          name: `${target.name}-auth`,
          id: target.d1,
        }),
        HYPERDRIVE: bindings.hyperdrive({
          id: target.hyperdrive,
        }),
        TENANT_SETTINGS: bindings.kv({
          id: target.kv,
        }),
        EVENTS_QUEUE: bindings.queue({
          name: queues.events,
        }),
        PURCHASE_ORDER_WORKFLOW: bindings.workflow({
          name: `${target.name}-purchase-orders`,
          worker: workerExports,
          exportName: "PurchaseOrderWorkflow",
        }),
        USER_STATE: bindings.durableObject<typeof workerExports, "UserState">({
          worker: workerExports,
          exportName: "UserState",
        }),
        TENANT_EVENTS: bindings.durableObject<typeof workerExports, "TenantEvents">({
          worker: workerExports,
          exportName: "TenantEvents",
        }),
        AUTH_RATE_LIMIT: bindings.rateLimit({
          namespace: target.authRateLimit,
          simple: {
            limit: 30,
            period: 60,
          },
        }),
        MCP_RATE_LIMIT: bindings.rateLimit({
          namespace: target.mcpRateLimit,
          simple: {
            limit: 300,
            period: 60,
          },
        }),
      },
    },
  };
}

export function verifyHostedBindings(mode: string, ids: readonly string[]) {
  if (mode !== "production" && mode !== "staging") {
    throw new Error("Unknown hosted environment.");
  }
  if (
    ids.length !== 3 ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !id || id.startsWith("PENDING_"))
  ) {
    throw new Error(
      `Step 21 ${mode} hosted bindings are pending or duplicated. Provision Stage 1C resources before building or deploying.`
    );
  }
}

export function checkedWorkerConfig(mode?: string) {
  const target = environment(mode);
  if (!target.local) {
    verifyHostedBindings(mode ?? "", [target.d1, target.kv, target.hyperdrive]);
    if (
      target.name !==
      (mode === "production" ? PRODUCTION_WORKER_NAME : STAGING_WORKER_NAME)
    ) {
      throw new Error("Unexpected Worker target.");
    }
  }
  return createWorkerConfig(mode);
}

export default defineConfig(({ mode }) => checkedWorkerConfig(mode));
