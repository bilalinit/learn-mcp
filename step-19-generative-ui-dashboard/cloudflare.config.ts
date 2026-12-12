import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { DEVELOPMENT_WORKER_NAME, queueNames } from "./src/deployment.ts";

const accountId = "a8998e63c401b05224220e400983cd59";
const workersDomain = "bilalsaeedwork4.workers.dev";

function environment(mode: string | undefined) {
  switch (mode) {
    case "staging":
      return {
        name: "learn-mcp-step-19-staging",
        d1: "bdba454f-f580-4603-8bf8-87684780a9bd",
        kv: "7c37749f27c343eab3525e578ea186ff",
        hyperdrive: "03e3ad418d0e42578ba6ac3109ee6356",
        enterprise: "70cc4195880d42eb9fbecaa684c48f8d",
        authRateLimit: "19021",
        mcpRateLimit: "19022",
        local: false,
      };
    case "production":
      return {
        name: "learn-mcp-step-19",
        d1: "c461083b-5f96-4a9a-8b48-9da7af357298",
        kv: "1e2f700517b54ede8f445112cbaa5d4e",
        hyperdrive: "b3288feb0e2a4948b72c1cb53bc0b2dd",
        enterprise: "a242cc9ad9df47cebb7942bd63ddfb26",
        authRateLimit: "19001",
        mcpRateLimit: "19002",
        local: false,
      };
    case undefined:
    case "test": // The Workers Vitest plugin supplies its own test-only database connections.
    case "development":
      return {
        name: DEVELOPMENT_WORKER_NAME,
        // Stable simulator IDs, with no corresponding account resources.
        d1: "00000000-0000-4000-8000-000000019001",
        kv: "00000000000000000000000000019011",
        hyperdrive: "00000000000000000000000000019012",
        enterprise: "00000000000000000000000000019013",
        authRateLimit: "19011",
        mcpRateLimit: "19012",
        local: true,
      };
    default:
      throw new Error(`Unsupported Step 19 Cloudflare mode: ${mode}`);
  }
}

export function createWorkerConfig(mode?: string) {
  const target = environment(mode);
  if (target.hyperdrive === target.enterprise) {
    throw new Error("Step 19 shared and enterprise databases require different Hyperdrive bindings.");
  }
  const queues = queueNames(target.name);
  const workflow = `${target.name}-sales-report`;
  const origin = target.local
    ? "http://localhost:8787"
    : `https://${target.name}.${workersDomain}`;
  const workerExports = defineWorker({
    name: target.name,
    compatibilityDate: "2026-12-11",
    entrypoint,
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      TenantEvents: exports.durableObject({ storage: "sqlite" }),
      GenerateSalesReportWorkflow: exports.workflow({
        name: workflow,
      }),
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
        triggers.queue({
          deadLetterQueue: queues.orderImportsDlq,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxConcurrency: 5,
          maxRetries: 3,
          name: queues.orderImports,
        }),
        triggers.queue({
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 1,
          name: queues.orderImportsDlq,
        }),
        triggers.queue({
          deadLetterQueue: queues.eventsDlq,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxConcurrency: 5,
          maxRetries: 3,
          name: queues.events,
        }),
        triggers.queue({
          maxBatchSize: 10,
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
        USE_TEST_EMBEDDER: target.local ? bindings.text("1") : undefined,
        DB: bindings.d1({
          name: `${target.name}-auth`,
          id: target.d1,
        }),
        HYPERDRIVE: bindings.hyperdrive({
          id: target.hyperdrive,
        }),
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
          id: target.enterprise,
        }),
        TENANT_SETTINGS: bindings.kv({
          id: target.kv,
        }),
        ORDER_IMPORTS_QUEUE: bindings.queue({
          name: queues.orderImports,
        }),
        EVENTS_QUEUE: bindings.queue({
          name: queues.events,
        }),
        USER_STATE: bindings.durableObject<typeof workerExports, "UserState">({
          worker: workerExports,
          exportName: "UserState",
        }),
        TENANT_EVENTS: bindings.durableObject<typeof workerExports, "TenantEvents">({
          worker: workerExports,
          exportName: "TenantEvents",
        }),
        SALES_REPORT_WORKFLOW: bindings.workflow({
          name: workflow,
          worker: workerExports,
          exportName: "GenerateSalesReportWorkflow",
        }),
        AI: bindings.ai({ dev: { remote: !target.local } }),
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

export default defineConfig(({ mode }) => createWorkerConfig(mode));
