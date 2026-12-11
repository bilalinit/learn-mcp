/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  applyD1Migrations,
  env,
  SELF,
} from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createTenantEnvelope,
  tenantKey,
  tenantObjectName,
} from "../src/auth/tenant";
import {
  DatabaseConfigurationError,
  resolveDatabaseUrl,
  withPgClient,
} from "../src/db/client";
import { resolveTenantHyperdrive } from "../src/db/router";
import { clearCachedCompanySettings } from "../src/db/settings";
import {
  type CallToolResult,
  clearAuthDb,
  postMcp,
  provisionUserWithToken,
  signUpUser,
} from "./helpers/mcp-oauth";

describe("Step 07 tenant helpers, router, company tools & invitations", () => {
  const testEnv = env as unknown as {
    DB: D1Database;
    TENANT_SETTINGS: KVNamespace;
    HYPERDRIVE?: Hyperdrive;
    HYPERDRIVE_ENTERPRISE?: Hyperdrive;
    TEST_DATABASE_URL?: string;
    TEST_ENTERPRISE_DATABASE_URL?: string;
    TEST_MIGRATIONS: D1Migration[];
  };

  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await clearAuthDb(testEnv.DB);
    const kvList = await testEnv.TENANT_SETTINGS.list();
    for (const k of kvList.keys) {
      await testEnv.TENANT_SETTINGS.delete(k.name);
    }
  });

  afterAll(async () => {
    for (const url of [
      testEnv.TEST_DATABASE_URL,
      testEnv.TEST_ENTERPRISE_DATABASE_URL,
    ]) {
      if (!url) continue;
      const resolved = resolveDatabaseUrl({ DATABASE_URL: url });
      await withPgClient(resolved, async (client) => {
        await client.query(
          "DELETE FROM public.company_settings WHERE org_id LIKE 'org_%'"
        );
      });
    }
  });

  it("builds tenantKey, tenantObjectName, and TenantEnvelope while rejecting delimiter injection", () => {
    const ctx = {
      orgId: "org_alpha_1",
      userId: "user_ayesha_1",
      requestId: "req_abc_123",
    };

    expect(tenantKey(ctx, "settings")).toBe("org:org_alpha_1:settings");
    expect(tenantKey(ctx, "cache", "summary")).toBe(
      "org:org_alpha_1:cache:summary"
    );
    expect(tenantObjectName(ctx)).toBe("org:org_alpha_1:user:user_ayesha_1");
    expect(tenantObjectName(ctx, "company")).toBe("org:org_alpha_1");
    expect(createTenantEnvelope(ctx)).toEqual({
      orgId: "org_alpha_1",
      userId: "user_ayesha_1",
      requestId: "req_abc_123",
    });

    expect(() => tenantKey(ctx)).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx, "bad:part")).toThrow();
    expect(() => tenantKey({ orgId: "org/evil" }, "settings")).toThrow();
    expect(() =>
      tenantObjectName({ orgId: "org_alpha_1", userId: "user:evil" })
    ).toThrow();
    expect(() =>
      createTenantEnvelope({
        orgId: "org_alpha_1",
        userId: "user_1",
        requestId: "req with space",
      })
    ).toThrow();
  });

  it("routes shared vs enterprise Hyperdrive bindings and fails closed on mismatch or missing binding", () => {
    const bindings = {
      HYPERDRIVE: { connectionString: "postgresql://shared.local/neondb" },
      HYPERDRIVE_ENTERPRISE: {
        connectionString: "postgresql://ent.local/neondb_enterprise",
      },
    };

    expect(
      resolveTenantHyperdrive(bindings, {
        tier: "shared",
        dbBindingName: "HYPERDRIVE",
      }).connectionString
    ).toBe("postgresql://shared.local/neondb");

    expect(
      resolveTenantHyperdrive(bindings, {
        tier: "enterprise",
        dbBindingName: "HYPERDRIVE_ENTERPRISE",
      }).connectionString
    ).toBe("postgresql://ent.local/neondb_enterprise");

    expect(() =>
      resolveTenantHyperdrive(bindings, {
        tier: "shared",
        dbBindingName: "HYPERDRIVE_ENTERPRISE",
      })
    ).toThrow(DatabaseConfigurationError);

    expect(() =>
      resolveTenantHyperdrive(
        { HYPERDRIVE: bindings.HYPERDRIVE },
        {
          tier: "enterprise",
          dbBindingName: "HYPERDRIVE_ENTERPRISE",
        }
      )
    ).toThrow(DatabaseConfigurationError);
  });

  it("supports get_company_settings KV cache, admin-only update_company_settings, and enterprise DB routing", async () => {
    const adminToken = await provisionUserWithToken({
      name: "Admin Enterprise",
      email: "ent-admin@stockroom.example",
      companyName: "Enterprise Retail Co",
    });

    // Promote this org to enterprise tier in D1 tenants table.
    await testEnv.DB.prepare(
      `UPDATE "tenants"
       SET "tier" = 'enterprise', "db_binding_name" = 'HYPERDRIVE_ENTERPRISE'
       WHERE "org_id" = ?`
    )
      .bind(adminToken.orgId)
      .run();

    // who_am_i reports enterprise tier.
    const whoRes = await postMcp<CallToolResult>(
      1,
      "tools/call",
      { name: "who_am_i", arguments: {} },
      adminToken.accessToken,
      "who_am_i"
    );
    expect(whoRes.status).toBe(200);
    expect(whoRes.body.result?.structuredContent).toMatchObject({
      orgId: adminToken.orgId,
      role: "admin",
      tier: "enterprise",
    });

    // Initial get_company_settings hits enterprise DB (default) and populates KV under org:<id>:settings.
    const get1 = await postMcp<CallToolResult>(
      2,
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      adminToken.accessToken,
      "get_company_settings"
    );
    expect(get1.body.result?.isError).not.toBe(true);
    expect(get1.body.result?.structuredContent).toMatchObject({
      companyId: adminToken.orgId,
      currency: "USD",
      fiscalYearStart: 1,
      salesThreshold: 1000,
      configured: false,
      source: "default",
    });

    const cachedRaw = await testEnv.TENANT_SETTINGS.get(
      tenantKey(adminToken.orgId, "settings"),
      "json"
    );
    expect(cachedRaw).toMatchObject({ currency: "USD" });

    // Second call hits KV cache.
    const get2 = await postMcp<CallToolResult>(
      3,
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      adminToken.accessToken,
      "get_company_settings"
    );
    expect(get2.body.result?.structuredContent).toMatchObject({
      source: "kv_cache",
    });

    // Admin updates settings -> writes to enterprise Neon DB and clears KV cache.
    const updRes = await postMcp<CallToolResult>(
      4,
      "tools/call",
      {
        name: "update_company_settings",
        arguments: {
          currency: "pkr",
          fiscalYearStart: 7,
          salesThreshold: 2500.5,
        },
      },
      adminToken.accessToken,
      "update_company_settings"
    );
    expect(updRes.body.result?.isError).not.toBe(true);
    expect(updRes.body.result?.structuredContent).toMatchObject({
      currency: "PKR",
      fiscalYearStart: 7,
      salesThreshold: 2500.5,
      configured: true,
      cacheCleared: true,
    });

    // KV cache was cleared; next read loads from enterprise database (and NOT shared DB).
    expect(
      await testEnv.TENANT_SETTINGS.get(tenantKey(adminToken.orgId, "settings"))
    ).toBeNull();

    const get3 = await postMcp<CallToolResult>(
      5,
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      adminToken.accessToken,
      "get_company_settings"
    );
    expect(get3.body.result?.structuredContent).toMatchObject({
      currency: "PKR",
      fiscalYearStart: 7,
      salesThreshold: 2500.5,
      configured: true,
      source: "database",
    });

    // Confirm row exists in neondb_enterprise and NOT in shared neondb.
    await withPgClient(
      resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_ENTERPRISE_DATABASE_URL }),
      async (client) => {
        const res = await client.query(
          "SELECT currency::text FROM public.company_settings WHERE org_id = $1",
          [adminToken.orgId]
        );
        expect(res.rows).toEqual([{ currency: "PKR" }]);
      }
    );
    await withPgClient(
      resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL }),
      async (client) => {
        const res = await client.query(
          "SELECT currency::text FROM public.company_settings WHERE org_id = $1",
          [adminToken.orgId]
        );
        expect(res.rows).toEqual([]);
      }
    );
  });

  it("supports invite_member, /accept-invitation email verification & match, list_my_companies, and remove_member revocation", async () => {
    const adminToken = await provisionUserWithToken({
      name: "Admin Nadia",
      email: "nadia@stockroom.example",
      companyName: "Nadia Distributors",
    });

    // Sign up invitee (emailVerified starts false) and an unrelated user.
    const { userId: inviteeId, jar: inviteeJar } = await signUpUser(
      (r) => SELF.fetch(r),
      {
        name: "Invitee Tariq",
        email: "tariq@stockroom.example",
        password: "StrongPass!2026",
      }
    );
    const { jar: otherJar } = await signUpUser((r) => SELF.fetch(r), {
      name: "Other User",
      email: "intruder@stockroom.example",
      password: "StrongPass!2026",
    });

    // Admin invites Tariq as member.
    const inviteRes = await postMcp<CallToolResult>(
      10,
      "tools/call",
      {
        name: "invite_member",
        arguments: { email: "tariq@stockroom.example", role: "member" },
      },
      adminToken.accessToken,
      "invite_member"
    );
    expect(inviteRes.body.result?.isError).not.toBe(true);
    const invitationId = String(
      inviteRes.body.result?.structuredContent?.invitationId
    );
    expect(invitationId.length).toBeGreaterThan(0);

    // Unauthenticated GET /accept-invitation redirects to /sign-in?redirect=...
    const unauthGet = await SELF.fetch(
      `http://localhost/accept-invitation?id=${encodeURIComponent(invitationId)}`,
      { redirect: "manual" }
    );
    expect(unauthGet.status).toBe(302);
    expect(unauthGet.headers.get("location")).toContain("/sign-in?redirect=");

    // Unverified email cannot accept invitation (403).
    const unverifiedPost = await SELF.fetch("http://localhost/accept-invitation", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: inviteeJar.toHeader(),
      },
      body: JSON.stringify({ id: invitationId }),
    });
    expect(unverifiedPost.status).toBe(403);

    // Mark both test users' emails verified in D1; mismatched email still gets 403.
    await testEnv.DB.prepare(
      `UPDATE "user" SET "emailVerified" = 1 WHERE "email" IN (?, ?)`
    )
      .bind("tariq@stockroom.example", "intruder@stockroom.example")
      .run();

    const wrongEmailPost = await SELF.fetch("http://localhost/accept-invitation", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: otherJar.toHeader(),
      },
      body: JSON.stringify({ id: invitationId }),
    });
    expect(wrongEmailPost.status).toBe(403);

    // Matching verified invitee accepts via GET + POST.
    const validGet = await SELF.fetch(
      `http://localhost/accept-invitation?id=${encodeURIComponent(invitationId)}`,
      { headers: { Cookie: inviteeJar.toHeader() } }
    );
    expect(validGet.status).toBe(200);
    expect(await validGet.text()).toContain("Nadia Distributors");

    const validPost = await SELF.fetch("http://localhost/accept-invitation", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: inviteeJar.toHeader(),
      },
      body: JSON.stringify({ id: invitationId }),
    });
    expect(validPost.status).toBe(200);
    const acceptedJson = (await validPost.json()) as {
      ok: boolean;
      organizationId: string;
      role: string;
    };
    expect(acceptedJson.ok).toBe(true);
    expect(acceptedJson.organizationId).toBe(adminToken.orgId);
    expect(acceptedJson.role).toBe("member");

    // Re-accepting is blocked (409).
    const replayPost = await SELF.fetch("http://localhost/accept-invitation", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: inviteeJar.toHeader(),
      },
      body: JSON.stringify({ id: invitationId }),
    });
    expect(replayPost.status).toBe(409);

    // Provision Tariq's OAuth token scoped to Nadia Distributors.
    const { registerDcrClient, authorizeAndExchangeToken } = await import(
      "./helpers/mcp-oauth"
    );
    const clientId = await registerDcrClient(
      (r) => SELF.fetch(r),
      "https://claude.ai/api/mcp/auth_callback",
      "Claude Invitee"
    );
    const tariqToken = await authorizeAndExchangeToken(
      (r) => SELF.fetch(r),
      inviteeJar,
      {
        clientId,
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        selectOrganizationId: adminToken.orgId,
      }
    );
    expect(tariqToken.userId).toBe(inviteeId);
    expect(tariqToken.orgId).toBe(adminToken.orgId);

    // list_my_companies lists both Tariq's personal workspace and Nadia Distributors.
    const listRes = await postMcp<CallToolResult>(
      11,
      "tools/call",
      { name: "list_my_companies", arguments: {} },
      tariqToken.accessToken,
      "list_my_companies"
    );
    expect(listRes.body.result?.isError).not.toBe(true);
    expect(listRes.body.result?.structuredContent?.totalCompanies).toBe(2);
    expect(
      String(listRes.body.result?.structuredContent?.switchingGuidance)
    ).toContain("reconnect");

    // Regular member is refused (403-style isError: true) on admin-only tools.
    for (const [toolName, args] of [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "x@stockroom.example", role: "member" }],
      ["remove_member", { email: "nadia@stockroom.example" }],
    ] as const) {
      const denied = await postMcp<CallToolResult>(
        12,
        "tools/call",
        { name: toolName, arguments: args },
        tariqToken.accessToken,
        toolName
      );
      expect(denied.body.result?.isError).toBe(true);
      expect(denied.body.result?.content[0]?.text).toContain("403");
    }

    // Admin cannot remove self or last admin.
    const selfRemove = await postMcp<CallToolResult>(
      13,
      "tools/call",
      { name: "remove_member", arguments: { email: "nadia@stockroom.example" } },
      adminToken.accessToken,
      "remove_member"
    );
    expect(selfRemove.body.result?.isError).toBe(true);

    // Admin removes Tariq -> Tariq's very next /mcp call fails immediately (403).
    const removedRes = await postMcp<CallToolResult>(
      14,
      "tools/call",
      { name: "remove_member", arguments: { email: "tariq@stockroom.example" } },
      adminToken.accessToken,
      "remove_member"
    );
    expect(removedRes.body.result?.isError).not.toBe(true);
    expect(removedRes.body.result?.structuredContent).toMatchObject({
      removedEmail: "tariq@stockroom.example",
      tokensRevoked: true,
    });

    const nextCall = await postMcp<CallToolResult>(
      15,
      "tools/call",
      { name: "who_am_i", arguments: {} },
      tariqToken.accessToken,
      "who_am_i"
    );
    expect(nextCall.status).toBe(403);

    // clearCachedCompanySettings reports false when KV is unavailable and true when KV succeeds.
    expect(
      await clearCachedCompanySettings(undefined, {
        orgId: adminToken.orgId,
        userId: adminToken.userId,
        requestId: "req_kv_none",
        tier: "shared",
      })
    ).toBe(false);
    expect(
      await clearCachedCompanySettings(testEnv.TENANT_SETTINGS, {
        orgId: adminToken.orgId,
        userId: adminToken.userId,
        requestId: "req_kv_ok",
        tier: "shared",
      })
    ).toBe(true);
  });

  it("revokes OAuth tokens and active session org when removed via Better Auth's stock organization endpoint (afterRemoveMember hook)", async () => {
    const adminToken = await provisionUserWithToken({
      name: "Hook Admin",
      email: "hook-admin@stockroom.example",
      companyName: "Hook Test Co",
    });

    const { userId: memberId, jar: memberJar } = await signUpUser(
      (r) => SELF.fetch(r),
      {
        name: "Hook Member",
        email: "hook-member@stockroom.example",
        password: "StrongPass!2026",
      }
    );
    await testEnv.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'member', ?)`
    )
      .bind(
        "mem_hook_" + crypto.randomUUID().slice(0, 8),
        adminToken.orgId,
        memberId,
        new Date().toISOString()
      )
      .run();

    const { registerDcrClient, authorizeAndExchangeToken } = await import(
      "./helpers/mcp-oauth"
    );
    const clientId = await registerDcrClient(
      (r) => SELF.fetch(r),
      "https://claude.ai/api/mcp/auth_callback",
      "Claude Hook Member"
    );
    const memberToken = await authorizeAndExchangeToken(
      (r) => SELF.fetch(r),
      memberJar,
      {
        clientId,
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        selectOrganizationId: adminToken.orgId,
      }
    );

    const stockRemoveRes = await SELF.fetch(
      "http://localhost/api/auth/organization/remove-member",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
          Cookie: adminToken.cookieHeader,
        },
        body: JSON.stringify({
          memberIdOrEmail: "hook-member@stockroom.example",
          organizationId: adminToken.orgId,
        }),
      }
    );
    expect(stockRemoveRes.ok).toBe(true);

    const nextMcp = await postMcp<CallToolResult>(
      20,
      "tools/call",
      { name: "who_am_i", arguments: {} },
      memberToken.accessToken,
      "who_am_i"
    );
    expect(nextMcp.status).toBe(403);

    const refreshRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: memberToken.refreshToken!,
        client_id: memberToken.clientId,
      }).toString(),
    });
    expect(refreshRes.ok).toBe(false);
  });
});
