import {distribution} from "./src/billing/distribution.ts";
import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { DEVELOPMENT_WORKER_NAME, queueNames } from "./src/deployment.ts";

const accountId = "a8998e63c401b05224220e400983cd59";
const workersDomain = "bilalsaeedwork4.workers.dev";

function environment(mode: string | undefined) {
  switch (mode) {
    case "staging":
      return {
        name: "learn-mcp-step-20-staging",
        d1: "3d444bbf-e2cd-456d-ae6f-e2050fabf661",
        kv: "85d72a7109684b439d23d0931e632952",
        hyperdrive: "92bd1f58790949e3b71b1126b558a8ef",
        enterprise: "a99954eaab2a465b934fca87c7581d5c",
        authRateLimit: "20021",
        mcpRateLimit: "20022",
        local: false,
      };
    case "production":
      return {
        name: "learn-mcp-step-20",
        d1: "10f20e3f-56e8-4864-818c-51dc61ae4211",
        kv: "dfda9dabbcc84a89a05af4761e50bfb5",
        hyperdrive: "57dac5b869e6497ab4d975920d61990a",
        enterprise: "a9e9d8a71c974009afaf71bbe9e52c1c",
        authRateLimit: "20001",
        mcpRateLimit: "20002",
        local: false,
      };
    case undefined:
    case "test": // The Workers Vitest plugin supplies its own test-only database connections.
    case "development":
      return {
        name: DEVELOPMENT_WORKER_NAME,
        // Stable simulator IDs, with no corresponding account resources.
        d1: "00000000-0000-4000-8000-000000020001",
        kv: "00000000000000000000000000020011",
        hyperdrive: "00000000000000000000000000020012",
        enterprise: "00000000000000000000000000020013",
        authRateLimit: "20011",
        mcpRateLimit: "20012",
        local: true,
      };
    default:
      throw new Error(`Unsupported Step 20 Cloudflare mode: ${mode}`);
  }
}

export function createWorkerConfig(mode?: string) {
  const target = environment(mode);
  const admission = process.env.STEP20_STAGING_ADMISSION ?? "open";
  if (!["open","closed","verify"].includes(admission) || (mode !== "staging" && admission !== "open"))
    throw Error("Invalid staging admission phase");
  if (target.hyperdrive === target.enterprise) {
    throw new Error("Step 20 shared and enterprise databases require different Hyperdrive bindings.");
  }
  const queues = queueNames(target.name);
  const workflow = `${target.name}-sales-report`;
  const origin = target.local
    ? "http://localhost:8787"
    : `https://${target.name}.${workersDomain}`;
  const workerExports = defineWorker({
    name: target.name,
    compatibilityDate: "2026-12-12",
    entrypoint,
    exports: {
      CompanyUsage: exports.durableObject({ storage: "sqlite" }),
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
        STAGING_ADMISSION: mode === "staging" ? bindings.text(admission) : undefined,
        BILLING_DISTRIBUTION: bindings.text(distribution(process.env.BILLING_DISTRIBUTION ?? "private")),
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
        COMPANY_USAGE: bindings.durableObject<typeof workerExports, "CompanyUsage">({
          worker: workerExports,
          exportName: "CompanyUsage",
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

// Independent ordered inventory verified through Account #4 on 2026-12-13.
const approvedBindings = {
  "staging": [
    "3d444bbf-e2cd-456d-ae6f-e2050fabf661",
    "85d72a7109684b439d23d0931e632952",
    "92bd1f58790949e3b71b1126b558a8ef",
    "a99954eaab2a465b934fca87c7581d5c"
  ],
  "production": [
    "10f20e3f-56e8-4864-818c-51dc61ae4211",
    "dfda9dabbcc84a89a05af4761e50bfb5",
    "57dac5b869e6497ab4d975920d61990a",
    "a9e9d8a71c974009afaf71bbe9e52c1c"
  ]
} as const;

export function verifyHostedBindings(mode: string, ids: readonly string[]) {
  if (mode !== "production" && mode !== "staging") throw new Error("Unknown hosted environment.");
  if (ids.length !== 4 || new Set(ids).size !== ids.length || ids.some(id => !id || id.startsWith("PENDING_"))) {
    throw new Error("Step 20 hosted bindings are pending or duplicated.");
  }
  if (approvedBindings[mode].some((expected, i) => expected !== ids[i])) {
    throw new Error("Step 20 hosted bindings do not match the approved environment.");
  }
}

export function checkedWorkerConfig(mode?: string) {
  const target = environment(mode);
  if (!target.local) {
    verifyHostedBindings(mode ?? "", [target.d1, target.kv, target.hyperdrive, target.enterprise]);
    if (target.name !== (mode === "production" ? "learn-mcp-step-20" : "learn-mcp-step-20-staging")) {
      throw new Error("Unexpected Worker target.");
    }
  }
  return createWorkerConfig(mode);
}

export default defineConfig(({ mode }) => checkedWorkerConfig(mode));
