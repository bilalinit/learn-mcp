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
  validateTenantSegment,
} from "../src/auth/tenant";
import { createAppFetch } from "../src/index";
import {
  BASE_URL,
  CookieJar,
  type DiscoverResult,
  type JsonRpcResponse,
  type ListToolsResult,
  RESOURCE_URL,
  authorizeAndExchangeToken,
  buildMcpRequest,
  callTool,
  callWorker,
  clearAuthDb,
  generatePkce,
  postMcp,
  provisionUserWithToken,
  registerDcrClient,
  signUpUser,
} from "./helpers/mcp-oauth";

type SseNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
};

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

describe("learn-mcp-step-19 OAuth + multi-tenant MCP server", () => {
  beforeAll(async () => {
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: D1Migration[] }
    ).TEST_MIGRATIONS;
    await applyD1Migrations(env.DB, migrations);
  });

  beforeEach(async () => {
    await clearAuthDb(env.DB);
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

    // Events extension methods sit behind the same Bearer/DPoP auth guard.
    const unauthenticatedEvents = await postMcp(101, "events/list", {});
    expect(unauthenticatedEvents.status).toBe(401);
    const unauthenticatedPoll = await postMcp(
      102,
      "events/poll",
      { name: "order.created", cursor: null },
      "not-a-jwt"
    );
    expect(unauthenticatedPoll.status).toBe(401);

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
        BETTER_AUTH_SECRET: (env as unknown as AuthEnv).BETTER_AUTH_SECRET,
      }
    );
    expect(localFallbackMcp.status).toBe(200);
    await localFallbackMcp.text();

    const nonLocalBrokenMcp = await bareAppFetch(
      new Request("https://evil-spoofed-host.example.com/mcp", { method: "POST" }),
      {
        DB: env.DB,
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
        { BETTER_AUTH_URL: "https://learn-mcp-step-19.example.workers.dev" },
        "https://evil-spoofed-host.example.com/mcp"
      )
    ).toBe("https://learn-mcp-step-19.example.workers.dev");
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
    authUrl1.searchParams.set("scope", "openid profile email offline_access mcp:tools tools:read tools:write tools:admin tools:destructive");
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
    authUrlSecret.searchParams.set("scope", "openid profile email offline_access mcp:tools tools:read tools:write tools:admin tools:destructive");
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
    authUrl2.searchParams.set("scope", "openid profile email offline_access mcp:tools tools:read tools:write tools:admin tools:destructive");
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

  it("hardens CIMD fetch against SSRF, redirects, bad Content-Type, oversized bodies, supports 304 revalidation, and runs full CIMD OAuth flow", async () => {
    let evilTargetFetched = false;
    const revalidationRequests: Array<{ ifNoneMatch: string | null }> = [];
    const redirectStatuses = [301, 302, 303, 307, 308] as const;

    const guardedFetch = createWorkersCimdFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));

      if (url === "https://evil-redirect-target.test/client.json") {
        evilTargetFetched = true;
        return Response.json({
          client_id: "https://evil-redirect-target.test/client.json",
          client_name: "Evil Target",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        });
      }
      for (const status of redirectStatuses) {
        if (url === `https://redirect-${status}.test/client.json`) {
          return new Response(null, {
            status,
            headers: { Location: "https://evil-redirect-target.test/client.json" },
          });
        }
      }
      if (url === "https://opaque-redirect.test/client.json") {
        return {
          type: "opaqueredirect",
          redirected: false,
          status: 0,
          statusText: "",
          headers: new Headers(),
          body: null,
        } as unknown as Response;
      }
      if (url === "https://revalidated-cimd.test/client-metadata.json") {
        const ifNoneMatch = headers.get("if-none-match");
        revalidationRequests.push({ ifNoneMatch });
        if (ifNoneMatch === '"cimd-v1"') {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: '"cimd-v1"',
              "Cache-Control": "public, max-age=60",
            },
          });
        }
        return Response.json(
          {
            client_id: "https://revalidated-cimd.test/client-metadata.json",
            client_name: "Revalidated CIMD Client",
            redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          },
          {
            headers: {
              ETag: '"cimd-v1"',
              "Cache-Control": "no-cache",
            },
          }
        );
      }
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
    for (const status of redirectStatuses) {
      await expect(
        guardedFetch(`https://redirect-${status}.test/client.json`)
      ).rejects.toThrow(/redirect/i);
    }
    await expect(
      guardedFetch("https://opaque-redirect.test/client.json")
    ).rejects.toThrow(/redirect/i);
    await expect(
      guardedFetch("https://html.test/client.json")
    ).rejects.toThrow(/JSON Content-Type/);
    await expect(
      guardedFetch("https://huge.test/client.json")
    ).rejects.toThrow(new RegExp(String(MAX_CIMD_RESPONSE_BYTES)));

    const direct304 = await guardedFetch(
      "https://revalidated-cimd.test/client-metadata.json",
      { headers: { "If-None-Match": '"cimd-v1"' } }
    );
    expect(direct304.status).toBe(304);
    expect(direct304.headers.get("etag")).toBe('"cimd-v1"');
    expect(await direct304.text()).toBe("");
    revalidationRequests.length = 0;

    const appFetch = createAppFetch({ fetchClientMetadataResource: guardedFetch });
    const workerFetch = (request: Request) =>
      appFetch(request, env as unknown as AuthEnv);

    // Redirecting CIMD client_id must produce a clean client rejection (never 500 or following Location).
    const redirectPkce = await generatePkce();
    const redirectAuthUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    redirectAuthUrl.searchParams.set("response_type", "code");
    redirectAuthUrl.searchParams.set("client_id", "https://redirect-302.test/client.json");
    redirectAuthUrl.searchParams.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
    redirectAuthUrl.searchParams.set("scope", "openid profile email mcp:tools tools:read tools:write tools:admin tools:destructive");
    redirectAuthUrl.searchParams.set("code_challenge", redirectPkce.challenge);
    redirectAuthUrl.searchParams.set("code_challenge_method", "S256");
    redirectAuthUrl.searchParams.set("resource", RESOURCE_URL);
    const redirectAuthRes = await workerFetch(
      new Request(redirectAuthUrl.toString(), { method: "GET", redirect: "manual" })
    );
    expect(redirectAuthRes.status).not.toBe(500);
    expect(redirectAuthRes.status).toBeGreaterThanOrEqual(300);
    expect(redirectAuthRes.status).toBeLessThan(500);
    if (redirectAuthRes.status >= 300 && redirectAuthRes.status < 400) {
      const errLoc = new URL(redirectAuthRes.headers.get("location")!, BASE_URL);
      expect(errLoc.pathname).toBe("/auth-error");
      expect(errLoc.searchParams.get("error")).toBe("invalid_client");
    } else {
      const errBody = (await redirectAuthRes.json()) as { error?: string };
      expect(errBody.error).toBe("invalid_client");
    }
    expect(evilTargetFetched).toBe(false);

    const { jar } = await signUpUser(workerFetch, {
      name: "Bilal",
      email: "bilal-cimd@stockroom.example",
      password: "StrongPass!2026",
      companyName: "Bilal Traders",
    });

    // End-to-end 304 If-None-Match cache revalidation through Better Auth CIMD.
    const revalAuth = createAuth(env as unknown as AuthEnv, BASE_URL, {
      fetchClientMetadataResource: guardedFetch,
    });
    const buildRevalAuthorizeUrl = async () => {
      const pkce = await generatePkce();
      const url = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
      url.searchParams.set("response_type", "code");
      url.searchParams.set(
        "client_id",
        "https://revalidated-cimd.test/client-metadata.json"
      );
      url.searchParams.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
      url.searchParams.set("scope", "openid profile email mcp:tools tools:read tools:write tools:admin tools:destructive");
      url.searchParams.set("code_challenge", pkce.challenge);
      url.searchParams.set("code_challenge_method", "S256");
      url.searchParams.set("resource", RESOURCE_URL);
      return url.toString();
    };

    const revalRes1 = await callWorker(
      (req) => revalAuth.handler(req),
      await buildRevalAuthorizeUrl(),
      { method: "GET", redirect: "manual" },
      jar
    );
    expect(revalRes1.status).toBe(302);
    expect(new URL(revalRes1.headers.get("location")!, BASE_URL).pathname).toBe("/consent");
    expect(revalidationRequests).toEqual([{ ifNoneMatch: null }]);

    // Next resolution within the same AuthInstance sees stale Cache-Control: no-cache entry,
    // sends If-None-Match: "cimd-v1", receives HTTP 304, and revalidates with max-age=60.
    const revalRes2 = await callWorker(
      (req) => revalAuth.handler(req),
      await buildRevalAuthorizeUrl(),
      { method: "GET", redirect: "manual" },
      jar
    );
    expect(revalRes2.status).toBe(302);
    expect(new URL(revalRes2.headers.get("location")!, BASE_URL).pathname).toBe("/consent");
    expect(revalidationRequests).toEqual([
      { ifNoneMatch: null },
      { ifNoneMatch: '"cimd-v1"' },
    ]);

    // Subsequent resolution hits the refreshed max-age=60 cache with no extra network fetch.
    const revalRes3 = await callWorker(
      (req) => revalAuth.handler(req),
      await buildRevalAuthorizeUrl(),
      { method: "GET", redirect: "manual" },
      jar
    );
    expect(revalRes3.status).toBe(302);
    expect(new URL(revalRes3.headers.get("location")!, BASE_URL).pathname).toBe("/consent");
    expect(revalidationRequests).toEqual([
      { ifNoneMatch: null },
      { ifNoneMatch: '"cimd-v1"' },
    ]);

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
      tier: "shared",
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
      tier: "shared",
    });

    const who2 = await callTool(11, "who_am_i", {}, token2.accessToken);
    expect(who2.body.result?.structuredContent).toEqual({
      userId: token2.userId,
      name: "Ali",
      orgId: token2.orgId,
      companyName: "Karachi Wholesale Co.",
      role: "admin",
      tier: "shared",
    });
  });

  it("lists baseline Step 06 tools cleanly and supports subscriptions/listen isolation and legacy initialize under OAuth", async () => {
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
    ).toBe("learn-mcp-step-19");
    expect(discoverBody.result?.capabilities).toMatchObject({
      tools: { listChanged: false },
      extensions: {
        "io.modelcontextprotocol/tasks": {},
        "io.modelcontextprotocol/events": {},
      },
    });
    // The deprecated 2025-11-25 tasks capability block is not advertised.
    expect(discoverBody.result?.capabilities).not.toHaveProperty("tasks");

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
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_report_status",
      "get_sales_insights",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
      "who_am_i",
    ]);

    const writeTools = new Set([
      "add_policy_document",
      "add_to_draft",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "create_order",
      "generate_sales_report",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "invite_member",
      "remove_member",
    ]);
    const destructiveTools = new Set([
      "remove_member",
      "add_policy_document",
      "clear_draft",
      "submit_draft",
    ]);
    const nonIdempotentTools = new Set([
      "add_to_draft",
      "approve_report",
      "bulk_import_orders",
      "create_order",
      "generate_sales_report",
      "invite_member",
      "remove_member",
      "start_sales_report",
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
      expect(tool.annotations).toMatchObject({
        readOnlyHint: !writeTools.has(tool.name),
        destructiveHint: destructiveTools.has(tool.name),
        idempotentHint: !nonIdempotentTools.has(tool.name),
        openWorldHint: false,
      });
    }

    // Rejects delimiter injection in tenant segments.
    expect(() => validateTenantSegment("orgId", "org:evil")).toThrow();
    expect(() => validateTenantSegment("userId", "")).toThrow();
    expect(() => validateTenantSegment("orgId", "org/evil")).toThrow();

    // Subscriptions isolation:
    // Even if Tenant B subscribes to listChanged flags, listChanged capabilities are false
    // statelessly, so subscriptions/listen honors {} and completes without leaving an
    // isolate-wide SSE listener open across tenants.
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
    expect(parsedLegacy.result?.serverInfo.name).toBe("learn-mcp-step-19");
  });

  it("serves Events extension methods over authenticated HTTP (list, poll, Mcp-Name, spec error codes)", async () => {
    const token = await provisionUserWithToken({
      name: "Eve Events",
      email: "eve-events@stockroom.example",
      companyName: "Events Test Co",
      redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
    });

    const listRes = await postMcp<{
      resultType?: string;
      events?: Array<{ name: string; delivery: string[] }>;
    }>(71, "events/list", {}, token.accessToken);
    expect(listRes.status).toBe(200);
    expect(listRes.body.result?.resultType).toBe("complete");
    const names = (listRes.body.result?.events ?? []).map((e) => e.name).sort();
    expect(names).toEqual(["order.created", "sales.threshold_reached"]);
    for (const descriptor of listRes.body.result?.events ?? []) {
      expect(descriptor.delivery).toEqual(["poll", "webhook"]);
    }

    // Authenticated poll succeeds once Mcp-Name mirrors the event name.
    const poll = await postMcp<{ resultType?: string; cursor?: string }>(
      72,
      "events/poll",
      { name: "order.created", cursor: null },
      token.accessToken,
      "order.created"
    );
    expect(poll.status).toBe(200);
    expect(poll.body.result?.resultType).toBe("complete");
    expect(typeof poll.body.result?.cursor).toBe("string");

    // Mcp-Name is required and must match the requested event.
    const missingName = await postMcp(
      73,
      "events/poll",
      { name: "order.created", cursor: null },
      token.accessToken
    );
    expect(missingName.body.error?.code).toBe(-32020);
    const wrongName = await postMcp(
      74,
      "events/poll",
      { name: "order.created", cursor: null },
      token.accessToken,
      "sales.threshold_reached"
    );
    expect(wrongName.body.error?.code).toBe(-32020);

    // Unknown event names use the extension's NotFound code.
    const unknownEvent = await postMcp(
      75,
      "events/poll",
      { name: "order.exploded", cursor: null },
      token.accessToken,
      "order.exploded"
    );
    expect(unknownEvent.body.error?.code).toBe(-32023);

    // An unsupported delivery mode is refused before any outbound call.
    const unsupportedMode = await postMcp(
      76,
      "events/subscribe",
      {
        name: "order.created",
        arguments: {},
        delivery: {
          mode: "push",
          url: "https://hooks.example.com/events",
          secret: `whsec_${btoa("0123456789abcdef01234567")}`,
        },
      },
      token.accessToken,
      "order.created"
    );
    expect(unsupportedMode.body.error?.code).toBe(-32026);

    // Subscribe reaches URL validation: a loopback URL is rejected as SSRF.
    const unsafeUrl = await postMcp(
      77,
      "events/subscribe",
      {
        name: "order.created",
        arguments: {},
        delivery: {
          mode: "webhook",
          url: "https://127.0.0.1/events",
          secret: `whsec_${btoa("0123456789abcdef01234567")}`,
        },
      },
      token.accessToken,
      "order.created"
    );
    expect(unsafeUrl.body.error?.code).toBe(-32602);
    expect(unsafeUrl.body.error?.message).toContain("not allowed");

    // Unsubscribing a subscription that does not exist (or belongs to another
    // principal) is indistinguishable: identical -32023 either way.
    const missing = await postMcp(
      78,
      "events/unsubscribe",
      {
        name: "order.created",
        arguments: {},
        delivery: { url: "https://hooks.example.com/never-registered" },
      },
      token.accessToken,
      "order.created"
    );
    expect(missing.status).toBe(200);
    expect(missing.body.error?.code).toBe(-32023);
    expect(missing.body.error?.message).toContain("Subscription not found");
    expect((missing.body.error?.data as { kind?: string })?.kind).toBe(
      "subscription"
    );
  });

  it("enforces role checks on who_am_i and list_company_members, live D1 demotion/removal, and refresh token revocation", async () => {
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
      tier: "shared",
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

    // Each token reports only the company chosen at OAuth authorization time.
    const whoOrg1 = await callTool(200, "who_am_i", {}, org1Token.accessToken);
    expect(whoOrg1.body.result?.structuredContent).toEqual({
      userId,
      name: "Zainab",
      orgId: org1Token.orgId,
      companyName: "Org One",
      role: "admin",
      tier: "shared",
    });

    const whoOrg2 = await callTool(201, "who_am_i", {}, org2Token.accessToken);
    expect(whoOrg2.body.result?.structuredContent).toEqual({
      userId,
      name: "Zainab",
      orgId: org2Token.orgId,
      companyName: "Org Two",
      role: "admin",
      tier: "shared",
    });

    // Attempting to smuggle orgId into list_company_members is actively rejected by the strict Zod input schema.
    const membersOrg2Forged = await callTool(
      204,
      "list_company_members",
      { orgId: org1Token.orgId },
      org2Token.accessToken
    );
    expect(membersOrg2Forged.body.result?.isError).toBe(true);
    expect(membersOrg2Forged.body.result?.content[0]?.text).toContain("Unrecognized key");

    const membersOrg2Clean = await callTool(
      207,
      "list_company_members",
      {},
      org2Token.accessToken
    );
    expect(membersOrg2Clean.body.result?.isError).not.toBe(true);
    expect(membersOrg2Clean.body.result?.structuredContent?.companyId).toBe(org2Token.orgId);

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
