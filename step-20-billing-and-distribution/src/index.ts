import {billingPage} from "./billing/pages";
import {serverMode as billingMode} from "./billing/distribution";
import {webhook} from "./billing/webhook";
export { CompanyUsage } from "./do/company-usage";
import {
  AUTH_BASE_PATH,
  type AuthEnv,
  type AuthInstance,
  type CreateAuthOverrides,
  createAuth,
  resolveAuthSecret,
  resolveBaseUrl,
} from "./auth/auth";
import {
  MCP_ALLOW_METHODS,
  handleMcpRequest,
  internalJsonRpcResponse,
  preflightResponse,
  withCorsHeaders,
} from "./auth/guard";
import { configurationErrorHtmlResponse, handleAuthPageRequest } from "./auth/pages";
import { logOperationError } from "./db/redact";
import { inHttpSpan, withTracing } from "./observability/trace";
import { observeToolRequest, type McpRequestAudit } from "./security/audit";
import { declaredMcpBodyTooLarge, mcpBodyTooLargeResponse } from "./security/mcp-body";
import { handleEventsQueueBatch } from "./events/consumer";
import { queueNames } from "./deployment";
import { handleOrderImportQueueBatch } from "./queues/consumer";
import { handler } from "./server";
import { TenantEvents } from "./do/company-events";
import { UserState } from "./do/user-state";

export { handler, TenantEvents, UserState };
export { GenerateSalesReportWorkflow } from "./workflows/sales-report";

const AUTH_ALLOW_METHODS = "GET, POST, HEAD, OPTIONS";
const AUTH_PAGE_ROUTES = new Set([
  "/sign-in",
  "/select-organization",
  "/consent",
  "/accept-invitation",
  "/auth-error",
  `${AUTH_BASE_PATH}/error`,
]);
const WELL_KNOWN_ROOT_ALIASES = new Set([
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration",
]);
const CORS_PUBLIC_OAUTH_PATHS = new Set([
  `${AUTH_BASE_PATH}/oauth2/token`,
  `${AUTH_BASE_PATH}/oauth2/register`,
  `${AUTH_BASE_PATH}/oauth2/userinfo`,
  `${AUTH_BASE_PATH}/oauth2/introspect`,
  `${AUTH_BASE_PATH}/oauth2/revoke`,
  `${AUTH_BASE_PATH}/jwks`,
]);

const isCorsPublicOAuthEndpoint = (pathname: string): boolean =>
  CORS_PUBLIC_OAUTH_PATHS.has(pathname) ||
  pathname.startsWith(`${AUTH_BASE_PATH}/.well-known/`);

const isCacheablePublicAuthEndpoint = (pathname: string): boolean =>
  pathname === `${AUTH_BASE_PATH}/jwks` ||
  pathname.startsWith(`${AUTH_BASE_PATH}/.well-known/`);

const isKnownAppRoute = (pathname: string): boolean =>
  pathname === "/mcp" ||
  pathname.startsWith("/.well-known/") ||
  AUTH_PAGE_ROUTES.has(pathname) ||
  pathname === AUTH_BASE_PATH ||
  pathname.startsWith(`${AUTH_BASE_PATH}/`);

function genericServerErrorResponse(
  request: Request,
  pathname: string,
  errorCode: string,
  errorDescription: string
): Response {
  if (AUTH_PAGE_ROUTES.has(pathname)) {
    const htmlErr = configurationErrorHtmlResponse();
    return request.method === "HEAD"
      ? new Response(null, { status: htmlErr.status, headers: htmlErr.headers })
      : htmlErr;
  }

  if (pathname === "/mcp") {
    return withCorsHeaders(internalJsonRpcResponse(), {
      allowOrigin: "*",
      allowMethods: MCP_ALLOW_METHODS,
      noStore: true,
    });
  }

  const isPublicCors =
    pathname.startsWith("/.well-known/") || isCorsPublicOAuthEndpoint(pathname);
  return withCorsHeaders(
    Response.json({ error: errorCode, error_description: errorDescription }, { status: 500 }),
    { allowOrigin: isPublicCors ? "*" : undefined, allowMethods: AUTH_ALLOW_METHODS, noStore: true }
  );
}

async function handleWellKnownRequest(
  request: Request,
  pathname: string,
  getAuth: () => AuthInstance
): Promise<Response> {
  // Fallback aliases for clients probing root /.well-known/oauth-authorization-server
  // or /.well-known/openid-configuration instead of reading authorization_servers from RFC 9728.
  let targetRequest = request;
  if (WELL_KNOWN_ROOT_ALIASES.has(pathname)) {
    const aliasUrl = new URL(request.url);
    aliasUrl.pathname = `${AUTH_BASE_PATH}${pathname}`;
    targetRequest = new Request(aliasUrl.toString(), request);
  }

  return withCorsHeaders(await getAuth().handler(targetRequest), {
    allowOrigin: "*",
    allowMethods: "GET, HEAD, OPTIONS",
  });
}

async function handleAuthApiRequest(
  request: Request,
  pathname: string,
  getAuth: () => AuthInstance
): Promise<Response> {
  return withCorsHeaders(await getAuth().handler(request), {
    allowOrigin: isCorsPublicOAuthEndpoint(pathname) ? "*" : undefined,
    allowMethods: AUTH_ALLOW_METHODS,
    noStore: !isCacheablePublicAuthEndpoint(pathname),
  });
}

/**
 * Create the Worker fetch handler, accepting optional overrides (for example a
 * guarded CIMD fetcher in tests) while preserving production security defaults.
 */
