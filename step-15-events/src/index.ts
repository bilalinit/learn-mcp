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
import { redactConnectionStrings } from "./db/redact";
import { handleEventsQueueBatch } from "./events/consumer";
import { EVENTS_DLQ_NAME, EVENTS_QUEUE_NAME } from "./events/types";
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
  return async (request: Request, envArg: AuthEnv): Promise<Response> => {
    const { pathname } = new URL(request.url);

    if (
      request.method === "OPTIONS" &&
      (pathname === "/mcp" || pathname.startsWith("/.well-known/") || isCorsPublicOAuthEndpoint(pathname))
    ) {
      return preflightResponse(pathname === "/mcp" ? MCP_ALLOW_METHODS : AUTH_ALLOW_METHODS);
    }

    if (!isKnownAppRoute(pathname)) {
      return new Response("Not Found", { status: 404 });
    }

    let baseURL: string;
    try {
      baseURL = resolveBaseUrl(envArg, request.url);
      resolveAuthSecret(envArg);
    } catch (error) {
      console.error("Server configuration error:", redactConnectionStrings(error));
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

      return await handleMcpRequest(request, envArg, baseURL, getAuth, handler);
    } catch (error) {
      console.error("Unhandled Worker request error:", redactConnectionStrings(error));
      return genericServerErrorResponse(
        request,
        pathname,
        "server_error",
        "An unexpected internal error occurred."
      );
    }
  };
}

const defaultAppFetch = createAppFetch();

export default {
  fetch(request: Request, envArg: AuthEnv, _ctx: ExecutionContext): Promise<Response> {
    return defaultAppFetch(request, envArg);
  },
  async queue(
    batch: MessageBatch<unknown>,
    envArg: AuthEnv,
    _ctx: ExecutionContext
  ): Promise<void> {
    if (batch.queue === EVENTS_QUEUE_NAME || batch.queue === EVENTS_DLQ_NAME) {
      await handleEventsQueueBatch(batch, envArg);
      return;
    }
    await handleOrderImportQueueBatch(batch, envArg);
  },
} satisfies ExportedHandler<AuthEnv>;
