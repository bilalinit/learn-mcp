import {
  type McpRequestContext,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import type { EmbedEnvLike } from "./ai/embed";
import {
  type AuthEnv,
  type AuthInstance,
  createAuth,
  resolveBaseUrl,
} from "./auth/auth";
import {
  CORS_ALLOW_HEADERS,
  CORS_EXPOSE_HEADERS,
  MCP_ALLOW_METHODS,
} from "./auth/guard";
import type { TenantContext } from "./auth/tenant";
import type { TenantDatabaseBindings } from "./db/router";
import { registerAddPolicyDocumentTool } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestionTool } from "./tools/answer-business-question";
import { registerBulkImportOrdersTool } from "./tools/bulk-import-orders";
import { registerCompareDesignsTool } from "./tools/compare-designs";
import { registerCreateOrderTool } from "./tools/create-order";
import { registerDescribeSchemaTool } from "./tools/describe-schema";
import { registerDraftOrderTools } from "./tools/draft-orders";
import { registerFindProductsTool } from "./tools/find-products";
import { registerGetCompanySettingsTool } from "./tools/get-company-settings";
import { registerGetImportStatusTool } from "./tools/get-import-status";
import { registerGetSalesSummaryTool } from "./tools/get-sales-summary";
import { registerInviteMemberTool } from "./tools/invite-member";
import { registerListCompanyMembersTool } from "./tools/list-company-members";
import { registerListMyCompaniesTool } from "./tools/list-my-companies";
import { registerListOrdersTool } from "./tools/list-orders";
import { registerOpenOrderFormTool } from "./tools/open-order-form";
import { registerRemoveMemberTool } from "./tools/remove-member";
import { registerSearchSalesPolicyTool } from "./tools/search-sales-policy";
import { registerUpdateCompanySettingsTool } from "./tools/update-company-settings";
import { registerWhoAmITool } from "./tools/who-am-i";
import { registerSalesReportTools } from "./tools/sales-report";
import { registerGenerateSalesReportTool } from "./tasks/generate-sales-report";
import { registerTasksExtension, TASKS_SERVER_CAPABILITY } from "./tasks/handlers";
import { registerEventsExtension } from "./events/handlers";
import { EVENTS_SERVER_CAPABILITY } from "./events/protocol";
import { registerListRecentEventsTool } from "./tools/list-recent-events";
import {
  type ConfirmationGate,
  createConfirmationGate,
} from "./security/confirmations";
import { registerWidgetResources } from "./widgets/resources";
import { registerSkillsExtension } from "./skills/extension";
import { registerUpdateCompanyPlaybookTool } from "./tools/update-company-playbook";

type _Assert<T extends true> = T;
type _BindingsMatchWrangler = _Assert<
  Env["DB"] extends AuthEnv["DB"]
    ? NonNullable<AuthEnv["TENANT_SETTINGS"]> extends Env["TENANT_SETTINGS"]
      ? Env["TENANT_SETTINGS"] extends NonNullable<AuthEnv["TENANT_SETTINGS"]>
        ? NonNullable<AuthEnv["HYPERDRIVE"]> extends Env["HYPERDRIVE"]
          ? Env["HYPERDRIVE"] extends NonNullable<AuthEnv["HYPERDRIVE"]>
            ? NonNullable<AuthEnv["HYPERDRIVE_ENTERPRISE"]> extends Env["HYPERDRIVE_ENTERPRISE"]
              ? Env["HYPERDRIVE_ENTERPRISE"] extends NonNullable<AuthEnv["HYPERDRIVE_ENTERPRISE"]>
                ? NonNullable<AuthEnv["USER_STATE"]> extends Env["USER_STATE"]
                  ? Env["USER_STATE"] extends NonNullable<AuthEnv["USER_STATE"]>
                    ? NonNullable<AuthEnv["SALES_REPORT_WORKFLOW"]> extends Env["SALES_REPORT_WORKFLOW"]
                      ? Env["SALES_REPORT_WORKFLOW"] extends NonNullable<AuthEnv["SALES_REPORT_WORKFLOW"]>
                        ? NonNullable<AuthEnv["ORDER_IMPORTS_QUEUE"]> extends Env["ORDER_IMPORTS_QUEUE"]
                          ? Env["ORDER_IMPORTS_QUEUE"] extends NonNullable<AuthEnv["ORDER_IMPORTS_QUEUE"]>
                            ? NonNullable<AuthEnv["TENANT_EVENTS"]> extends Env["TENANT_EVENTS"]
                              ? Env["TENANT_EVENTS"] extends NonNullable<AuthEnv["TENANT_EVENTS"]>
                                ? NonNullable<AuthEnv["EVENTS_QUEUE"]> extends Env["EVENTS_QUEUE"]
                                  ? Env["EVENTS_QUEUE"] extends NonNullable<AuthEnv["EVENTS_QUEUE"]>
                                    ? true
                                    : false
                                  : false
                                : false
                              : false
                            : false
                          : false
                        : false
                      : false
                    : false
                  : false
                : false
              : false
            : false
          : false
        : false
      : false
    : false
