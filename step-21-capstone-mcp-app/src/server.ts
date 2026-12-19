import {
  type McpRequestContext,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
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
import { registerEventsExtension } from "./events/handlers";
import { EVENTS_SERVER_CAPABILITY } from "./events/protocol";
import {
  type ConfirmationGate,
  createConfirmationGate,
} from "./security/confirmations";
import { registerAdjustmentTools } from "./tools/adjustment-tools";
import { registerCompanyOpsTools } from "./tools/company-ops-tools";
import { registerInventoryTools, type BusinessToolDeps } from "./tools/inventory-tools";
import { registerInviteMemberTool } from "./tools/invite-member";
import { registerListCompanyMembersTool } from "./tools/list-company-members";
import { registerListMyCompaniesTool } from "./tools/list-my-companies";
import { registerPurchasingTools } from "./tools/purchasing-tools";
import { registerRemoveMemberTool } from "./tools/remove-member";
import { registerUpdateMemberRoleTool } from "./tools/update-member-role";
import { registerWarehouseTools } from "./tools/warehouse-tools";
import { registerWhoAmITool } from "./tools/who-am-i";
import { registerWidgetResources } from "./widgets/resources";

type ConfiguredBindings = Required<
  Pick<
    AuthEnv,
    | "DB"
    | "TENANT_SETTINGS"
    | "HYPERDRIVE"
    | "USER_STATE"
    | "TENANT_EVENTS"
    | "EVENTS_QUEUE"
  >
>;

type Assert<T extends true> = T;
export type BindingsMatchCloudflareConfig = Assert<Env extends ConfiguredBindings ? true : false>;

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
      : resolveBaseUrl(env, "http://localhost");
  return { tenant: extra.tenant, baseURL };
}

function getTokenScopesFromRequest(reqCtx: McpRequestContext): string[] {
  const scopes = reqCtx.authInfo?.scopes;
  return Array.isArray(scopes)
    ? scopes.filter((scope): scope is string => typeof scope === "string")
    : [];
}

function createServer(reqCtx: McpRequestContext): McpServer {
  const { tenant, baseURL } = getTenantContextFromRequest(reqCtx);
  const tokenScopes = getTokenScopesFromRequest(reqCtx);

  const server = new McpServer(
    {
      name: "Stockroom Inventory",
      version: "1.0.0",
    },
    {
      capabilities: {
        extensions: {
          ...EVENTS_SERVER_CAPABILITY,
        },
      },
    }
  );

  const authEnv = env as AuthEnv;
  let cachedAuth: AuthInstance | undefined;
  const getAuth = () => (cachedAuth ??= createAuth(authEnv, baseURL));
  const dbBindings: TenantDatabaseBindings = {
    HYPERDRIVE: authEnv.HYPERDRIVE,
    PURCHASE_ORDER_WORKFLOW: authEnv.PURCHASE_ORDER_WORKFLOW,
    EVENTS_QUEUE: authEnv.EVENTS_QUEUE,
  };
  const confirmationGate: ConfirmationGate = createConfirmationGate(
    authEnv.REQUEST_STATE_SECRET,
    tenant
  );

  registerWidgetResources(server, tokenScopes);
  registerWhoAmITool(server, env.DB, tenant);
  registerListMyCompaniesTool(server, env.DB, tenant);
  registerListCompanyMembersTool(server, env.DB, tenant);
  registerInviteMemberTool(
    server,
    env.DB,
    getAuth,
    baseURL,
    authEnv.USER_STATE,
    tenant,
    confirmationGate
  );
  registerUpdateMemberRoleTool(
    server,
    env.DB,
    getAuth,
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
  const businessDeps: BusinessToolDeps = {
    db: env.DB,
    bindings: dbBindings,
    userStateNamespace: authEnv.USER_STATE,
    tenant,
    tokenScopes,
    confirmationGate,
  };
  registerInventoryTools(server, businessDeps);
  registerWarehouseTools(server, businessDeps);
  registerPurchasingTools(server, businessDeps);
  registerAdjustmentTools(server, businessDeps);
  registerCompanyOpsTools(server, businessDeps, authEnv.TENANT_SETTINGS);
  registerEventsExtension(server, {
    db: env.DB,
    bindings: dbBindings,
    tenantEventsNamespace: authEnv.TENANT_EVENTS,
    userStateNamespace: authEnv.USER_STATE,
    tenant,
    scopes: tokenScopes,
  });

  return server;
}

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
