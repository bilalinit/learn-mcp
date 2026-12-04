import {
  type McpRequestContext,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import {
  CORS_ALLOW_HEADERS,
  CORS_EXPOSE_HEADERS,
  MCP_ALLOW_METHODS,
} from "./auth/guard";
import type { TenantContext } from "./auth/tenant";
import { registerAnswerBusinessQuestionTool } from "./tools/answer-business-question";
import { registerCompareDesignsTool } from "./tools/compare-designs";
import { registerCreateOrderTool } from "./tools/create-order";
import { registerDescribeSchemaTool } from "./tools/describe-schema";
import { registerGetSalesSummaryTool } from "./tools/get-sales-summary";
import { registerListCompanyMembersTool } from "./tools/list-company-members";
import { registerListOrdersTool } from "./tools/list-orders";
import { registerWhoAmITool } from "./tools/who-am-i";

function getTenantFromRequestContext(reqCtx: McpRequestContext): TenantContext {
  const extra = reqCtx.authInfo?.extra as { tenant?: TenantContext } | undefined;
  if (!extra?.tenant) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Authenticated tenant context is missing for this MCP request."
    );
  }
  return extra.tenant;
}

/**
 * Factory called by createMcpHandler on every incoming authenticated HTTP request
 * so each request gets an isolated McpServer bound to the verified caller & company.
 */
export function createServer(reqCtx: McpRequestContext): McpServer {
  const tenant = getTenantFromRequestContext(reqCtx);

  // Stateless Workers share one module-level handler and InMemoryServerEventBus across the
  // entire isolate. NEVER call module-level `handler.notify.*` from tenant-scoped mutations or
  // advertise listChanged=true here, because SDK notifications broadcast across all callers.
  const server = new McpServer(
    {
      name: "learn-mcp-step-06",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: { listChanged: false },
      },
    }
  );

  registerWhoAmITool(server, tenant);
  registerListCompanyMembersTool(server, env.DB, tenant);
  registerDescribeSchemaTool(server, env.DB, env.HYPERDRIVE, tenant);
  registerAnswerBusinessQuestionTool(server, env.DB, env.HYPERDRIVE, tenant);
  registerCompareDesignsTool(server, env.DB, env.HYPERDRIVE, tenant);
  registerListOrdersTool(server, env.DB, env.HYPERDRIVE, tenant);
  registerGetSalesSummaryTool(server, env.DB, env.HYPERDRIVE, tenant);
  registerCreateOrderTool(server, env.DB, env.HYPERDRIVE, tenant);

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
