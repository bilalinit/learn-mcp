import { SELF } from "cloudflare:test";
import { expect } from "vitest";
import { ORG_ID_CLAIM } from "../../src/auth/tenant";

export const PROTOCOL_VERSION = "2026-07-28";
export const BASE_URL = "http://localhost";
export const RESOURCE_URL = `${BASE_URL}/mcp`;
export const DEFAULT_CLAUDE_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

export type JsonRpcResponse<T> = {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
};

export type CallToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

export type ListedTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: {
    additionalProperties?: boolean;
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

export type ListToolsResult = {
  tools: ListedTool[];
};

export type DiscoverResult = {
  supportedVersions: string[];
  capabilities: {
    tools?: { listChanged?: boolean };
  };
};

export type TokenBundle = {
  accessToken: string;
  refreshToken?: string;
  userId: string;
  orgId: string;
  clientId: string;
  cookieHeader: string;
};

export class CookieJar {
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

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = toBase64Url(verifierBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

export function decodeJwtPayloadUnsafe(token: string): Record<string, unknown> {
  const payloadB64 = token.split(".")[1] ?? "";
  const normalized = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const json = atob(normalized + pad);
  return JSON.parse(json) as Record<string, unknown>;
}

export async function callWorker(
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

export async function registerDcrClient(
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

export async function signUpUser(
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

export async function authorizeAndExchangeToken(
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
    options.scopes ?? "openid profile email offline_access mcp:tools tools:read tools:write tools:admin tools:destructive"
  );
  authUrl.searchParams.set("code_challenge", pkce.challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", RESOURCE_URL);
  authUrl.searchParams.set("state", state);
  if (options.prompt) {
    authUrl.searchParams.set("prompt", options.prompt);
  }

  const nextRes = await callWorker(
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

export async function provisionUserWithToken(
  input: {
    name: string;
    email: string;
    password?: string;
    companyName?: string;
    redirectUri?: string;
  },
  fetchFn: (request: Request) => Promise<Response> = (r) => SELF.fetch(r)
): Promise<TokenBundle> {
  const redirectUri = input.redirectUri ?? DEFAULT_CLAUDE_REDIRECT_URI;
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

export async function createDeterministicOrgToken(
  db: D1Database,
  input: {
    name: string;
    email: string;
    orgId: string;
    companyName: string;
    role?: "admin" | "member";
  }
): Promise<TokenBundle> {
  const fetchFn = (r: Request) => SELF.fetch(r);
  const clientId = await registerDcrClient(
    fetchFn,
    DEFAULT_CLAUDE_REDIRECT_URI,
    `Test ${input.orgId}`
  );
  const { userId, jar } = await signUpUser(fetchFn, {
    name: input.name,
    email: input.email,
    password: "StrongPass!2026",
  });

  const nowIso = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`
      )
      .bind(input.orgId, input.companyName, input.orgId.replace(/_/g, "-"), nowIso),
    db
      .prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`
      )
      .bind(`mem_${input.orgId}`, input.orgId, userId, input.role ?? "admin", nowIso),
  ]);

  const token = await authorizeAndExchangeToken(fetchFn, jar, {
    clientId,
    redirectUri: DEFAULT_CLAUDE_REDIRECT_URI,
    selectOrganizationId: input.orgId,
  });
  expect(token.orgId).toBe(input.orgId);
  return token;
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

export function buildMcpRequest(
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

/**
 * Step 19: recognise a destructive-tool confirmation challenge in a
 * `tools/call` result and build the confirming retry — either the modern
 * `input_required` shape (sealed `requestState` + elicitation answer) or the
 * two-call fallback shape (sealed `confirmationToken` + typed word arguments).
 * Returns `undefined` when the result is not a confirmation challenge.
 */
function confirmationRetryParams(
  result: unknown,
  params: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (typeof result !== "object" || result === null) {
    return undefined;
  }
  const record = result as Record<string, unknown>;
  if (
    record.resultType === "input_required" &&
    typeof record.requestState === "string"
  ) {
    const inputRequests = record.inputRequests as
      | Record<string, { params?: Record<string, unknown> }>
      | undefined;
    const confirmParams = inputRequests?.confirm?.params;
    const schema = confirmParams?.requestedSchema as
      | {
          properties?: Record<string, { description?: string }>;
        }
      | undefined;
    const description = schema?.properties?.confirmText?.description ?? "";
    const message = typeof confirmParams?.message === "string" ? confirmParams.message : "";
    const expected =
      /Type "([^"]+)" to confirm/.exec(description)?.[1] ??
      /Type "([^"]+)" to confirm/.exec(message)?.[1];
    if (!expected) {
      return undefined;
    }
    return {
      ...params,
      requestState: record.requestState,
      inputResponses: {
        confirm: { action: "accept", content: { confirmText: expected } },
      },
    };
  }
  const structured = record.structuredContent as
    | Record<string, unknown>
    | undefined;
  if (
    structured?.confirmationRequired === true &&
    typeof structured.confirmationToken === "string"
  ) {
    // H1: the expected word is no longer a structured field — parse it from
    // the human-facing text (structured summary mirrors the text content).
    const contentText = Array.isArray(record.content)
      ? record.content
          .map((c) =>
            typeof (c as { text?: unknown })?.text === "string"
              ? (c as { text: string }).text
              : ""
          )
          .join("\n")
      : "";
    const expected =
      /Type "([^"]+)" to confirm/.exec(
        typeof structured.summary === "string" ? structured.summary : ""
      )?.[1] ?? /Type "([^"]+)" to confirm/.exec(contentText)?.[1];
    if (!expected) {
      return undefined;
    }
    const args =
      typeof params.arguments === "object" && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {};
    return {
      ...params,
      arguments: {
        ...args,
        confirmationToken: structured.confirmationToken,
        confirmText: expected,
      },
    };
  }
  return undefined;
}

export async function postMcp<T>(
  id: number,
  method: string,
  params: Record<string, unknown>,
  token?: string,
  mcpName?: string,
  fetchFn: (request: Request) => Promise<Response> = (r) => SELF.fetch(r),
  options?: { autoConfirm?: boolean }
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
  let response = await fetchFn(
    buildMcpRequest(id, method, params, token, mcpName)
  );
  let body = (await response.json()) as JsonRpcResponse<T>;
  // Step 19: destructive tools now ask for confirmation first. Pre-existing
  // suites call them through this helper expecting the confirmed outcome, so
  // transparently complete the confirmation round-trip (bounded loop). Tests
  // for the confirmation flow itself pass `{ autoConfirm: false }` and assert
  // on the first response.
  if (options?.autoConfirm !== false && method === "tools/call") {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const retryParams = confirmationRetryParams(body.result, params);
      if (!retryParams) {
        break;
      }
      response = await fetchFn(
        buildMcpRequest(id, method, retryParams, token, mcpName)
      );
      body = (await response.json()) as JsonRpcResponse<T>;
    }
  }
  return { status: response.status, headers: response.headers, body };
}

export async function callTool(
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

export async function clearAuthDb(db: D1Database): Promise<void> {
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
    "tenants",
    "organization",
    "session",
    "account",
    "verification",
    "user",
    "jwks",
  ];
  await db.batch(tablesToClear.map((table) => db.prepare(`DELETE FROM "${table}"`)));
}
