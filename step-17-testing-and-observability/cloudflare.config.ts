import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const workerExports = defineWorker({
  name: "learn-mcp-step-17",
  compatibilityDate: "2026-12-10",
  entrypoint,
  exports: {
    UserState: exports.durableObject({ storage: "sqlite" }),
    TenantEvents: exports.durableObject({ storage: "sqlite" }),
    GenerateSalesReportWorkflow: exports.workflow({
      name: "learn-mcp-step-17-sales-report",
    }),
  },
});

export default defineConfig({
  accountId: "3bc4535c8ffd51822691cfdeeccaf99c",
  worker: {
    ...workerExports,
    observability: {
      redactQueryString: true,
      logs: { enabled: true, invocationLogs: false },
      traces: { enabled: true },
    },
    compatibilityFlags: ["global_fetch_strictly_public"],
    triggers: [
      triggers.queue({
        deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxConcurrency: 5,
        maxRetries: 3,
        name: "learn-mcp-step-17-order-imports",
      }),
      triggers.queue({
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 1,
        name: "learn-mcp-step-17-order-imports-dlq",
      }),
      triggers.queue({
        deadLetterQueue: "learn-mcp-step-17-events-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxConcurrency: 5,
        maxRetries: 3,
        name: "learn-mcp-step-17-events",
      }),
      triggers.queue({
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 1,
        name: "learn-mcp-step-17-events-dlq",
      }),
    ],
    env: {
      BETTER_AUTH_SECRET: bindings.secret(),
      REQUEST_STATE_SECRET: bindings.secret(),
      BETTER_AUTH_URL: bindings.secret(),
      DB: bindings.d1({
        name: "learn-mcp-step-17-auth",
        id: "d38e0200-fbc6-4535-95d9-1bc04ca0a3f5",
      }),
      HYPERDRIVE: bindings.hyperdrive({
        id: "7089c2f91f634483b31c8c9c7d6e1bb1",
      }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "265e23150d63442ea29793d8895ebfdf",
      }),
      TENANT_SETTINGS: bindings.kv({
        id: "259c9c40ffa949dea802c37f1cce4ef0",
      }),
      ORDER_IMPORTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-17-order-imports",
      }),
      EVENTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-17-events",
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
        name: "learn-mcp-step-17-sales-report",
        worker: workerExports,
        exportName: "GenerateSalesReportWorkflow",
      }),
      AI: bindings.ai({}),
      AUTH_RATE_LIMIT: bindings.rateLimit({
        namespace: "1017",
        simple: {
          limit: 30,
          period: 60,
        },
      }),
      MCP_RATE_LIMIT: bindings.rateLimit({
        namespace: "1018",
        simple: {
          limit: 300,
          period: 60,
        },
      }),
    },
  },
});
