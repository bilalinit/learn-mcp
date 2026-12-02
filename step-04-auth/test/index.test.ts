/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  SELF,
  applyD1Migrations,
  env,
} from "cloudflare:test";
import { signJWT } from "better-auth/plugins";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AuthEnv,
  createAuth,
  resolveBaseUrl,
} from "../src/auth/auth";
import {
  MAX_CIMD_RESPONSE_BYTES,
  createWorkersCimdFetch,
} from "../src/auth/cimd";
import { serializeInlineJson } from "../src/auth/pages";
import {
  ORG_ID_CLAIM,
  tenantNoteKey,
  tenantNotePrefix,
  validateTenantSegment,
} from "../src/auth/tenant";
import { createAppFetch } from "../src/index";
import { formatNoteText } from "../src/notes/format";
import {
  MAX_PREVIEW_CHARS,
  NOTE_ID_REGEX,
  NOTE_TAGS,
  NOTE_URI_PREFIX,
  noteUri,
} from "../src/notes/schemas";

const PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost";
const RESOURCE_URL = `${BASE_URL}/mcp`;

type JsonRpcResponse<T> = {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
};

type CallToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

type ListedTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: {
    properties?: Record<string, { description?: string }>;
  };
  outputSchema?: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

type ListToolsResult = {
  tools: ListedTool[];
};

type DiscoverResult = {
  supportedVersions: string[];
  capabilities: {
    tools?: { listChanged?: boolean };
    resources?: { listChanged?: boolean; subscribe?: boolean };
    prompts?: { listChanged?: boolean };
  };
};

type ListedResource = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type ListResourcesResult = {
  resources: ListedResource[];
};

type ListedResourceTemplate = {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type ListResourceTemplatesResult = {
  resourceTemplates: ListedResourceTemplate[];
};

type ReadResourceResult = {
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
  }>;
};

type ListedPrompt = {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
};

type ListPromptsResult = {
  prompts: ListedPrompt[];
};

type GetPromptResult = {
  description?: string;
  messages: Array<{
    role: string;
    content: { type: string; text?: string };
  }>;
};

type SseNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
};

type TokenBundle = {
  accessToken: string;
  refreshToken?: string;
  userId: string;
  orgId: string;
  clientId: string;
  cookieHeader: string;
};

class CookieJar {
  private readonly cookies = new Map<string, string>();

