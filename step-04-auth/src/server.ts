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
import { registerSummarizeNotesPrompt } from "./prompts/summarize-notes";
import { registerAccountNoteResource } from "./resources/account-note";
import { registerCreateNoteTool } from "./tools/create-note";
import { registerDeleteNoteTool } from "./tools/delete-note";
import { registerGetNoteTool } from "./tools/get-note";
import { registerListCompanyMembersTool } from "./tools/list-company-members";
import { registerListNotesTool } from "./tools/list-notes";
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
  const scope = { orgId: tenant.orgId, userId: tenant.userId };

  // Stateless Workers share one module-level handler and InMemoryServerEventBus across the
  // entire isolate. NEVER call module-level `handler.notify.*` from tenant-scoped mutations or
  // advertise listChanged=true here, because SDK notifications broadcast across all callers.
  const server = new McpServer(
    {
      name: "learn-mcp-step-04",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
      },
    }
  );

  registerWhoAmITool(server, tenant);
  registerListNotesTool(server, env.NOTES, scope);
  registerGetNoteTool(server, env.NOTES, scope);
  registerCreateNoteTool(server, env.NOTES, scope);
  registerDeleteNoteTool(server, env.NOTES, scope);
  registerListCompanyMembersTool(server, env.DB, tenant);
  registerAccountNoteResource(server, env.NOTES, scope);
  registerSummarizeNotesPrompt(server);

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