>;

function getTenantContextFromRequest(reqCtx: McpRequestContext): {
  tenant: TenantContext;
  baseURL: string;
} {
  const extra = reqCtx.authInfo?.extra as
    | { tenant?: TenantContext; baseURL?: string }
    | undefined;
  if (!extra?.tenant) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Authenticated tenant context is missing for this MCP request."
    );
  }
  const baseURL =
    typeof extra.baseURL === "string" && extra.baseURL.length > 0
      ? extra.baseURL
      : resolveBaseUrl(env as AuthEnv, "http://localhost");
  return { tenant: extra.tenant, baseURL };
}

/**
 * Factory called by createMcpHandler on every incoming authenticated HTTP request
 * so each request gets an isolated McpServer bound to the verified caller & company.
 */
export function createServer(reqCtx: McpRequestContext): McpServer {
  const { tenant, baseURL } = getTenantContextFromRequest(reqCtx);
  // M2: capture verified token scopes for the extension handlers (Tasks/
  // Events/Skills) that sit outside the SDK scopeChallenge seam. Fail
  // closed: an absent authInfo becomes an empty (scope-less) grant.
  const tokenScopes: readonly string[] = reqCtx.authInfo?.scopes ?? [];
  const dbBindings: TenantDatabaseBindings = {
    HYPERDRIVE: env.HYPERDRIVE,
    HYPERDRIVE_ENTERPRISE: env.HYPERDRIVE_ENTERPRISE,
  };
  const authEnv = env as AuthEnv;
  const aiEnv: EmbedEnvLike = {
    AI: env.AI,
    BETTER_AUTH_URL: authEnv.BETTER_AUTH_URL,
    USE_TEST_EMBEDDER: (env as unknown as { USE_TEST_EMBEDDER?: string })
      .USE_TEST_EMBEDDER,
  };

  let cachedAuth: AuthInstance | undefined;
  const getAuth = () => (cachedAuth ??= createAuth(authEnv, baseURL));

  // Step 16: per-request confirmation gate. Its codec `bind` closure captures
  // THIS request's verified tenant; the retry request builds a fresh gate
  // under its own tenant, so a replay by another company/user fails the SDK
  // bind check before any handler runs. Fail closed on a missing/short secret.
  let confirmationGate: ConfirmationGate;
  try {
    confirmationGate = createConfirmationGate(
      authEnv.REQUEST_STATE_SECRET,
      tenant
    );
  } catch {
    console.error(
      "Step 16 confirmation gate configuration error: REQUEST_STATE_SECRET is missing or shorter than 32 bytes."
    );
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Server is temporarily unavailable due to a configuration error."
    );
  }

  // Stateless Workers share one module-level handler and InMemoryServerEventBus across the
  // entire isolate. NEVER call module-level `handler.notify.*` from tenant-scoped mutations or
  // advertise listChanged=true here, because SDK notifications broadcast across all callers.
  const server = new McpServer(
    {
      name: "learn-mcp-step-16",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false, subscribe: false },
        // The Tasks and Events extensions negotiate through `extensions`
        // (2026-07-28). The deprecated 2025-11-25 `tasks` block is deliberately
        // not advertised. Events advertises no `listChanged`: we never send
        // `notifications/events/list_changed`.
        extensions: { ...TASKS_SERVER_CAPABILITY, ...EVENTS_SERVER_CAPABILITY },
      },
      // Step 16: the SDK seam runs this verify before any handler on every
      // round carrying a `requestState`; failures answer a frozen -32602.
      requestState: {
        verify: (state, ctx) => confirmationGate.codec.verify(state, ctx),
      },
    }
  );

  registerWidgetResources(server);
  registerSkillsExtension(server, env.DB, dbBindings, tenant, tokenScopes);
  registerWhoAmITool(server, env.DB, tenant);
  registerListMyCompaniesTool(server, env.DB, tenant);
  registerListCompanyMembersTool(server, env.DB, tenant);
  registerGetCompanySettingsTool(
    server,
    env.DB,
    dbBindings,
    env.TENANT_SETTINGS,
    tenant
  );
  registerUpdateCompanySettingsTool(
    server,
    env.DB,
    dbBindings,
    env.TENANT_SETTINGS,
    authEnv.USER_STATE,
    tenant
  );
  registerUpdateCompanyPlaybookTool(
    server,
    env.DB,
    dbBindings,
    authEnv.USER_STATE,
    tenant
  );
  registerInviteMemberTool(
    server,
    env.DB,
    getAuth,
    baseURL,
    authEnv.USER_STATE,
    tenant,
    confirmationGate
  );
  registerRemoveMemberTool(
    server,
    env.DB,
    getAuth,
    authEnv.USER_STATE,
    tenant,
    confirmationGate
  );
  registerDescribeSchemaTool(server, env.DB, dbBindings, tenant);
  registerAnswerBusinessQuestionTool(
    server,
    env.DB,
    dbBindings,
    authEnv.USER_STATE,
    tenant
  );
  registerCompareDesignsTool(
    server,
    env.DB,
    dbBindings,
    authEnv.USER_STATE,
    tenant
  );
  registerListOrdersTool(server, env.DB, dbBindings, tenant);
  registerGetSalesSummaryTool(server, env.DB, dbBindings, tenant);
  registerOpenOrderFormTool(server, env.DB, dbBindings, tenant);
  registerCreateOrderTool(
    server,
    env.DB,
    dbBindings,
    authEnv.USER_STATE,
    authEnv.EVENTS_QUEUE,
    tenant
  );
  registerDraftOrderTools(
    server,
    env.DB,
    dbBindings,
    authEnv.USER_STATE,
    authEnv.EVENTS_QUEUE,
    tenant,
    confirmationGate
  );
  registerListRecentEventsTool(server, env.DB, dbBindings, tenant);
  registerBulkImportOrdersTool(
    server,
    env.DB,
    dbBindings,
    authEnv.USER_STATE,
    authEnv.ORDER_IMPORTS_QUEUE,
    tenant,
    confirmationGate
  );
  registerGetImportStatusTool(server, env.DB, dbBindings, tenant);
  registerSalesReportTools(
    server,
    env.DB,
    dbBindings,
    authEnv.SALES_REPORT_WORKFLOW,
    authEnv.USER_STATE,
    tenant
  );
  registerGenerateSalesReportTool(
    server,
    env.DB,
    dbBindings,
    authEnv.SALES_REPORT_WORKFLOW,
    authEnv.USER_STATE,
    tenant
  );
  registerTasksExtension(server, {
    db: env.DB,
    bindings: dbBindings,
    workflow: authEnv.SALES_REPORT_WORKFLOW,
    tenant,
    scopes: tokenScopes,
    userStateNamespace: authEnv.USER_STATE,
  });
  registerEventsExtension(server, {
    db: env.DB,
    bindings: dbBindings,
    tenantEventsNamespace: authEnv.TENANT_EVENTS,
    userStateNamespace: authEnv.USER_STATE,
    tenant,
    scopes: tokenScopes,
  });
  registerSearchSalesPolicyTool(
    server,
    env.DB,
    dbBindings,
    aiEnv,
    authEnv.USER_STATE,
    tenant
  );
  registerFindProductsTool(
    server,
    env.DB,
    dbBindings,
    aiEnv,
    authEnv.USER_STATE,
    tenant
  );
  registerAddPolicyDocumentTool(
    server,
    env.DB,
    dbBindings,
    aiEnv,
    authEnv.USER_STATE,
    tenant,
    confirmationGate
  );

  return server;
}

// Create the stateless Streamable HTTP handler once at module level; each
// authenticated request passes verified AuthInfo into handler.fetch().
// /mcp uses Bearer/DPoP OAuth tokens (never cookies), so browser origins such as
// claude.ai and chatgpt.com are allowed after validating any present Origin header.
export const handler = createMcpHandler(createServer, {
  route: "/mcp",
  allowedOriginHostnames: "*",
  corsOptions: {
    origin: "*",
    headers: CORS_ALLOW_HEADERS,
    methods: MCP_ALLOW_METHODS,
    exposeHeaders: CORS_EXPOSE_HEADERS,
    maxAge: 86400,
  },
});
