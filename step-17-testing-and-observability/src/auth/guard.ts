import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { logTenantError } from "../db/redact";
import {
  logToolCallAudit,
  parseToolCallAudit,
  parseToolCallAuditFromSse,
} from "../security/audit";
import {
  AUTH_BASE_PATH,
  type AuthEnv,
  type AuthInstance,
  lookupCompanyMemberContext,
} from "./auth";
import { type TenantContext, extractVerifiedTenantClaims } from "./tenant";

export const CORS_ALLOW_HEADERS =
  "Content-Type, Accept, Authorization, DPoP, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name";
export const CORS_EXPOSE_HEADERS = "WWW-Authenticate, mcp-session-id";
export const MCP_ALLOW_METHODS = "GET, POST, DELETE, OPTIONS";

export interface McpFetchHandler {
  fetch(
    request: Request,
    options?: { authInfo?: AuthInfo }
  ): Promise<Response>;
}

type AuthScheme = "Bearer" | "DPoP";

function applyCorsHeaders(
  headers: Headers,
  allowOrigin: string,
  allowMethods: string
): void {
  headers.set("Access-Control-Allow-Origin", allowOrigin);
  headers.set("Access-Control-Allow-Methods", allowMethods);
  headers.set("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
  headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
  headers.set("Access-Control-Max-Age", "86400");
}

/**
 * Clone a Response with explicit CORS and optional `no-store` cache headers.
 */
export function withCorsHeaders(
  response: Response,
  options: {
    allowOrigin?: string;
    allowMethods: string;
    noStore?: boolean;
  }
): Response {
  const headers = new Headers(response.headers);
  if (options.allowOrigin !== undefined) {
    applyCorsHeaders(headers, options.allowOrigin, options.allowMethods);
  }
  if (options.noStore) {
    headers.set("Cache-Control", "no-store");
    headers.set("Pragma", "no-cache");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Build a 204 CORS preflight response for the given allowed HTTP methods.
 */
export function preflightResponse(allowMethods: string): Response {
  const headers = new Headers();
  applyCorsHeaders(headers, "*", allowMethods);
  return new Response(null, { status: 204, headers });
}

function isValidPresentOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null || origin === "") {
    return true;
  }
  if (origin === "null") {
    return false;
  }
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function extractAuthorizationHeader(
  headerValue: string | null
): { scheme: AuthScheme; token: string } | null {
  if (!headerValue) {
    return null;
  }
  const match = /^(Bearer|DPoP)\s+(\S+)$/i.exec(headerValue.trim());
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return {
    scheme: match[1].toLowerCase() === "dpop" ? "DPoP" : "Bearer",
    token: match[2],
  };
}

function hasValidAtJwtType(rawToken: string): boolean {
  const dotIdx = rawToken.indexOf(".");
  if (dotIdx <= 0) {
    return false;
  }
  const encodedHeader = rawToken.slice(0, dotIdx);
  try {
    const base64 = encodedHeader.replace(/-/g, "+").replace(/_/g, "/");
    const pad = base64.length % 4 === 0 ? "" : "=".repeat(4 - (base64.length % 4));
    const binary = atob(base64 + pad);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { typ?: unknown };
    if (typeof parsed.typ !== "string") {
      return false;
    }
    const normalized = parsed.typ.toLowerCase();
    return normalized === "at+jwt" || normalized === "application/at+jwt";
  } catch {
    return false;
  }
}

function jsonRpcHttpError(
  status: number,
  code: number,
  message: string,
  extraHeaders?: Record<string, string>
): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    },
    {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        Pragma: "no-cache",
        ...extraHeaders,
      },
    }
  );
}

function invalidAtJwtTypeResponse(baseURL: string, scheme: AuthScheme): Response {
  const description = "Access token typ header must be at+jwt.";
  const resourceMetadataUrl = `${baseURL}/.well-known/oauth-protected-resource/mcp`;
  const wwwAuthenticate =
    scheme === "DPoP"
      ? `DPoP error="invalid_token", error_description="${description}", algs="ES256 PS256 RS256 EdDSA"`
      : `Bearer error="invalid_token", error_description="${description}", resource_metadata="${resourceMetadataUrl}"`;
  return jsonRpcHttpError(401, -32000, description, {
    "WWW-Authenticate": wwwAuthenticate,
  });
}

function forbiddenJsonRpcResponse(message: string): Response {
  return jsonRpcHttpError(403, -32000, message);
}