export function createAppFetch(overrides?: CreateAuthOverrides) {
  async function dispatch(
    request: Request,
    envArg: AuthEnv,
    pathname: string,
    requestId: string,
    audit: McpRequestAudit
  ): Promise<Response> {
    if (pathname === "/mcp" && declaredMcpBodyTooLarge(request)) {
      return withCorsHeaders(mcpBodyTooLargeResponse(), {
        allowOrigin: "*",
        allowMethods: MCP_ALLOW_METHODS,
        noStore: true,
      });
    }

    if (
      request.method === "OPTIONS" &&
      (pathname === "/mcp" || pathname.startsWith("/.well-known/") || isCorsPublicOAuthEndpoint(pathname))
    ) {
      return preflightResponse(pathname === "/mcp" ? MCP_ALLOW_METHODS : AUTH_ALLOW_METHODS);
    }

    if (!isKnownAppRoute(pathname)) {
      return new Response("Not Found", { status: 404 });
    }

    // Step 20 edge rate limits (SECURITY.md R9): per-IP buckets for the auth
    // surface and for /mcp itself, so unauthenticated floods are shed before
    // token verification work. Only enforced when Cloudflare supplies a
    // client IP (always in production; absent in local/tests, where the
    // per-user Durable Object limiter still guards authenticated writes).
    // A limiter *error* fails open (availability); a refused verdict is 429.
    const edgeLimiter =
      pathname === AUTH_BASE_PATH || pathname.startsWith(`${AUTH_BASE_PATH}/`)
        ? envArg.AUTH_RATE_LIMIT
        : pathname === "/mcp"
          ? envArg.MCP_RATE_LIMIT
          : undefined;
    const clientIp = request.headers.get("cf-connecting-ip");
    if (edgeLimiter && clientIp) {
      let limited = false;
      try {
        limited = !(await edgeLimiter.limit({ key: clientIp })).success;
      } catch {
        limited = false;
      }
      if (limited) {
        if (pathname === "/mcp") {
          return withCorsHeaders(
            Response.json(
              {
                jsonrpc: "2.0",
                error: {
                  code: -32029,
                  message: "Rate limit exceeded. Please retry later.",
                },
                id: null,
              },
              { status: 429, headers: { "Retry-After": "60" } }
            ),
            { allowOrigin: "*", allowMethods: MCP_ALLOW_METHODS, noStore: true }
          );
        }
        return withCorsHeaders(
          Response.json(
            {
              error: "rate_limited",
              error_description: "Too many requests. Please retry later.",
            },
            { status: 429, headers: { "Retry-After": "60" } }
          ),
          { allowOrigin: "*", allowMethods: AUTH_ALLOW_METHODS, noStore: true }
        );
      }
    }

    let baseURL: string;
    try {
      baseURL = resolveBaseUrl(envArg, request.url);
      resolveAuthSecret(envArg);
    } catch (error) {
      logOperationError("Worker configuration", error, requestId);
      return genericServerErrorResponse(
        request,
        pathname,
        "server_configuration_error",
        "The server is temporarily unavailable due to a configuration error."
      );
    }

    let cachedAuth: AuthInstance | undefined;
    const getAuth = () => (cachedAuth ??= createAuth(envArg, baseURL, overrides));

    try {
      if (pathname.startsWith("/.well-known/")) {
        return await handleWellKnownRequest(request, pathname, getAuth);
      }

      const authPageResponse = await handleAuthPageRequest(request, envArg, getAuth);
      if (authPageResponse !== null) {
        return authPageResponse;
      }

      if (pathname.startsWith(`${AUTH_BASE_PATH}/`) || pathname === AUTH_BASE_PATH) {
        return await handleAuthApiRequest(request, pathname, getAuth);
      }

      return await handleMcpRequest(request, envArg, baseURL, getAuth, handler, requestId, audit);
    } catch (error) {
      logOperationError("Worker request", error, requestId);
      return genericServerErrorResponse(
        request,
        pathname,
        "server_error",
        "An unexpected internal error occurred."
      );
    }
  }

  return (request: Request, envArg: AuthEnv, ctx?: ExecutionContext): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const requestId = crypto.randomUUID();
    return withTracing(ctx?.tracing, () => {
      if (pathname !== "/mcp") {
        const name = isKnownAppRoute(pathname) ? "auth.request" : "http.request";
        return inHttpSpan(name, { requestId }, () =>
          dispatch(request, envArg, pathname, requestId, { setActor() {}, inspectBody() {} })
        );
      }
      return observeToolRequest(
        request,
        requestId,
        () => resolveAuthSecret(envArg),
        (audit) => inHttpSpan("mcp.request", { requestId }, () =>
          dispatch(request, envArg, pathname, requestId, audit)
        ),
        ctx ? (task) => ctx.waitUntil(task) : undefined
      );
    });
  };
}

const defaultAppFetch = createAppFetch();

export default {
  fetch(request: Request, envArg: AuthEnv, ctx: ExecutionContext): Promise<Response> {
    if(new URL(request.url).pathname.startsWith('/billing/')){ const page=billingPage(request,billingMode(envArg as Env)==='private');if(page)return Promise.resolve(page); }
    return webhook(request,envArg).then(result=>result??defaultAppFetch(request,envArg,ctx));
  },
  async queue(
    batch: MessageBatch<unknown>,
    envArg: AuthEnv,
    ctx: ExecutionContext
  ): Promise<void> {
    const queues = queueNames(envArg.WORKER_NAME);
    await withTracing(ctx.tracing, () => {
      switch (batch.queue) {
        case queues.events:
        case queues.eventsDlq:
          return handleEventsQueueBatch(batch, envArg);
        case queues.orderImports:
        case queues.orderImportsDlq:
          return handleOrderImportQueueBatch(batch, envArg);
        default:
          throw new Error("Queue does not belong to this Step 20 Worker.");
      }
    });
  },
} satisfies ExportedHandler<AuthEnv>;
