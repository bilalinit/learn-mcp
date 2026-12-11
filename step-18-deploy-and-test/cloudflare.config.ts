import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { DEVELOPMENT_WORKER_NAME, queueNames } from "./src/deployment.ts";

const accountId = "3bc4535c8ffd51822691cfdeeccaf99c";
const workersDomain = "ahmedbilalyt20-3.workers.dev";

function environment(mode: string | undefined) {
  switch (mode) {
    case "staging":
      return {
        name: "learn-mcp-step-18-staging",
        d1: "4f2634a4-c4aa-452b-b582-2e9eb5fb609a",
        kv: "df9ee2e7bc9a49aa911f13ee5ae23b88",
        hyperdrive: "93ee60efdb5c4952b9d01198ea1d0ba4",
        enterprise: "b16ef472a95345f48659aceb82508a05",
        authRateLimit: "1019",
        mcpRateLimit: "1020",
        local: false,
      };
    case "production":
      return {
        name: "learn-mcp-step-18",
        d1: "37000c23-65bd-4842-9474-7496a1e583f8",
        kv: "b5e271c5f878484091ce68d381dc85de",
        hyperdrive: "35453e2e2efb439980ee8c4aca0d49d1",
        enterprise: "c773d577d2aa4cd48ae5e7f994ba4d07",
        authRateLimit: "1021",
        mcpRateLimit: "1022",
        local: false,
      };
    case undefined:
    case "test": // The Workers Vitest plugin supplies its own test-only database connections.
    case "development":
      return {
        name: DEVELOPMENT_WORKER_NAME,
        // Stable simulator IDs, with no corresponding account resources.
        d1: "00000000-0000-4000-8000-000000000018",
        kv: "00000000000000000000000000000001",
        hyperdrive: "00000000000000000000000000000002",
        enterprise: "00000000000000000000000000000003",
        authRateLimit: "18001",
        mcpRateLimit: "18002",
        local: true,
      };
    default:
      throw new Error(`Unsupported Step 18 Cloudflare mode: ${mode}`);
  }
}

export function createWorkerConfig(mode?: string) {
  const target = environment(mode);
  const queues = queueNames(target.name);
  const workflow = `${target.name}-sales-report`;
  const origin = target.local ? "http://localhost:8787" : `https://${target.name}.${workersDomain}`;
  const workerExports = defineWorker({
    name: target.name,
    compatibilityDate: "2026-12-10",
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