/**
 * Return a generic HTTP 500 JSON-RPC error response with `no-store` caching headers.
 */
export function internalJsonRpcResponse(): Response {
  return jsonRpcHttpError(500, -32603, "Internal server error.");
}

/**
 * Enforce browser Origin checks, OAuth `at+jwt` verification via `requireMcpAuth`,
 * and per-request live D1 membership checks before dispatching to the MCP handler.
 */
export async function handleMcpRequest(
  request: Request,
  envArg: AuthEnv,
  baseURL: string,
  getAuth: () => AuthInstance,
  mcpHandler: McpFetchHandler
): Promise<Response> {
  if (!isValidPresentOrigin(request)) {
    return withCorsHeaders(
      jsonRpcHttpError(403, -32000, "Invalid Origin header."),
      {
        allowOrigin: "*",
        allowMethods: MCP_ALLOW_METHODS,
        noStore: true,
      }
    );
  }

  const resource = `${baseURL}/mcp`;
  const issuer = `${baseURL}${AUTH_BASE_PATH}`;
  const protectedHandler = requireMcpAuth(
    getAuth(),
    async (req, claims) => {
      const authHeader = extractAuthorizationHeader(req.headers.get("authorization"));
      if (!authHeader || !hasValidAtJwtType(authHeader.token)) {
        return invalidAtJwtTypeResponse(baseURL, authHeader?.scheme ?? "Bearer");
      }

      const verifiedScope = extractVerifiedTenantClaims(claims);
      if (!verifiedScope) {
        return forbiddenJsonRpcResponse(
          "Access denied: verified token is missing required user or company claims."
        );
      }

      const requestId = crypto.randomUUID();

      // Re-verify live D1 membership, role, and tenant tier on every request (never trust cached roles).
      let tenant: TenantContext | null;
      try {
        tenant = await lookupCompanyMemberContext(
          envArg.DB,
          verifiedScope.userId,
          verifiedScope.orgId,
          requestId
        );
      } catch (error) {
        logTenantError(
          "Failed to verify company membership in D1:",
          {
            orgId: verifiedScope.orgId,
            userId: verifiedScope.userId,
            requestId,
          },
          error
        );
        return internalJsonRpcResponse();
      }
      if (!tenant) {
        return forbiddenJsonRpcResponse(
          "Forbidden: caller is not an active member of the authorized company."
        );
      }

      const rawScopes =
        typeof claims.scope === "string"
          ? claims.scope.split(/\s+/).filter(Boolean)
          : [];
      const authInfo: AuthInfo = {
        token: authHeader.token,
        clientId:
          typeof claims.azp === "string"
            ? claims.azp
            : typeof claims.client_id === "string"
              ? claims.client_id
              : "",
        scopes: rawScopes,
        ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
        resource: new URL(resource),
        extra: { tenant, baseURL },
      };

      // Step 17 audit (SECURITY.md R10): record one `tool_call` line per
      // authenticated tools/call — tool name + coarse outcome only, never
      // arguments or payloads. Audit must never break the request it records,
      // so every failure here is swallowed after the response is produced.
      let auditRequestJson: unknown;
      try {
        auditRequestJson = JSON.parse(await req.clone().text());
      } catch {
        auditRequestJson = undefined;
      }
      const mcpResponse = await mcpHandler.fetch(req, { authInfo });
      try {
        const contentType = mcpResponse.headers.get("content-type") ?? "";
        // L3/L5: streamed tools/call responses are audited too — parse the
        // JSON-RPC result frame out of the SSE body (clone read; the
        // original response streams to the client untouched).
        const parsed = contentType.includes("application/json")
          ? parseToolCallAudit(
              auditRequestJson,
              JSON.parse(await mcpResponse.clone().text()) as unknown
            )
          : contentType.includes("text/event-stream")
            ? parseToolCallAuditFromSse(
                auditRequestJson,
                await mcpResponse.clone().text()
              )
            : undefined;
        if (parsed) {
          logToolCallAudit({
            orgId: tenant.orgId,
            userId: tenant.userId,
            tool: parsed.tool,
            outcome: parsed.outcome,
            requestId,
          });
        }
      } catch {
        // Intentionally ignored: auditing is best-effort and must not fail calls.
      }
      return mcpResponse;
    },
    {
      resource,
      issuer,
    }
  );

  const mcpResponse = await protectedHandler(request);
  return withCorsHeaders(mcpResponse, {
    allowOrigin: "*",
    allowMethods: MCP_ALLOW_METHODS,
    noStore: true,
  });
}