  updateFromResponse(response: Response): void {
    const headers = response.headers as Headers & {
      getSetCookie?: () => string[];
    };
    const rawCookies =
      typeof headers.getSetCookie === "function"
        ? headers.getSetCookie()
        : response.headers.get("set-cookie")
          ? [response.headers.get("set-cookie")!]
          : [];

    for (const raw of rawCookies) {
      const pair = raw.split(";", 1)[0]?.trim();
      if (!pair) continue;
      const eqIdx = pair.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (value === "" || value.toLowerCase() === "deleted") {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = toBase64Url(verifierBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

function decodeJwtPayloadUnsafe(token: string): Record<string, unknown> {
  const payloadB64 = token.split(".")[1] ?? "";
  const normalized = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const json = atob(normalized + pad);
  return JSON.parse(json) as Record<string, unknown>;
}

async function callWorker(
  fetchFn: (request: Request) => Promise<Response>,
  url: string,
  init: RequestInit,
  jar?: CookieJar
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (jar) {
    const cookie = jar.toHeader();
    if (cookie.length > 0 && !headers.has("Cookie")) {
      headers.set("Cookie", cookie);
    }
  }
  const response = await fetchFn(new Request(url, { ...init, headers }));
  jar?.updateFromResponse(response);
  return response;
}

async function registerDcrClient(
  fetchFn: (request: Request) => Promise<Response>,
  redirectUri: string,
  clientName = "Test DCR Client"
): Promise<string> {
  const res = await fetchFn(
    new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    })
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string };
  expect(body.client_id).toBeTruthy();
  return body.client_id;
}

async function signUpUser(
  fetchFn: (request: Request) => Promise<Response>,
  input: {
    name: string;
    email: string;
    password: string;
    companyName?: string;
  }
): Promise<{ userId: string; jar: CookieJar }> {
  const jar = new CookieJar();
  const res = await callWorker(
    fetchFn,
    `${BASE_URL}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        name: input.name,
        email: input.email,
        password: input.password,
        ...(input.companyName !== undefined
          ? { companyName: input.companyName }
          : {}),
      }),
    },
    jar
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as { user: { id: string } };
  expect(data.user.id).toBeTruthy();
  return { userId: data.user.id, jar };
}

async function authorizeAndExchangeToken(
  fetchFn: (request: Request) => Promise<Response>,
  jar: CookieJar,
  options: {
    clientId: string;
    redirectUri: string;
    scopes?: string;
    selectOrganizationId?: string;
    prompt?: string;
  }
): Promise<TokenBundle> {
  const pkce = await generatePkce();
  const state = "state_" + crypto.randomUUID().slice(0, 8);
  const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", options.clientId);
  authUrl.searchParams.set("redirect_uri", options.redirectUri);
  authUrl.searchParams.set(
    "scope",
    options.scopes ?? "openid profile email offline_access mcp:tools"
  );
  authUrl.searchParams.set("code_challenge", pkce.challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", RESOURCE_URL);
  authUrl.searchParams.set("state", state);
  if (options.prompt) {
    authUrl.searchParams.set("prompt", options.prompt);
  }

  let nextRes = await callWorker(
    fetchFn,
    authUrl.toString(),
    { method: "GET", redirect: "manual" },
    jar
  );
  expect(nextRes.status).toBe(302);
  let location = new URL(nextRes.headers.get("location")!, BASE_URL);

  if (location.pathname === "/select-organization") {
    const pageRes = await callWorker(
      fetchFn,
      location.toString(),
      { method: "GET" },
      jar
    );
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("cache-control")).toBe("no-store");

    const targetOrgId = options.selectOrganizationId;
    expect(targetOrgId).toBeTruthy();

    const setActiveRes = await callWorker(
      fetchFn,
      `${BASE_URL}/api/auth/organization/set-active`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: BASE_URL },
        body: JSON.stringify({ organizationId: targetOrgId }),
      },
      jar
    );
    expect(setActiveRes.status).toBe(200);
    expect(setActiveRes.headers.get("cache-control")).toBe("no-store");
    expect(setActiveRes.headers.get("pragma")).toBe("no-cache");
    await setActiveRes.text();

    const contRes = await callWorker(
      fetchFn,
      `${BASE_URL}/api/auth/oauth2/continue`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
        },
        body: JSON.stringify({
          postLogin: true,
          oauth_query: location.search.slice(1),
        }),
      },
      jar
    );
    expect(contRes.status).toBe(200);
    const contJson = (await contRes.json()) as { redirect: boolean; url: string };
    expect(contJson.redirect).toBe(true);
    location = new URL(contJson.url, BASE_URL);
  }

  if (location.pathname === "/consent") {
    const consentPage = await callWorker(
      fetchFn,
      location.toString(),
      { method: "GET" },
      jar
    );
    expect(consentPage.status).toBe(200);
    expect(consentPage.headers.get("cache-control")).toBe("no-store");

    const consentRes = await callWorker(
      fetchFn,
      `${BASE_URL}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: location.search.slice(1),
        }),
      },
      jar
    );
    expect(consentRes.status).toBe(200);
    expect(consentRes.headers.get("cache-control")).toBe("no-store");
    const consentJson = (await consentRes.json()) as {
      redirect: boolean;
      url: string;
    };
    expect(consentJson.redirect).toBe(true);
    location = new URL(consentJson.url, BASE_URL);
  }

  expect(location.toString().startsWith(options.redirectUri)).toBe(true);
  expect(location.searchParams.get("state")).toBe(state);
  expect(location.searchParams.get("iss")).toBe(`${BASE_URL}/api/auth`);
  const code = location.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await fetchFn(
    new Request(`${BASE_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: options.redirectUri,
        client_id: options.clientId,
        code_verifier: pkce.verifier,
        resource: RESOURCE_URL,
      }),
    })
  );
  expect(tokenRes.status).toBe(200);
  expect(tokenRes.headers.get("cache-control")).toBe("no-store");
  const tokenJson = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    token_type: string;
  };
  expect(tokenJson.access_token).toBeTruthy();
  expect(tokenJson.expires_in).toBe(900);

  const claims = decodeJwtPayloadUnsafe(tokenJson.access_token);
  expect(Number(claims.exp) - Number(claims.iat)).toBe(900);
  return {
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token,
    userId: String(claims.sub),
    orgId: String(claims[ORG_ID_CLAIM]),
    clientId: options.clientId,
    cookieHeader: jar.toHeader(),
  };
}

async function provisionUserWithToken(
  input: {
    name: string;
    email: string;
    password?: string;
    companyName?: string;
    redirectUri?: string;
  },
  fetchFn: (request: Request) => Promise<Response> = (r) => SELF.fetch(r)
): Promise<TokenBundle> {
  const redirectUri =
    input.redirectUri ?? "https://claude.ai/api/mcp/auth_callback";
  const clientId = await registerDcrClient(fetchFn, redirectUri, "Claude Test");
  const { jar } = await signUpUser(fetchFn, {
    name: input.name,
    email: input.email,
    password: input.password ?? "StrongPass!2026",
    companyName: input.companyName,
  });
  return authorizeAndExchangeToken(fetchFn, jar, {
    clientId,
    redirectUri,
  });
}

function deriveMcpName(
  method: string,
  params: Record<string, unknown>,
  explicitName?: string
): string | undefined {
  if (explicitName !== undefined) {
    return explicitName;
  }
  if (method === "prompts/get" && typeof params.name === "string") {
    return params.name;
  }
  if (method === "resources/read" && typeof params.uri === "string") {
    return params.uri;
  }
  return undefined;
}

function buildMcpRequest(
  id: number,
  method: string,
  params: Record<string, unknown>,
  token?: string,
  mcpName?: string,
  signal?: AbortSignal
): Request {
  const resolvedName = deriveMcpName(method, params, mcpName);
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (token !== undefined) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (resolvedName !== undefined) {
    headers["Mcp-Name"] = resolvedName;
  }

  return new Request(RESOURCE_URL, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

async function postMcp<T>(
  id: number,
  method: string,
  params: Record<string, unknown>,
  token?: string,
  mcpName?: string,
  fetchFn: (request: Request) => Promise<Response> = (r) => SELF.fetch(r)
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
  const response = await fetchFn(
    buildMcpRequest(id, method, params, token, mcpName)
  );
  const body = (await response.json()) as JsonRpcResponse<T>;
  return { status: response.status, headers: response.headers, body };
}

async function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
  token: string,
  fetchFn: (request: Request) => Promise<Response> = (r) => SELF.fetch(r)
): Promise<{ status: number; body: JsonRpcResponse<CallToolResult> }> {
  const res = await postMcp<CallToolResult>(
    id,
    "tools/call",
    { name, arguments: args },
    token,
    name,
    fetchFn
  );
  return { status: res.status, body: res.body };
}

function createSseReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  async function nextMessage(): Promise<SseNotification> {
    while (true) {
      const separatorIndex = buffer.indexOf("\n\n");
      if (separatorIndex !== -1) {
        const frame = buffer.slice(0, separatorIndex);
        buffer = buffer.slice(separatorIndex + 2);
        const dataLines = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim());
        if (dataLines.length === 0) {
          continue;
        }
        return JSON.parse(dataLines.join("\n")) as SseNotification;
      }

      const { done, value } = await reader.read();
      if (done) {
        throw new Error("SSE stream closed before receiving expected message");
      }
      buffer += decoder.decode(value, { stream: true });
    }
  }

  async function close(): Promise<void> {
    await reader.cancel().catch(() => {});
  }

  return { nextMessage, close };
}

async function clearKvAndDb(): Promise<void> {
  let cursor: string | undefined;
  while (true) {
    const page = await env.NOTES.list({
      ...(cursor !== undefined ? { cursor } : {}),
    });
    await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
    if (page.list_complete) {
      break;
    }
    cursor = page.cursor;
  }

  const tablesToClear = [
    "oauthAccessToken",
    "oauthRefreshToken",
    "oauthConsent",
    "oauthClientResource",
    "oauthClient",
    "oauthResource",
    "oauthClientAssertion",
    "invitation",
    "member",
    "organization",
    "session",
    "account",
    "verification",
    "user",
    "jwks",
  ];
  await env.DB.batch(
    tablesToClear.map((table) => env.DB.prepare(`DELETE FROM "${table}"`))
  );
}

describe("learn-mcp-step-04 OAuth + multi-tenant MCP server", () => {
  beforeAll(async () => {
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: D1Migration[] }
    ).TEST_MIGRATIONS;
    await applyD1Migrations(env.DB, migrations);
  });

  beforeEach(async () => {
    await clearKvAndDb();
  });

  it("rejects unauthenticated, tampered, wrong-audience, and non-at+jwt /mcp requests with 401 WWW-Authenticate and enforces CORS/no-store", async () => {
    const preflight = await SELF.fetch(
      new Request(RESOURCE_URL, { method: "OPTIONS" })
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-expose-headers")).toContain(
      "WWW-Authenticate"
    );

    const missingAuth = await postMcp(1, "tools/list", {});
    expect(missingAuth.status).toBe(401);
    expect(missingAuth.headers.get("cache-control")).toBe("no-store");
    expect(missingAuth.headers.get("access-control-allow-origin")).toBe("*");
    expect(missingAuth.headers.get("access-control-expose-headers")).toContain(
      "WWW-Authenticate"
    );
    const wwwAuth = missingAuth.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain(
      `resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`
    );

    const malformed = await postMcp(2, "tools/list", {}, "not-a-jwt");
    expect(malformed.status).toBe(401);
    expect(malformed.headers.get("www-authenticate")).toContain('error="invalid_token"');

    // Provision a real user + JWKS key, then test positive control and every JWT claim guard
    // using tokens signed by the server's actual D1 JWK.
    const realToken = await provisionUserWithToken({
      name: "Tariq",
      email: "tariq@stockroom.example",
    });
    const authForTest = createAuth(env as unknown as AuthEnv, BASE_URL);
    const authCtx = await authForTest.$context;
    const signRealServerJwt = (
      payload: Record<string, unknown>,
      header: Record<string, unknown> = { typ: "at+jwt" }
    ) =>
      signJWT({ context: authCtx } as Parameters<typeof signJWT>[0], {
        payload,
        header,
      });

    const nowSec = Math.floor(Date.now() / 1000);
    const validRealJwt = await signRealServerJwt({
      iss: `${BASE_URL}/api/auth`,
      aud: RESOURCE_URL,
      sub: realToken.userId,
      azp: realToken.clientId,
      [ORG_ID_CLAIM]: realToken.orgId,
      iat: nowSec,
      exp: nowSec + 300,
    });
    const controlRes = await postMcp(3, "tools/list", {}, validRealJwt);
    expect(controlRes.status).toBe(200);

    const wrongAudJwt = await signRealServerJwt({
      iss: `${BASE_URL}/api/auth`,
      aud: "https://other-mcp.example.com/mcp",
      sub: realToken.userId,
      azp: realToken.clientId,
      [ORG_ID_CLAIM]: realToken.orgId,
      iat: nowSec,
      exp: nowSec + 300,
    });
    const wrongAudRes = await postMcp(4, "tools/list", {}, wrongAudJwt);
    expect(wrongAudRes.status).toBe(401);
    expect(wrongAudRes.headers.get("www-authenticate")).toContain(
      'error="invalid_token"'
    );

    const wrongIssJwt = await signRealServerJwt({
      iss: "https://evil-issuer.example/api/auth",
      aud: RESOURCE_URL,
      sub: realToken.userId,
      azp: realToken.clientId,
      [ORG_ID_CLAIM]: realToken.orgId,
      iat: nowSec,
      exp: nowSec + 300,
    });
    const wrongIssRes = await postMcp(5, "tools/list", {}, wrongIssJwt);
    expect(wrongIssRes.status).toBe(401);
    expect(wrongIssRes.headers.get("www-authenticate")).toContain(
      'error="invalid_token"'
    );

    const expiredJwt = await signRealServerJwt({
      iss: `${BASE_URL}/api/auth`,
      aud: RESOURCE_URL,
      sub: realToken.userId,
      azp: realToken.clientId,
      [ORG_ID_CLAIM]: realToken.orgId,
      iat: nowSec - 600,
      exp: nowSec - 120,
    });
    const expiredRes = await postMcp(6, "tools/list", {}, expiredJwt);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.headers.get("www-authenticate")).toContain(
      'error="invalid_token"'
    );

    const missingAzpJwt = await signRealServerJwt({
      iss: `${BASE_URL}/api/auth`,
      aud: RESOURCE_URL,
      sub: realToken.userId,
      [ORG_ID_CLAIM]: realToken.orgId,
      iat: nowSec,
      exp: nowSec + 300,
    });
    const missingAzpRes = await postMcp(7, "tools/list", {}, missingAzpJwt);
    expect(missingAzpRes.status).toBe(401);
    expect(missingAzpRes.headers.get("www-authenticate")).toContain(
      'error="invalid_token"'
    );

    const nonAtJwt = await authForTest.api.signJWT({
      body: {
        payload: {
          iss: `${BASE_URL}/api/auth`,
          aud: RESOURCE_URL,
          sub: realToken.userId,
          azp: realToken.clientId,
          [ORG_ID_CLAIM]: realToken.orgId,
        },
      },
    });
    const nonAtJwtRes = await postMcp(8, "tools/list", {}, nonAtJwt.token);
    expect(nonAtJwtRes.status).toBe(401);
    expect(nonAtJwtRes.headers.get("cache-control")).toBe("no-store");
    expect(nonAtJwtRes.headers.get("pragma")).toBe("no-cache");
    expect(nonAtJwtRes.headers.get("www-authenticate")).toContain(
      'error="invalid_token"'
    );

    // /api/auth/token (raw session-JWT issuer) is disabled so clients only use OAuth2 /token.
    const disabledTokenRoute = await SELF.fetch(`${BASE_URL}/api/auth/token`, {
      headers: { Cookie: realToken.cookieHeader },
    });
    expect(disabledTokenRoute.status).toBe(404);
    expect(disabledTokenRoute.headers.get("cache-control")).toBe("no-store");
    await disabledTokenRoute.text();

    // Missing/invalid BETTER_AUTH_SECRET or BETTER_AUTH_URL must log and return clean
    // generic 500 JSON/HTML responses without leaking internal error details.
    const bareAppFetch = createAppFetch();
    const brokenSecretEnv: AuthEnv = {
      DB: env.DB,
      NOTES: env.NOTES,
      BETTER_AUTH_SECRET: "too-short",
      BETTER_AUTH_URL: BASE_URL,
    };

    const brokenSignIn = await bareAppFetch(
      new Request(`${BASE_URL}/sign-in`),
      brokenSecretEnv
    );
    expect(brokenSignIn.status).toBe(500);
    expect(brokenSignIn.headers.get("content-type")).toContain("text/html");
    expect(brokenSignIn.headers.get("cache-control")).toBe("no-store");
    const brokenSignInHtml = await brokenSignIn.text();
    expect(brokenSignInHtml).not.toContain("32 characters");
    expect(brokenSignInHtml).not.toContain("BETTER_AUTH_SECRET");

    const brokenSecretMcp = await bareAppFetch(
      buildMcpRequest(5, "tools/list", {}, realToken.accessToken),
      brokenSecretEnv
    );
    expect(brokenSecretMcp.status).toBe(500);
    expect(brokenSecretMcp.headers.get("access-control-allow-origin")).toBe("*");
    expect(brokenSecretMcp.headers.get("cache-control")).toBe("no-store");
    expect(brokenSecretMcp.headers.get("pragma")).toBe("no-cache");
    const brokenSecretMcpText = await brokenSecretMcp.text();
    expect(brokenSecretMcpText).not.toContain("BETTER_AUTH_SECRET");
    expect(brokenSecretMcpText).not.toContain("32 characters");

    const localFallbackMcp = await bareAppFetch(
      buildMcpRequest(6, "tools/list", {}, realToken.accessToken),
      {
        DB: env.DB,
        NOTES: env.NOTES,
        BETTER_AUTH_SECRET: (env as unknown as AuthEnv).BETTER_AUTH_SECRET,
      }
    );
    expect(localFallbackMcp.status).toBe(200);
    await localFallbackMcp.text();

    const nonLocalBrokenMcp = await bareAppFetch(
      new Request("https://evil-spoofed-host.example.com/mcp", { method: "POST" }),
      {
        DB: env.DB,
        NOTES: env.NOTES,
        BETTER_AUTH_SECRET: (env as unknown as AuthEnv).BETTER_AUTH_SECRET,
      }
    );
    expect(nonLocalBrokenMcp.status).toBe(500);
    expect(nonLocalBrokenMcp.headers.get("access-control-allow-origin")).toBe("*");
    expect(nonLocalBrokenMcp.headers.get("cache-control")).toBe("no-store");
    const brokenMcpText = await nonLocalBrokenMcp.text();
    expect(brokenMcpText).not.toContain("BETTER_AUTH_URL");
    expect(brokenMcpText).not.toContain("Host header");

    const brokenPrm = await bareAppFetch(
      new Request(`${BASE_URL}/.well-known/oauth-protected-resource/mcp`),
      brokenSecretEnv
    );
    expect(brokenPrm.status).toBe(500);
    expect(brokenPrm.headers.get("access-control-allow-origin")).toBe("*");
    expect(brokenPrm.headers.get("cache-control")).toBe("no-store");
    const brokenPrmText = await brokenPrm.text();
    expect(brokenPrmText).not.toContain("BETTER_AUTH_SECRET");

    const brokenSession = await bareAppFetch(
      new Request(`${BASE_URL}/api/auth/get-session`),
      brokenSecretEnv
    );
    expect(brokenSession.status).toBe(500);
    expect(brokenSession.headers.get("cache-control")).toBe("no-store");
    expect(await brokenSession.text()).not.toContain("BETTER_AUTH_SECRET");

    // Also verify missing BETTER_AUTH_URL fails closed on non-local production hosts.
    expect(() =>
      resolveBaseUrl({}, "https://evil-spoofed-host.example.com/mcp")
    ).toThrow(/BETTER_AUTH_URL/);
    expect(
      resolveBaseUrl(
        { BETTER_AUTH_URL: "https://learn-mcp-step-04.test.workers.dev" },
        "https://evil-spoofed-host.example.com/mcp"
      )
    ).toBe("https://learn-mcp-step-04.test.workers.dev");
  });

  it("serves RFC 9728, RFC 8414, OIDC discovery, root AS fallback, and CSP-hardened auth UI pages", async () => {
    const prmRes = await SELF.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource/mcp`
    );
    expect(prmRes.status).toBe(200);
    expect(prmRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(prmRes.headers.get("cache-control") ?? "").not.toContain("no-store");
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported?: string[];
    };
    expect(prm.resource).toBe(RESOURCE_URL);
    expect(prm.authorization_servers).toEqual([`${BASE_URL}/api/auth`]);
    expect(prm.scopes_supported).toContain("mcp:tools");

    const rootPrmRes = await SELF.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource`
    );
    expect(rootPrmRes.status).toBe(200);
    expect(rootPrmRes.headers.get("cache-control") ?? "").not.toContain("no-store");
    await rootPrmRes.text();

    const asPaths = [
      `${BASE_URL}/.well-known/oauth-authorization-server/api/auth`,
      `${BASE_URL}/api/auth/.well-known/oauth-authorization-server`,
      `${BASE_URL}/.well-known/oauth-authorization-server`,
    ];
    for (const asPath of asPaths) {
      const asRes = await SELF.fetch(asPath);
      expect(asRes.status, asPath).toBe(200);
      expect(asRes.headers.get("access-control-allow-origin")).toBe("*");
      expect(asRes.headers.get("cache-control") ?? "").not.toContain("no-store");
      const asMeta = (await asRes.json()) as {
        issuer: string;
        authorization_endpoint: string;
        token_endpoint: string;
        registration_endpoint?: string;
        client_id_metadata_document_supported?: boolean;
        code_challenge_methods_supported?: string[];
      };
      expect(asMeta.issuer).toBe(`${BASE_URL}/api/auth`);
      expect(asMeta.authorization_endpoint).toBe(`${BASE_URL}/api/auth/oauth2/authorize`);
      expect(asMeta.token_endpoint).toBe(`${BASE_URL}/api/auth/oauth2/token`);
      expect(asMeta.registration_endpoint).toBe(`${BASE_URL}/api/auth/oauth2/register`);
      expect(asMeta.client_id_metadata_document_supported).toBe(true);
      expect(asMeta.code_challenge_methods_supported).toContain("S256");
    }

    const oidcPaths = [
      `${BASE_URL}/api/auth/.well-known/openid-configuration`,
      `${BASE_URL}/.well-known/openid-configuration`,
    ];
    for (const oidcPath of oidcPaths) {
      const oidcRes = await SELF.fetch(oidcPath);
      expect(oidcRes.status, oidcPath).toBe(200);
      expect(oidcRes.headers.get("access-control-allow-origin")).toBe("*");
      expect(oidcRes.headers.get("cache-control") ?? "").not.toContain("no-store");
      const oidcMeta = (await oidcRes.json()) as { issuer: string };
      expect(oidcMeta.issuer).toBe(`${BASE_URL}/api/auth`);
    }

    const jwksRes = await SELF.fetch(`${BASE_URL}/api/auth/jwks`);
    expect(jwksRes.status).toBe(200);
    expect(jwksRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(jwksRes.headers.get("cache-control") ?? "").not.toContain("no-store");
    await jwksRes.text();

    // Private auth endpoints must never be cached.
    const sessionCheck = await SELF.fetch(`${BASE_URL}/api/auth/get-session`);
    expect(sessionCheck.status).toBe(200);
    expect(sessionCheck.headers.get("cache-control")).toBe("no-store");
    expect(sessionCheck.headers.get("pragma")).toBe("no-cache");
    await sessionCheck.text();

    const signUpCacheCheck = await SELF.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: BASE_URL },
      body: JSON.stringify({ name: "Cache", email: "bad", password: "short" }),
    });
    expect(signUpCacheCheck.headers.get("cache-control")).toBe("no-store");
    expect(signUpCacheCheck.headers.get("pragma")).toBe("no-cache");
    await signUpCacheCheck.text();

    // Inline script JSON serializer escapes '<' and '>' to prevent </script> breakout.
    const escapedInline = serializeInlineJson("</script><img src=x>&\u2028");
    expect(escapedInline).not.toContain("<");
    expect(escapedInline).not.toContain(">");
    expect(escapedInline).toContain("\\u003c/script\\u003e");

    const signInPage = await SELF.fetch(`${BASE_URL}/sign-in`);
    expect(signInPage.status).toBe(200);
    expect(signInPage.headers.get("cache-control")).toBe("no-store");
    expect(signInPage.headers.get("x-frame-options")).toBe("DENY");
    const csp = signInPage.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("style-src 'nonce-");
    expect(csp).toContain("script-src 'nonce-");
    const html = await signInPage.text();
    expect(html).toContain("Sign In");
    expect(html).toContain("Sign Up");
    expect(html).toContain("Company Name (optional)");

    // Tampered signed oauth_query on /sign-in and /consent must both fail with 400.
    const badSignIn = await SELF.fetch(
      `${BASE_URL}/sign-in?client_id=foo&sig=tampered&ba_param=client_id`
    );
    expect(badSignIn.status).toBe(400);
    expect(badSignIn.headers.get("cache-control")).toBe("no-store");
    await badSignIn.text();

    const badConsent = await SELF.fetch(
      `${BASE_URL}/consent?client_id=foo&sig=tampered&ba_param=client_id`
    );
    expect(badConsent.status).toBe(400);
    expect(badConsent.headers.get("cache-control")).toBe("no-store");
    await badConsent.text();

    // Actual HTML auth-UI continuation round-trip (Sign Up + returning Sign In),
    // signed-out /consent redirect, confidential client_secret_post, and OAuth negative checks.
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const clientRegRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Confidential HTML Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_post",
      }),
    });
    expect(clientRegRes.status).toBe(201);
    const clientReg = (await clientRegRes.json()) as {
      client_id: string;
      client_secret?: string;
    };
    expect(clientReg.client_id).toBeTruthy();
    expect(clientReg.client_secret).toBeTruthy();

    // Unregistered redirect_uri must be rejected and sent to the CSP-hardened error page.
    const badRedirectAuth = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    badRedirectAuth.searchParams.set("response_type", "code");
    badRedirectAuth.searchParams.set("client_id", clientReg.client_id);
    badRedirectAuth.searchParams.set("redirect_uri", "https://attacker.example/cb");
    badRedirectAuth.searchParams.set("code_challenge", "a".repeat(43));
    badRedirectAuth.searchParams.set("code_challenge_method", "S256");
    const badRedirectRes = await SELF.fetch(badRedirectAuth.toString(), {
      redirect: "manual",
    });
    expect(badRedirectRes.status).toBe(302);
    const badRedirectLoc = new URL(badRedirectRes.headers.get("location")!, BASE_URL);
    expect(badRedirectLoc.origin).toBe(BASE_URL);
    expect(badRedirectLoc.pathname).toBe("/auth-error");
    expect(badRedirectLoc.searchParams.get("error")).toBe("invalid_redirect");
    await badRedirectRes.text();

    const assertCspErrorPage = async (url: string, expectedSnippet?: string) => {
      const res = await SELF.fetch(url);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("pragma")).toBe("no-cache");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      const errCsp = res.headers.get("content-security-policy") ?? "";
      expect(errCsp).toContain("default-src 'none'");
      expect(errCsp).toContain("frame-ancestors 'none'");
      const body = await res.text();
      expect(body).toContain('href="/sign-in"');
      expect(body).not.toContain('href="/"');
      if (expectedSnippet) {
        expect(body).toContain(expectedSnippet);
      }
      return body;
    };

    await assertCspErrorPage(badRedirectLoc.toString(), "invalid_redirect");
    const xssPayload = "<script>alert(1)</script>";
    const fallbackErrorBody = await assertCspErrorPage(
      `${BASE_URL}/api/auth/error?error=access_denied&error_description=${encodeURIComponent(xssPayload)}`,
      "&lt;script&gt;alert(1)&lt;/script&gt;"
    );
    expect(fallbackErrorBody).not.toContain(xssPayload);

    // Helper to extract the serialized oauthQuery string directly from rendered /sign-in HTML.
    const extractOAuthQueryFromHtml = (pageHtml: string): string => {
      const match = /const oauthQuery = ("[^"]*");/.exec(pageHtml);
      expect(match?.[1]).toBeTruthy();
      return JSON.parse(match![1]!) as string;
    };

    // Start unauthenticated /oauth2/authorize -> 302 /sign-in -> HTML Sign Up with oauth_query -> /consent -> token.
    const pkceSignUp = await generatePkce();
    const stateSignUp = "ui_signup_" + crypto.randomUUID().slice(0, 8);
    const authUrl1 = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    authUrl1.searchParams.set("response_type", "code");
    authUrl1.searchParams.set("client_id", clientReg.client_id);
    authUrl1.searchParams.set("redirect_uri", redirectUri);
    authUrl1.searchParams.set("scope", "openid profile email offline_access mcp:tools");
    authUrl1.searchParams.set("code_challenge", pkceSignUp.challenge);
    authUrl1.searchParams.set("code_challenge_method", "S256");
    authUrl1.searchParams.set("resource", RESOURCE_URL);
    authUrl1.searchParams.set("state", stateSignUp);

    const authRedirect1 = await SELF.fetch(authUrl1.toString(), { redirect: "manual" });
    expect(authRedirect1.status).toBe(302);
    const signInLoc1 = new URL(authRedirect1.headers.get("location")!, BASE_URL);
    expect(signInLoc1.pathname).toBe("/sign-in");
    await authRedirect1.text();

    // Signed-out request to /consent with valid signed oauth_query must redirect back to /sign-in.
    const signedOutConsentUrl = new URL(signInLoc1.toString());
    signedOutConsentUrl.pathname = "/consent";
    const signedOutConsentRes = await SELF.fetch(signedOutConsentUrl.toString(), {
      redirect: "manual",
    });
    expect(signedOutConsentRes.status).toBe(302);
    expect(signedOutConsentRes.headers.get("cache-control")).toBe("no-store");
    expect(new URL(signedOutConsentRes.headers.get("location")!, BASE_URL).pathname).toBe(
      "/sign-in"
    );
    await signedOutConsentRes.text();

    const signInPageWithQuery = await SELF.fetch(signInLoc1.toString());
    expect(signInPageWithQuery.status).toBe(200);
    const oauthQueryFromHtml1 = extractOAuthQueryFromHtml(await signInPageWithQuery.text());
    expect(oauthQueryFromHtml1).toContain("sig=");

    const jarUi1 = new CookieJar();
    const uiSignUpRes = await callWorker(
      (r) => SELF.fetch(r),
      `${BASE_URL}/api/auth/sign-up/email`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
        },
        body: JSON.stringify({
          name: "Farah",
          email: "farah-ui@stockroom.example",
          password: "StrongPass!2026",
          companyName: "Quetta Wholesalers",
          oauth_query: oauthQueryFromHtml1,
        }),
      },
      jarUi1
    );
    expect(uiSignUpRes.status).toBe(200);
    const uiSignUpJson = (await uiSignUpRes.json()) as {
      redirect?: boolean;
      url?: string;
    };
    expect(uiSignUpJson.redirect).toBe(true);
    const consentLoc1 = new URL(uiSignUpJson.url!, BASE_URL);
    expect(consentLoc1.pathname).toBe("/consent");

    const consentHtmlRes1 = await callWorker(
      (r) => SELF.fetch(r),
      consentLoc1.toString(),
      { method: "GET" },
      jarUi1
    );
    expect(consentHtmlRes1.status).toBe(200);
    const consentHtml1 = await consentHtmlRes1.text();
    expect(consentHtml1).toContain("Quetta Wholesalers");

    const consentApproveRes1 = await callWorker(
      (r) => SELF.fetch(r),
      `${BASE_URL}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: extractOAuthQueryFromHtml(consentHtml1),
        }),
      },
      jarUi1
    );
    expect(consentApproveRes1.status).toBe(200);
    const consentApproveJson1 = (await consentApproveRes1.json()) as {
      redirect: boolean;
      url: string;
    };
    expect(consentApproveJson1.redirect).toBe(true);
    const callbackLoc1 = new URL(consentApproveJson1.url, BASE_URL);
    expect(callbackLoc1.searchParams.get("state")).toBe(stateSignUp);
    const authCode1 = callbackLoc1.searchParams.get("code")!;
    expect(authCode1).toBeTruthy();

    // Wrong PKCE code_verifier must be rejected.
    const badPkceTokenRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode1,
        redirect_uri: redirectUri,
        client_id: clientReg.client_id,
        client_secret: clientReg.client_secret!,
        code_verifier: "wrong-verifier-00000000000000000000000000000000",
        resource: RESOURCE_URL,
      }),
    });
    expect(badPkceTokenRes.status).toBe(400);
    const badPkceErr = (await badPkceTokenRes.json()) as {
      error?: string;
      error_description?: string;
    };
    expect(badPkceErr.error).toBe("invalid_grant");

    // Start a fresh flow for confidential client_secret_post checks (bad secret vs valid exchange + replay).
    const pkceWrongSecret = await generatePkce();
    const authUrlSecret = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    authUrlSecret.searchParams.set("response_type", "code");
    authUrlSecret.searchParams.set("client_id", clientReg.client_id);
    authUrlSecret.searchParams.set("redirect_uri", redirectUri);
    authUrlSecret.searchParams.set("scope", "openid profile email offline_access mcp:tools");
    authUrlSecret.searchParams.set("code_challenge", pkceWrongSecret.challenge);
    authUrlSecret.searchParams.set("code_challenge_method", "S256");
    authUrlSecret.searchParams.set("resource", RESOURCE_URL);
    authUrlSecret.searchParams.set("prompt", "consent");
    const authSecretRes = await callWorker(
      (r) => SELF.fetch(r),
      authUrlSecret.toString(),
      { method: "GET", redirect: "manual" },
      jarUi1
    );
    expect(authSecretRes.status).toBe(302);
    const consentLocSecret = new URL(authSecretRes.headers.get("location")!, BASE_URL);
    await authSecretRes.text();

    const approveSecretRes = await callWorker(
      (r) => SELF.fetch(r),
      `${BASE_URL}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: consentLocSecret.search.slice(1),
        }),
      },
      jarUi1
    );
    const approveSecretJson = (await approveSecretRes.json()) as { url: string };
    const secretCode = new URL(approveSecretJson.url, BASE_URL).searchParams.get("code")!;

    // Wrong client_secret must be rejected.
    const wrongSecretTokenRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: secretCode,
        redirect_uri: redirectUri,
        client_id: clientReg.client_id,
        client_secret: "wrong-client-secret",
        code_verifier: pkceWrongSecret.verifier,
        resource: RESOURCE_URL,
      }),
    });
    expect(wrongSecretTokenRes.status).toBe(400);
    const wrongSecretErr = (await wrongSecretTokenRes.json()) as {
      error?: string;
      error_description?: string;
    };
    expect(wrongSecretErr.error).toBe("invalid_client");

    // Fresh returning-user HTML /sign-in/email continuation round-trip + valid client_secret_post + replay rejection.
    const pkceSignIn = await generatePkce();
    const stateSignIn = "ui_signin_" + crypto.randomUUID().slice(0, 8);
    const authUrl2 = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    authUrl2.searchParams.set("response_type", "code");
    authUrl2.searchParams.set("client_id", clientReg.client_id);
    authUrl2.searchParams.set("redirect_uri", redirectUri);
    authUrl2.searchParams.set("scope", "openid profile email offline_access mcp:tools");
    authUrl2.searchParams.set("code_challenge", pkceSignIn.challenge);
    authUrl2.searchParams.set("code_challenge_method", "S256");
    authUrl2.searchParams.set("resource", RESOURCE_URL);
    authUrl2.searchParams.set("state", stateSignIn);

    const authRedirect2 = await SELF.fetch(authUrl2.toString(), { redirect: "manual" });
    expect(authRedirect2.status).toBe(302);
    const signInLoc2 = new URL(authRedirect2.headers.get("location")!, BASE_URL);
    await authRedirect2.text();

    // Cross-origin cookie-bearing POST to /api/auth/sign-in/email must be rejected (403).
    const crossOriginSignIn = await SELF.fetch(`${BASE_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        Cookie: jarUi1.toHeader(),
      },
      body: JSON.stringify({
        email: "farah-ui@stockroom.example",
        password: "StrongPass!2026",
      }),
    });
    expect(crossOriginSignIn.status).toBe(403);
    await crossOriginSignIn.text();

    const signInPageWithQuery2 = await SELF.fetch(signInLoc2.toString());
    const oauthQueryFromHtml2 = extractOAuthQueryFromHtml(await signInPageWithQuery2.text());

    const jarUi2 = new CookieJar();
    const uiSignInRes = await callWorker(
      (r) => SELF.fetch(r),
      `${BASE_URL}/api/auth/sign-in/email`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
        },
        body: JSON.stringify({
          email: "farah-ui@stockroom.example",
          password: "StrongPass!2026",
          oauth_query: oauthQueryFromHtml2,
        }),
      },
      jarUi2
    );
    expect(uiSignInRes.status).toBe(200);
    const uiSignInJson = (await uiSignInRes.json()) as {
      redirect?: boolean;
      url?: string;
    };
    expect(uiSignInJson.redirect).toBe(true);
    const nextUrl2 = new URL(uiSignInJson.url!, BASE_URL);
    let callbackLoc2 = nextUrl2;
    if (nextUrl2.pathname === "/consent") {
      const consentPage2 = await callWorker(
        (r) => SELF.fetch(r),
        nextUrl2.toString(),
        { method: "GET" },
        jarUi2
      );
      const consentHtml2 = await consentPage2.text();
      const approve2 = await callWorker(
        (r) => SELF.fetch(r),
        `${BASE_URL}/api/auth/oauth2/consent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Origin: BASE_URL,
          },
          body: JSON.stringify({
            accept: true,
            oauth_query: extractOAuthQueryFromHtml(consentHtml2),
          }),
        },
        jarUi2
      );
      const approveJson2 = (await approve2.json()) as { url: string };
      callbackLoc2 = new URL(approveJson2.url, BASE_URL);
    }
    const authCode2 = callbackLoc2.searchParams.get("code")!;
    expect(authCode2).toBeTruthy();

    const validConfidentialTokenRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode2,
        redirect_uri: redirectUri,
        client_id: clientReg.client_id,
        client_secret: clientReg.client_secret!,
        code_verifier: pkceSignIn.verifier,
        resource: RESOURCE_URL,
      }),
    });
    expect(validConfidentialTokenRes.status).toBe(200);
    const validConfidentialToken = (await validConfidentialTokenRes.json()) as {
      access_token: string;
    };
    expect(validConfidentialToken.access_token).toBeTruthy();

    // Authorization code replay must be rejected.
    const replayTokenRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode2,
        redirect_uri: redirectUri,
        client_id: clientReg.client_id,
        client_secret: clientReg.client_secret!,
        code_verifier: pkceSignIn.verifier,
        resource: RESOURCE_URL,
      }),
    });
    expect(replayTokenRes.status).toBe(400);
    const replayErr = (await replayTokenRes.json()) as {
      error?: string;
      error_description?: string;
    };
    expect(replayErr.error).toBe("invalid_grant");

    const uiWhoRes = await callTool(
      9,
      "who_am_i",
      {},
      validConfidentialToken.access_token
    );
    expect(uiWhoRes.body.result?.structuredContent).toMatchObject({
      name: "Farah",
      companyName: "Quetta Wholesalers",
      role: "admin",
    });
  });

  it("hardens CIMD fetch against SSRF, bad Content-Type, oversized bodies, and supports full CIMD OAuth flow", async () => {
    const guardedFetch = createWorkersCimdFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://html.test/client.json") {
        return new Response("<html>not json</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      if (url === "https://huge.test/client.json") {
        // Chunked response without Content-Length exceeding 64 KB cap.
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(40_000).fill(97));
            controller.enqueue(new Uint8Array(30_000).fill(98));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://claude-cimd.test/client-metadata.json") {
        return Response.json({
          client_id: "https://claude-cimd.test/client-metadata.json",
          client_name: "Claude CIMD Client",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    await expect(
      guardedFetch("http://claude-cimd.test/client-metadata.json")
    ).rejects.toThrow(/HTTPS/);
    await expect(
      guardedFetch("https://127.0.0.1/client.json")
    ).rejects.toThrow(/public routable/);
    await expect(
      guardedFetch("https://169.254.169.254/latest/meta-data")
    ).rejects.toThrow(/public routable/);
    await expect(
      guardedFetch("https://[::1]/client.json")
    ).rejects.toThrow(/public routable/);
    await expect(
      guardedFetch("https://[0:0:0:0:0:0:0:1]/client.json")
    ).rejects.toThrow(/public routable/);
    await expect(
      guardedFetch("https://[fe90::1]/client.json")
    ).rejects.toThrow(/public routable/);
    await expect(
      guardedFetch("https://[::ffff:127.0.0.1]/client.json")
    ).rejects.toThrow(/public routable/);
    await expect(
      guardedFetch("https://2130706433/client.json")
    ).rejects.toThrow(/public routable/);
    await expect(
      guardedFetch("https://localhost../client.json")
    ).rejects.toThrow(/public routable/);
    await expect(
      guardedFetch("https://evil.internal../client.json")
    ).rejects.toThrow(/public routable/);
    await expect(
      guardedFetch("https://html.test/client.json")
    ).rejects.toThrow(/JSON Content-Type/);
    await expect(
      guardedFetch("https://huge.test/client.json")
    ).rejects.toThrow(new RegExp(String(MAX_CIMD_RESPONSE_BYTES)));

    const appFetch = createAppFetch({ fetchClientMetadataResource: guardedFetch });
    const workerFetch = (request: Request) =>
      appFetch(request, env as unknown as AuthEnv);

    const { jar } = await signUpUser(workerFetch, {
      name: "Bilal",
      email: "bilal-cimd@stockroom.example",
      password: "StrongPass!2026",
      companyName: "Bilal Traders",
    });

    const tokenBundle = await authorizeAndExchangeToken(workerFetch, jar, {
      clientId: "https://claude-cimd.test/client-metadata.json",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
    });

    const clientRow = await env.DB.prepare(
      `SELECT "clientDiscoveryId" AS discoveryId, "name" AS name FROM "oauthClient" WHERE "clientId" = ?`
    )
      .bind("https://claude-cimd.test/client-metadata.json")
      .first<{ discoveryId: string; name: string }>();
    expect(clientRow?.discoveryId).toBe("cimd");
    expect(clientRow?.name).toBe("Claude CIMD Client");

    const whoRes = await callTool(
      1,
      "who_am_i",
      {},
      tokenBundle.accessToken,
      workerFetch
    );
    expect(whoRes.status).toBe(200);
    expect(whoRes.body.result?.isError).not.toBe(true);
    expect(whoRes.body.result?.structuredContent).toEqual({
      userId: tokenBundle.userId,
      name: "Bilal",
      orgId: tokenBundle.orgId,
      companyName: "Bilal Traders",
      role: "admin",
    });
    expect(JSON.stringify(whoRes.body.result)).not.toContain("bilal-cimd@stockroom.example");
  });

  it("handles duplicate-name signups cleanly with unique slugs and supports optional Company Name", async () => {
    const token1 = await provisionUserWithToken({
      name: "Ali",
      email: "ali1@stockroom.example",
    });
    const token2 = await provisionUserWithToken({
      name: "Ali",
      email: "ali2@stockroom.example",
      companyName: "   Karachi   Wholesale\n  Co.  ",
    });

    expect(token1.orgId).not.toBe(token2.orgId);

    const who1 = await callTool(10, "who_am_i", {}, token1.accessToken);
    expect(who1.body.result?.structuredContent).toEqual({
      userId: token1.userId,
      name: "Ali",
      orgId: token1.orgId,
      companyName: "Ali's Workspace",
      role: "admin",
    });

    const who2 = await callTool(11, "who_am_i", {}, token2.accessToken);
    expect(who2.body.result?.structuredContent).toEqual({
      userId: token2.userId,
      name: "Ali",
      orgId: token2.orgId,
      companyName: "Karachi Wholesale Co.",
      role: "admin",
    });
  });

  it("lists all 6 tools cleanly and runs Step 03 notes, resources, notifications, prompt, and legacy compat under OAuth", async () => {
    const token = await provisionUserWithToken({
      name: "Sara",
      email: "sara@stockroom.example",
      companyName: "Lahore Distributors",
      redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
    });

    const { status: discoverStatus, body: discoverBody } =
      await postMcp<
        DiscoverResult & {
          _meta?: { "io.modelcontextprotocol/serverInfo"?: { name?: string } };
        }
      >(1, "server/discover", {}, token.accessToken);
    expect(discoverStatus).toBe(200);
    expect(
      discoverBody.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name
    ).toBe("learn-mcp-step-04");
    expect(discoverBody.result?.capabilities).toMatchObject({
      tools: { listChanged: false },
      resources: { listChanged: false },
      prompts: { listChanged: false },
    });

    const { status, body } = await postMcp<ListToolsResult>(
      2,
      "tools/list",
      {},
      token.accessToken
    );
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const tools = body.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(Array.from(byName.keys()).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
      "who_am_i",
    ]);

    for (const tool of tools) {
      expect(tool.name.length).toBeLessThanOrEqual(64);
      expect(tool.description?.length).toBeGreaterThan(20);
      expect(tool.description?.toLowerCase()).not.toMatch(
        /\b(always|you must|never|ignore previous)\b/
      );
      expect(tool.outputSchema).toBeDefined();
      const props = tool.inputSchema?.properties ?? {};
      for (const [paramName, schema] of Object.entries(props)) {
        expect(schema.description, `${tool.name}.${paramName}`).toBeTruthy();
      }
    }

    expect(byName.get("who_am_i")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("list_company_members")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    // Rejects delimiter injection in tenant keys.
    expect(() => validateTenantSegment("orgId", "org:evil")).toThrow();
    expect(() => validateTenantSegment("userId", "")).toThrow();
    expect(() => validateTenantSegment("orgId", "org/evil")).toThrow();

    // Create, KV-prefix check, list, get, resource read, delete.
    const createRes = await callTool(
      10,
      "create_note",
      {
        account: "Karachi Foods",
        title: "Price list follow-up",
        content: "Called Ali at Karachi Foods; wants updated wholesale price list on Friday.",
        tag: "pricing",
      },
      token.accessToken
    );
    expect(createRes.status).toBe(200);
    expect(createRes.body.result?.isError).not.toBe(true);
    const created = createRes.body.result?.structuredContent as {
      id: string;
      account: string;
      title: string;
      content: string;
      tag: "pricing";
      createdAt: string;
    };
    expect(created.id).toMatch(NOTE_ID_REGEX);

    const expectedKey = tenantNoteKey(
      { orgId: token.orgId, userId: token.userId },
      created.id
    );
    expect(expectedKey).toBe(
      `org:${token.orgId}:user:${token.userId}:note:${created.id}`
    );
    expect(await env.NOTES.get(expectedKey, "json")).toEqual(created);

    // Unicode overflow metadata + control char sanitization.
    const unicodeMaxRes = await callTool(
      11,
      "create_note",
      {
        account: "あ".repeat(100),
        title: "い".repeat(120),
        content: "う".repeat(250),
        tag: "order",
      },
      token.accessToken
    );
    const unicodeId = unicodeMaxRes.body.result?.structuredContent?.id as string;
    const unicodeListed = await callTool(
      12,
      "list_notes",
      { tag: "order" },
      token.accessToken
    );
    const listedUnicode = (
      unicodeListed.body.result?.structuredContent?.notes as Array<{
        id: string;
        preview: string;
      }>
    ).find((n) => n.id === unicodeId);
    expect(listedUnicode?.preview).toBe("");

    // Pagination + filter check.
    const scopedScope = { orgId: token.orgId, userId: token.userId };
    const extraNote = {
      id: "note_000000000002",
      account: "Lahore Mart",
      title: "Shelf check",
      content: "A".repeat(140),
      tag: "follow-up" as const,
      createdAt: "2026-11-30T10:00:00.000Z",
    };
    await env.NOTES.put(
      tenantNoteKey(scopedScope, extraNote.id),
      JSON.stringify(extraNote),
      {
        metadata: {
          id: extraNote.id,
          account: extraNote.account,
          title: extraNote.title,
          preview: `${extraNote.content.slice(0, MAX_PREVIEW_CHARS - 3)}...`,
          tag: extraNote.tag,
          createdAt: extraNote.createdAt,
        },
      }
    );

    const page1 = await callTool(
      13,
      "list_notes",
      { limit: 2 },
      token.accessToken
    );
    const p1 = page1.body.result?.structuredContent as {
      returned: number;
      totalMatching: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(p1.returned).toBe(2);
    expect(p1.totalMatching).toBe(3);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBe("offset:2");

    // Resources list + read.
    const templatesRes = await postMcp<ListResourceTemplatesResult>(
      20,
      "resources/templates/list",
      {},
      token.accessToken
    );
    expect(templatesRes.body.result?.resourceTemplates).toEqual([
      expect.objectContaining({
        name: "account_note",
        uriTemplate: `${NOTE_URI_PREFIX}{id}`,
        mimeType: "text/plain",
      }),
    ]);

    const resRead = await postMcp<ReadResourceResult>(
      21,
      "resources/read",
      { uri: noteUri(created.id) },
      token.accessToken
    );
    expect(resRead.body.result?.contents[0]?.text).toBe(formatNoteText(created));

    // Prompts list + get.
    const promptsList = await postMcp<ListPromptsResult>(
      30,
      "prompts/list",
      {},
      token.accessToken
    );
    expect(promptsList.body.result?.prompts[0]?.name).toBe("summarize_notes");

    const promptGet = await postMcp<GetPromptResult>(
      31,
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: " Pricing " } },
      token.accessToken
    );
    expect(promptGet.body.result?.messages[0]?.content.text).toContain(
      'tag: "pricing"'
    );

    // Subscriptions isolation:
    // 1. resourcesListChanged is disabled statelessly, so subscribing to it alone honors {} and completes.
    const resourceOnlyListen = await SELF.fetch(
      buildMcpRequest(
        40,
        "subscriptions/listen",
        { notifications: { resourcesListChanged: true } },
        token.accessToken
      )
    );
    expect(resourceOnlyListen.status).toBe(200);
    const resourceListenText = await resourceOnlyListen.text();
    expect(resourceListenText).toContain("notifications/subscriptions/acknowledged");
    expect(resourceListenText).toContain('"resultType":"complete"');

    // 2. Even if Tenant B subscribes to all listChanged flags, all three listChanged
    // capabilities are false statelessly, so subscriptions/listen honors {} and closes
    // without leaving an isolate-wide SSE listener open while Tenant A mutates notes.
    const tenantBToken = await provisionUserWithToken({
      name: "Tenant B User",
      email: "tenantb-sse@stockroom.example",
      companyName: "Multan Wholesale",
      redirectUri: "https://platform.openai.com/apps-manage/oauth",
    });

    const listenRes = await SELF.fetch(
      buildMcpRequest(
        41,
        "subscriptions/listen",
        {
          notifications: {
            toolsListChanged: true,
            resourcesListChanged: true,
            promptsListChanged: true,
          },
        },
        tenantBToken.accessToken
      )
    );
    expect(listenRes.status).toBe(200);
    const sse = createSseReader(listenRes.body!);
    try {
      const ack = await sse.nextMessage();
      expect(ack.method).toBe("notifications/subscriptions/acknowledged");
      expect(ack.params?.notifications).toEqual({});

      const doneMsg = (await sse.nextMessage()) as unknown as {
        id?: number;
        result?: { resultType?: string };
      };
      expect(doneMsg.id).toBe(41);
      expect(doneMsg.result?.resultType).toBe("complete");
    } finally {
      await sse.close();
    }

    const tenantACreate = await callTool(
      42,
      "create_note",
      {
        account: "Multan Grocers",
        title: "Tenant A mutation",
        content: "Verify no cross-tenant SSE leak to Tenant B.",
        tag: "general",
      },
      token.accessToken
    );
    expect(tenantACreate.status).toBe(200);
    const tenantANoteId = tenantACreate.body.result?.structuredContent?.id as string;

    const tenantADelete = await callTool(
      43,
      "delete_note",
      { id: tenantANoteId },
      token.accessToken
    );
    expect(tenantADelete.status).toBe(200);

    const tenantBResources = await postMcp<ListResourcesResult>(
      44,
      "resources/list",
      {},
      tenantBToken.accessToken
    );
    expect(tenantBResources.body.result?.resources).toEqual([]);

    // Legacy 2025-11-25 initialize still works when authenticated.
    const legacyInit = await SELF.fetch(RESOURCE_URL, {
      method: "POST",
      headers: {
        Host: "localhost",
        Authorization: `Bearer ${token.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 50,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "legacy-client", version: "1.0.0" },
        },
      }),
    });
    expect(legacyInit.status).toBe(200);
    const legacyText = await legacyInit.text();
    const dataLine = legacyText
      .split("\n")
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim();
    const parsedLegacy = JSON.parse(dataLine ?? legacyText) as JsonRpcResponse<{
      serverInfo: { name: string };
    }>;
    expect(parsedLegacy.result?.serverInfo.name).toBe("learn-mcp-step-04");
  });

  it("enforces per-user isolation inside the same company, no existence oracle, role checks on list_company_members, and live D1 demotion/removal", async () => {
    const adminToken = await provisionUserWithToken({
      name: "Admin Ayesha",
      email: "ayesha@stockroom.example",
      companyName: "Stockroom Alpha",
    });

    // Sign up User B (gets personal org first), then add User B as "member" in Stockroom Alpha.
    const clientIdB = await registerDcrClient(
      (r) => SELF.fetch(r),
      "https://claude.ai/api/mcp/auth_callback",
      "Claude B"
    );
    const { userId: userBId, jar: jarB } = await signUpUser(
      (r) => SELF.fetch(r),
      {
        name: "Member Usman",
        email: "usman@stockroom.example",
        password: "StrongPass!2026",
      }
    );

    await env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(
        "mem_" + crypto.randomUUID().slice(0, 12),
        adminToken.orgId,
        userBId,
        "member",
        new Date().toISOString()
      )
      .run();

    // User B now belongs to 2 orgs; authorize selecting Stockroom Alpha (/select-organization).
    const memberToken = await authorizeAndExchangeToken(
      (r) => SELF.fetch(r),
      jarB,
      {
        clientId: clientIdB,
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        selectOrganizationId: adminToken.orgId,
      }
    );
    expect(memberToken.orgId).toBe(adminToken.orgId);

    // Admin creates a note in Stockroom Alpha.
    const adminCreate = await callTool(
      100,
      "create_note",
      {
        account: "Quetta Retail",
        title: "Private admin deal",
        content: "Confidential discount tier 18%.",
        tag: "pricing",
      },
      adminToken.accessToken
    );
    const adminNoteId = adminCreate.body.result?.structuredContent?.id as string;

    // Member creates their own note in the same company.
    const memberCreate = await callTool(
      101,
      "create_note",
      {
        account: "Peshawar Supply",
        title: "Member note",
        content: "Routine stock check.",
        tag: "general",
      },
      memberToken.accessToken
    );
    const memberNoteId = memberCreate.body.result?.structuredContent?.id as string;

    // Cross-user isolation: Member sees only Member's note, never Admin's note.
    const memberList = await callTool(
      102,
      "list_notes",
      {},
      memberToken.accessToken
    );
    const memberListedIds = (
      memberList.body.result?.structuredContent?.notes as Array<{ id: string }>
    ).map((n) => n.id);
    expect(memberListedIds).toEqual([memberNoteId]);

    const memberResList = await postMcp<ListResourcesResult>(
      103,
      "resources/list",
      {},
      memberToken.accessToken
    );
    expect(memberResList.body.result?.resources.map((r) => r.name)).toEqual([
      memberNoteId,
    ]);

    // No existence oracle: Member trying get_note / delete_note / resources/read on Admin's ID
    // must get the exact same error as a non-existent note ID.
    const missingGet = await callTool(
      104,
      "get_note",
      { id: "note_missing12345" },
      memberToken.accessToken
    );
    const crossUserGet = await callTool(
      105,
      "get_note",
      { id: adminNoteId },
      memberToken.accessToken
    );
    expect(crossUserGet.body.result?.isError).toBe(true);
    expect(crossUserGet.body.result?.content[0]?.text).toBe(
      missingGet.body.result?.content[0]?.text?.replace(
        "note_missing12345",
        adminNoteId
      )
    );

    const missingDelete = await callTool(
      106,
      "delete_note",
      { id: "note_missing12345" },
      memberToken.accessToken
    );
    const crossUserDelete = await callTool(
      107,
      "delete_note",
      { id: adminNoteId },
      memberToken.accessToken
    );
    expect(crossUserDelete.body.result?.isError).toBe(true);
    expect(crossUserDelete.body.result?.content[0]?.text).toBe(
      missingDelete.body.result?.content[0]?.text?.replace(
        "note_missing12345",
        adminNoteId
      )
    );
    // Admin's note was not deleted.
    const adminVerify = await callTool(
      108,
      "get_note",
      { id: adminNoteId },
      adminToken.accessToken
    );
    expect(adminVerify.body.result?.isError).not.toBe(true);

    const missingResourceRead = await postMcp<ReadResourceResult>(
      109,
      "resources/read",
      { uri: noteUri("note_missing12345") },
      memberToken.accessToken
    );
    const crossUserResourceRead = await postMcp<ReadResourceResult>(
      110,
      "resources/read",
      { uri: noteUri(adminNoteId) },
      memberToken.accessToken
    );
    expect(crossUserResourceRead.body.error?.code).toBe(
      missingResourceRead.body.error?.code
    );

    // who_am_i works for both admin and member and omits email.
    const memberWho = await callTool(
      111,
      "who_am_i",
      {},
      memberToken.accessToken
    );
    expect(memberWho.body.result?.structuredContent).toEqual({
      userId: memberToken.userId,
      name: "Member Usman",
      orgId: adminToken.orgId,
      companyName: "Stockroom Alpha",
      role: "member",
    });

    // Role check on list_company_members: admin succeeds, member gets 403-style isError: true.
    const adminMembers = await callTool(
      112,
      "list_company_members",
      {},
      adminToken.accessToken
    );
    expect(adminMembers.body.result?.isError).not.toBe(true);
    expect(adminMembers.body.result?.structuredContent).toMatchObject({
      companyId: adminToken.orgId,
      companyName: "Stockroom Alpha",
      totalMembers: 2,
    });

    const memberMembers = await callTool(
      113,
      "list_company_members",
      {},
      memberToken.accessToken
    );
    expect(memberMembers.body.result?.isError).toBe(true);
    expect(memberMembers.body.result?.content[0]?.text).toContain("403");
    expect(memberMembers.body.result?.content[0]?.text).toContain("member");

    // Live D1 demotion: demote Admin Ayesha -> "member" in D1 without re-issuing JWT.
    await env.DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`
    )
      .bind(adminToken.userId, adminToken.orgId)
      .run();

    const demotedWho = await callTool(
      114,
      "who_am_i",
      {},
      adminToken.accessToken
    );
    expect(demotedWho.body.result?.structuredContent?.role).toBe("member");

    const demotedMembersCall = await callTool(
      115,
      "list_company_members",
      {},
      adminToken.accessToken
    );
    expect(demotedMembersCall.body.result?.isError).toBe(true);
    expect(demotedMembersCall.body.result?.content[0]?.text).toContain("403");

    // Live D1 removal: remove Member Usman from Stockroom Alpha; next /mcp call returns 403 (not 401!).
    await env.DB.prepare(
      `DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`
    )
      .bind(memberToken.userId, adminToken.orgId)
      .run();

    const removedCall = await postMcp(
      116,
      "tools/list",
      {},
      memberToken.accessToken
    );
    expect(removedCall.status).toBe(403);
    expect(removedCall.headers.get("cache-control")).toBe("no-store");
    expect(removedCall.headers.get("www-authenticate")).toBeNull();

    // Refresh token for the removed membership must also be rejected (not minting new access tokens).
    expect(memberToken.refreshToken).toBeTruthy();
    const refreshRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: memberToken.refreshToken!,
        client_id: memberToken.clientId,
        resource: RESOURCE_URL,
      }),
    });
    expect(refreshRes.status).toBe(400);
    const refreshErr = (await refreshRes.json()) as {
      error?: string;
      error_description?: string;
    };
    expect(refreshErr.error).toBe("invalid_grant");
  });

  it("enforces strict cross-company isolation for a multi-company user and ignores forged tool args", async () => {
    const clientId = await registerDcrClient(
      (r) => SELF.fetch(r),
      "https://claude.ai/api/mcp/auth_callback",
      "Claude Multi-Org"
    );
    const { userId, jar } = await signUpUser((r) => SELF.fetch(r), {
      name: "Zainab",
      email: "zainab@stockroom.example",
      password: "StrongPass!2026",
      companyName: "Org One",
    });

    // Create Org Two for the same user.
    const org2Res = await callWorker(
      (r) => SELF.fetch(r),
      `${BASE_URL}/api/auth/organization/create`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: BASE_URL },
        body: JSON.stringify({
          name: "Org Two",
          slug: "org-two-" + crypto.randomUUID().slice(0, 8),
        }),
      },
      jar
    );
    expect(org2Res.status).toBe(200);
    expect(org2Res.headers.get("cache-control")).toBe("no-store");
    expect(org2Res.headers.get("pragma")).toBe("no-cache");
    const org2 = (await org2Res.json()) as { id: string };

    const orgs = await env.DB.prepare(
      `SELECT "organizationId" AS id FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC`
    )
      .bind(userId)
      .all<{ id: string }>();
    const org1Id = orgs.results?.find((r) => r.id !== org2.id)?.id;
    expect(org1Id).toBeTruthy();

    const org1Token = await authorizeAndExchangeToken(
      (r) => SELF.fetch(r),
      jar,
      {
        clientId,
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        selectOrganizationId: org1Id!,
        prompt: "consent",
      }
    );
    const org2Token = await authorizeAndExchangeToken(
      (r) => SELF.fetch(r),
      jar,
      {
        clientId,
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        selectOrganizationId: org2.id,
        prompt: "consent",
      }
    );
    expect(org1Token.orgId).toBe(org1Id);
    expect(org2Token.orgId).toBe(org2.id);

    const org1NoteRes = await callTool(
      200,
      "create_note",
      {
        account: "Org One Buyer",
        title: "Org One Exclusive",
        content: "Belongs strictly to Org One.",
        tag: "order",
      },
      org1Token.accessToken
    );
    const org1NoteId = org1NoteRes.body.result?.structuredContent?.id as string;

    // Even the exact same user operating under Org Two's token cannot see Org One's note.
    expect(tenantNotePrefix({ orgId: org1Token.orgId, userId })).not.toBe(
      tenantNotePrefix({ orgId: org2Token.orgId, userId })
    );
    const org2List = await callTool(
      201,
      "list_notes",
      {},
      org2Token.accessToken
    );
    expect(org2List.body.result?.structuredContent?.totalMatching).toBe(0);

    const org2GetOrg1Note = await callTool(
      202,
      "get_note",
      { id: org1NoteId },
      org2Token.accessToken
    );
    expect(org2GetOrg1Note.body.result?.isError).toBe(true);
    expect(org2GetOrg1Note.body.result?.content[0]?.text).toContain("was not found");

    const org2ReadOrg1Res = await postMcp<ReadResourceResult>(
      203,
      "resources/read",
      { uri: noteUri(org1NoteId) },
      org2Token.accessToken
    );
    expect(org2ReadOrg1Res.body.error?.code).toBe(-32602);

    // Attempting to smuggle orgId into list_company_members has no effect (strict schema / token-only org).
    const membersOrg2 = await callTool(
      204,
      "list_company_members",
      { orgId: org1Token.orgId },
      org2Token.accessToken
    );
    expect(membersOrg2.body.result?.isError).not.toBe(true);
    expect(membersOrg2.body.result?.structuredContent?.companyId).toBe(org2Token.orgId);

    // Browser Origin compatibility: valid browser client Origin (e.g. https://claude.ai)
    // succeeds with Bearer token, while opaque Origin: null is rejected with 403.
    const browserOriginReq = buildMcpRequest(
      205,
      "tools/call",
      { name: "who_am_i", arguments: {} },
      org1Token.accessToken,
      "who_am_i"
    );
    browserOriginReq.headers.set("Origin", "https://claude.ai");
    const browserOriginRes = await SELF.fetch(browserOriginReq);
    expect(browserOriginRes.status).toBe(200);
    expect(browserOriginRes.headers.get("access-control-allow-origin")).toBe("*");
    await browserOriginRes.text();

    const nullOriginReq = buildMcpRequest(
      206,
      "tools/call",
      { name: "who_am_i", arguments: {} },
      org1Token.accessToken,
      "who_am_i"
    );
    nullOriginReq.headers.set("Origin", "null");
    const nullOriginRes = await SELF.fetch(nullOriginReq);
    expect(nullOriginRes.status).toBe(403);
    expect(nullOriginRes.headers.get("cache-control")).toBe("no-store");
    await nullOriginRes.text();
  });

  it("enforces unique (organizationId, userId) constraint from 0002_member_unique.sql", async () => {
    const { userId } = await signUpUser((r) => SELF.fetch(r), {
      name: "Unique Member",
      email: "unique-member@stockroom.example",
      password: "StrongPass!2026",
      companyName: "Unique Index Co",
    });

    const existing = await env.DB.prepare(
      `SELECT "organizationId" AS organizationId FROM "member" WHERE "userId" = ? LIMIT 1`
    )
      .bind(userId)
      .first<{ organizationId: string }>();
    expect(existing?.organizationId).toBeTruthy();

    await expect(
      env.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`
      )
        .bind(
          "dup-member-row-id",
          existing!.organizationId,
          userId,
          "member",
          new Date().toISOString()
        )
        .run()
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });

  it("returns 404 for unknown routes", async () => {
    const response = await SELF.fetch(`${BASE_URL}/health`);
    expect(response.status).toBe(404);
    await response.text();
  });
});
