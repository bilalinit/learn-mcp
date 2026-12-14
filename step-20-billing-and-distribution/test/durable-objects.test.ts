/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  SELF,
  applyD1Migrations,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/auth";
import type { TenantContext } from "../src/auth/tenant";
import { forTenantOnClient, resolveDatabaseUrl, withPgClient } from "../src/db/client";
import { createOrderForTenant } from "../src/db/orders";
import { seedOrgFromDemo } from "../src/db/seed";
import {
  DRAFT_TTL_MS,
  WRITE_RATE_LIMIT_PER_MINUTE,
  buildOrderIdForDraft,
  getUserStateObjectName,
  getUserStateStub,
  type UserState,
} from "../src/do/user-state";
import {
  BASE_URL,
  DEFAULT_CLAUDE_REDIRECT_URI,
  authorizeAndExchangeToken,
  clearAuthDb,
  createDeterministicOrgToken,
  postMcp,
  registerDcrClient,
  signUpUser,
  type CallToolResult,
} from "./helpers/mcp-oauth";

const ORG_DO_ALPHA = "org_do_alpha";
const ORG_DO_BETA = "org_do_beta";
const ORG_DO_RATELIMIT = "org_do_ratelimit";

async function cleanupPgOrgs(dbUrl: string): Promise<void> {
  await withPgClient(dbUrl, async (client) => {
    for (const orgId of [ORG_DO_ALPHA, ORG_DO_BETA, ORG_DO_RATELIMIT]) {
      await forTenantOnClient(client, orgId, async () => {
        await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
      });
    }
  });
}

async function callDoTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
  token: string
): Promise<CallToolResult> {
  const res = await postMcp<CallToolResult>(
    id,
    "tools/call",
    { name, arguments: args },
    token,
    name
  );
  expect(res.status).toBe(200);
  expect(res.body.error).toBeUndefined();
  expect(res.body.result).toBeDefined();
  return res.body.result!;
}

async function createMemberTokenInExistingOrg(input: {
  name: string;
  email: string;
  orgId: string;
  role?: "admin" | "member";
}) {
  const { userId, jar } = await signUpUser((r) => SELF.fetch(r), {
    name: input.name,
    email: input.email,
    password: "StrongPassword123!",
  });

  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(
      `mem_${input.orgId}_${userId}`,
      input.orgId,
      userId,
      input.role ?? "member",
      nowIso
    )
    .run();

  const clientId = await registerDcrClient(
    (r) => SELF.fetch(r),
    DEFAULT_CLAUDE_REDIRECT_URI,
    `Claude ${input.name}`
  );
  return authorizeAndExchangeToken((r) => SELF.fetch(r), jar, {
    clientId,
    redirectUri: DEFAULT_CLAUDE_REDIRECT_URI,
    selectOrganizationId: input.orgId,
  });
}

async function provisionSharedUserAcrossTwoOrgs(
  email: string,
  orgA: { id: string; name: string },
  orgB: { id: string; name: string }
): Promise<{
  userId: string;
  tokenOrgA: string;
  tokenOrgB: string;
}> {
  const { userId, jar } = await signUpUser((r) => SELF.fetch(r), {
    name: "Shared Multi-Org Rep",
    email,
    password: "StrongPassword123!",
  });

  const nowIso = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
       VALUES (?, ?, ?, ?)`
    ).bind(orgA.id, orgA.name, orgA.id.replace(/_/g, "-"), nowIso),
    env.DB.prepare(
      `INSERT INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
       VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`
    ).bind(orgA.id, nowIso, nowIso),
    env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'admin', ?)`
    ).bind(`mem_${orgA.id}_${userId}`, orgA.id, userId, nowIso),
    env.DB.prepare(
      `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
       VALUES (?, ?, ?, ?)`
    ).bind(orgB.id, orgB.name, orgB.id.replace(/_/g, "-"), nowIso),
    env.DB.prepare(
      `INSERT INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
       VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`
    ).bind(orgB.id, nowIso, nowIso),
    env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'admin', ?)`
    ).bind(`mem_${orgB.id}_${userId}`, orgB.id, userId, nowIso),
  ]);

  const clientId = await registerDcrClient(
    (r) => SELF.fetch(r),
    DEFAULT_CLAUDE_REDIRECT_URI,
    "Claude Step 20 DO Test"
  );

  const auth = createAuth(env as Parameters<typeof createAuth>[0], BASE_URL);
  expect(auth).toBeDefined();

  const tokenA = await authorizeAndExchangeToken((r) => SELF.fetch(r), jar, {
    clientId,
    redirectUri: DEFAULT_CLAUDE_REDIRECT_URI,
    selectOrganizationId: orgA.id,
  });
  const tokenB = await authorizeAndExchangeToken((r) => SELF.fetch(r), jar, {
    clientId,
    redirectUri: DEFAULT_CLAUDE_REDIRECT_URI,
    selectOrganizationId: orgB.id,
  });

  expect(tokenA.userId).toBe(userId);
  expect(tokenB.userId).toBe(userId);
  expect(tokenA.orgId).toBe(orgA.id);
  expect(tokenB.orgId).toBe(orgB.id);

  return {
    userId,
    tokenOrgA: tokenA.accessToken,
    tokenOrgB: tokenB.accessToken,
  };
}

describe("Step 20 UserState Durable Object (draft orders, rate limit, alarm, tenant isolation)", () => {
  let dbUrl = "";

  beforeAll(async () => {
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: D1Migration[] }
    ).TEST_MIGRATIONS;
    await applyD1Migrations(env.DB, migrations);
    await clearAuthDb(env.DB);

    dbUrl = resolveDatabaseUrl({
      DATABASE_URL: (env as unknown as { TEST_DATABASE_URL?: string })
        .TEST_DATABASE_URL,
    });
    await cleanupPgOrgs(dbUrl);

    await withPgClient(dbUrl, async (client) => {
      await seedOrgFromDemo(client, ORG_DO_ALPHA);
      await seedOrgFromDemo(client, ORG_DO_BETA);
      await seedOrgFromDemo(client, ORG_DO_RATELIMIT);
    });
  });

  afterAll(async () => {
    if (dbUrl) {
      await cleanupPgOrgs(dbUrl);
    }
  });

  it("isolates UserState drafts and rate limits when the exact same userId belongs to two different companies", async () => {
    const shared = await provisionSharedUserAcrossTwoOrgs(
      "same-user-two-orgs@stockroom.example",
      { id: ORG_DO_ALPHA, name: "DO Alpha Corp" },
      { id: ORG_DO_BETA, name: "DO Beta Corp" }
    );

    const nameA = getUserStateObjectName({
      orgId: ORG_DO_ALPHA,
      userId: shared.userId,
    });
    const nameB = getUserStateObjectName({
      orgId: ORG_DO_BETA,
      userId: shared.userId,
    });
    expect(nameA).toBe(`org:${ORG_DO_ALPHA}:user:${shared.userId}`);
    expect(nameB).toBe(`org:${ORG_DO_BETA}:user:${shared.userId}`);
    expect(nameA).not.toBe(nameB);

    // Build a draft in ORG_DO_ALPHA
    const addAlpha = await callDoTool(
      1,
      "add_to_draft",
      {
        customerId: "cust_karachi_foods",
        items: [{ productId: "prod_sku_101", quantity: 3 }],
      },
      shared.tokenOrgA
    );
    expect(addAlpha.isError).not.toBe(true);
    expect(addAlpha.structuredContent?.companyId).toBe(ORG_DO_ALPHA);

    // Same userId in ORG_DO_BETA sees no draft
    const viewBeta = await callDoTool(2, "view_draft", {}, shared.tokenOrgB);
    expect(viewBeta.isError).not.toBe(true);
    expect(viewBeta.structuredContent).toMatchObject({
      companyId: ORG_DO_BETA,
      userId: shared.userId,
      hasDraft: false,
      itemCount: 0,
    });

    // Stay inside one rate window even with real Neon round trips. Distinct
    // quantities make these independent writes, not ambiguous duplicate retries.
    const writes = await Promise.all(Array.from({ length: 19 }, (_, i) =>
      callDoTool(10 + i, "add_to_draft",
        { items: [{ productId: "prod_sku_101", quantity: i + 1 }] }, shared.tokenOrgA)
    ));
    for (const result of writes) expect(result.isError, result.structuredContent?.code as string).not.toBe(true);

    // 21st write call in ORG_DO_ALPHA is rate-limited
    const limitedAlpha = await callDoTool(
      40,
      "add_to_draft",
      { items: [{ productId: "prod_sku_101", quantity: 1 }] },
      shared.tokenOrgA
    );
    expect(limitedAlpha.isError).toBe(true);
    expect(limitedAlpha.content[0]?.text).toContain("Rate limit reached");

    // Same userId in ORG_DO_BETA still has its full independent quota and draft
    const addBeta = await callDoTool(
      41,
      "add_to_draft",
      {
        customerId: "cust_karachi_foods",
        items: [{ productId: "prod_sku_102", quantity: 5 }],
      },
      shared.tokenOrgB
    );
    expect(addBeta.isError).not.toBe(true);
    expect(addBeta.structuredContent).toMatchObject({
      companyId: ORG_DO_BETA,
      userId: shared.userId,
      itemCount: 1,
      totalQuantity: 5,
    });
  });

  it("supports multi-turn add_to_draft -> view_draft -> submit_draft (Neon order + clear only after save), clear_draft, and idempotent retry", async () => {
    const auth = await createMemberTokenInExistingOrg({
      name: "Draft Flow Rep",
      email: "draft-flow-rep@stockroom.example",
      orgId: ORG_DO_ALPHA,
      role: "member",
    });

    // 1. Initial empty view
    const emptyView = await callDoTool(1, "view_draft", {}, auth.accessToken);
    expect(emptyView.isError).not.toBe(true);
    expect(emptyView.structuredContent?.hasDraft).toBe(false);

    // 2. Submitting an empty draft fails cleanly
    const submitEmpty = await callDoTool(2, "submit_draft", {}, auth.accessToken);
    expect(submitEmpty.isError).toBe(true);
    expect(submitEmpty.content[0]?.text).toContain("empty");

    // 3. Turn 1: add item without customerId yet
    const turn1 = await callDoTool(
      3,
      "add_to_draft",
      {
        items: [{ productId: "prod_sku_101", quantity: 2 }],
      },
      auth.accessToken
    );
    expect(turn1.isError).not.toBe(true);
    const draftId = String(
      (turn1.structuredContent?.draft as { draftId?: string })?.draftId
    );
    expect(draftId).toMatch(/^drf_/);

    // 4. Turn 2: add more of prod_sku_101 and add prod_sku_102 + customerId
    const turn2 = await callDoTool(
      4,
      "add_to_draft",
      {
        customerId: "cust_karachi_foods",
        status: "confirmed",
        orderDate: "2026-12-07",
        items: [
          { productId: "prod_sku_101", quantity: 3 },
          { productId: "prod_sku_102", quantity: 4 },
        ],
      },
      auth.accessToken
    );
    expect(turn2.isError).not.toBe(true);
    expect(turn2.structuredContent).toMatchObject({
      itemCount: 2,
      totalQuantity: 9,
    });

    // 5. Turn 3: set exact quantity on prod_sku_102 using mode="set"
    const turn3 = await callDoTool(
      5,
      "add_to_draft",
      {
        mode: "set",
        items: [{ productId: "prod_sku_102", quantity: 6 }],
      },
      auth.accessToken
    );
    expect(turn3.isError).not.toBe(true);
    expect(turn3.structuredContent).toMatchObject({
      itemCount: 2,
      totalQuantity: 11,
    });

    // 6. Submitting with an invalid customerId fails AND preserves the draft in UserState
    const badSubmit = await callDoTool(
      6,
      "submit_draft",
      { customerId: "cust_does_not_exist" },
      auth.accessToken
    );
    expect(badSubmit.isError).toBe(true);
    expect(badSubmit.content[0]?.text).toContain("was not found");

    const preservedView = await callDoTool(7, "view_draft", {}, auth.accessToken);
    expect(preservedView.structuredContent).toMatchObject({
      hasDraft: true,
      itemCount: 2,
      totalQuantity: 11,
    });

    // 7. Submit the valid draft (v3) -> writes order to Neon and clears draft
    const submitted = await callDoTool(8, "submit_draft", {}, auth.accessToken);
    expect(submitted.isError).not.toBe(true);
    const createdOrderId = String(submitted.structuredContent?.orderId);
    expect(createdOrderId).toBe(buildOrderIdForDraft(draftId, 3));
    expect(submitted.structuredContent).toMatchObject({
      companyId: ORG_DO_ALPHA,
      draftId,
      customerId: "cust_karachi_foods",
      status: "confirmed",
      orderDate: "2026-12-07",
      lineCount: 2,
      totalQuantity: 11,
      deduplicated: false,
      draftCleared: true,
    });

    // Draft is now cleared
    const postSubmitView = await callDoTool(9, "view_draft", {}, auth.accessToken);
    expect(postSubmitView.structuredContent?.hasDraft).toBe(false);

    // 8. Test clear_draft + alarm cancellation
    const addedForClear = await callDoTool(
      10,
      "add_to_draft",
      {
        customerId: "cust_karachi_foods",
        items: [{ productId: "prod_sku_101", quantity: 1 }],
      },
      auth.accessToken
    );
    expect(addedForClear.isError).not.toBe(true);

    const cleared = await callDoTool(11, "clear_draft", {}, auth.accessToken);
    expect(cleared.isError).not.toBe(true);
    expect(cleared.structuredContent?.cleared).toBe(true);

    const stub = getUserStateStub(
      (env as unknown as { USER_STATE: DurableObjectNamespace<UserState> }).USER_STATE,
      { orgId: ORG_DO_ALPHA, userId: auth.userId }
    );
    const alarmAfterClear = await runInDurableObject(stub, (_inst, state) =>
      state.storage.getAlarm()
    );
    expect(alarmAfterClear).toBeNull();

    // 9. Idempotency test: simulate a post-Neon-save network error before DO cleared draft
    const retryDraftAdd = await callDoTool(
      12,
      "add_to_draft",
      {
        customerId: "cust_karachi_foods",
        orderDate: "2026-12-07",
        items: [{ productId: "prod_sku_101", quantity: 2 }],
      },
      auth.accessToken
    );
    expect(retryDraftAdd.isError).not.toBe(true);
    const retryDraftId = String(
      (retryDraftAdd.structuredContent?.draft as { draftId?: string })?.draftId
    );
    const expectedIdempotentOrderId = buildOrderIdForDraft(retryDraftId, 1);

    // Pre-commit the Neon order directly with expectedIdempotentOrderId (simulating a
    // previous submit_draft that succeeded in Neon right before failing to clear DO)
    const liveTenant: TenantContext = {
      orgId: ORG_DO_ALPHA,
      userId: auth.userId,
      role: "member",
      tier: "shared",
      dbBindingName: "HYPERDRIVE",
      requestId: "req_idempotency_sim",
      userName: "Draft Flow Rep",
      companyName: "DO Alpha Corp",
    };
    await withPgClient(dbUrl, async (client) => {
      await forTenantOnClient(client, ORG_DO_ALPHA, async () => {
        const preCommit = await createOrderForTenant(client, liveTenant, {
          customerId: "cust_karachi_foods",
          orderDate: "2026-12-07",
          status: "pending",
          items: [{ productId: "prod_sku_101", quantity: 2 }],
          idempotencyOrderId: expectedIdempotentOrderId,
        });
        expect(preCommit.ok).toBe(true);
      });
    });

    // Now the user retries submit_draft -> sees order already exists, returns it without duplicating
    const retriedSubmit = await callDoTool(13, "submit_draft", {}, auth.accessToken);
    expect(retriedSubmit.isError).not.toBe(true);
    expect(retriedSubmit.structuredContent).toMatchObject({
      orderId: expectedIdempotentOrderId,
      draftId: retryDraftId,
      deduplicated: true,
      draftCleared: true,
      totalQuantity: 2,
    });

    await withPgClient(dbUrl, async (client) => {
      await forTenantOnClient(client, ORG_DO_ALPHA, async () => {
        const countRes = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM public.orders WHERE org_id = $1 AND order_id = $2`,
          [ORG_DO_ALPHA, expectedIdempotentOrderId]
        );
        expect(countRes.rows[0]?.cnt).toBe(1);
      });
    });
  });

  it("enforces an exact 20/min write rate limit under truly simultaneous Promise.all calls without affecting view_draft", async () => {
    const auth = await createDeterministicOrgToken(env.DB, {
      name: "Rate Limit Rep",
      email: "rate-limit-rep@stockroom.example",
      orgId: ORG_DO_RATELIMIT,
      companyName: "DO RateLimit Corp",
      role: "admin",
    });

    // Fire 25 simultaneous write calls at the exact same time
    const simultaneousCalls = Array.from({ length: 25 }, (_, idx) =>
      callDoTool(
        100 + idx,
        "add_to_draft",
        {
          customerId: "cust_karachi_foods",
          items: [{ productId: "prod_sku_101", quantity: idx + 1 }],
        },
        auth.accessToken
      )
    );
    const results = await Promise.all(simultaneousCalls);

    const succeeded = results.filter((r) => r.isError !== true);
    const rejected = results.filter((r) => r.isError === true);

    expect(succeeded, JSON.stringify(rejected.map(r=>r.structuredContent?.code))).toHaveLength(WRITE_RATE_LIMIT_PER_MINUTE);
    expect(rejected).toHaveLength(5);

    for (const errRes of rejected) {
      const msg = errRes.content[0]?.text ?? "";
      expect(msg).toContain("Rate limit reached");
      expect(msg).toContain("try again in");
      expect(msg).toContain("Retrying sooner will not work");
    }

    // Read-only view_draft does not consume write quota and still succeeds while limited
    const viewWhileLimited = await callDoTool(
      200,
      "view_draft",
      {},
      auth.accessToken
    );
    expect(viewWhileLimited.isError).not.toBe(true);
    expect(viewWhileLimited.structuredContent).toMatchObject({
      hasDraft: true,
      totalQuantity: results.reduce((sum,r,i)=>sum+(r.isError ? 0 : i+1),0),
    });

    // Existing write tools share the exact same per-user 20/min budget and are also blocked
    const blockedCreateOrder = await callDoTool(
      201,
      "create_order",
      {
        customerId: "cust_karachi_foods",
        items: [{ productId: "prod_sku_101", quantity: 1 }],
      },
      auth.accessToken
    );
    expect(blockedCreateOrder.isError).toBe(true);
    expect(blockedCreateOrder.content[0]?.text).toContain("Rate limit reached");

    const blockedSettings = await callDoTool(
      202,
      "update_company_settings",
      { currency: "PKR" },
      auth.accessToken
    );
    expect(blockedSettings.isError).toBe(true);
    expect(blockedSettings.content[0]?.text).toContain("Rate limit reached");

    // Verify sliding-window reset once 60s elapse
    const stub = getUserStateStub(
      (env as unknown as { USER_STATE: DurableObjectNamespace<UserState> }).USER_STATE,
      { orgId: ORG_DO_RATELIMIT, userId: auth.userId }
    );
    const afterWindow = await runInDurableObject(stub, (instance) =>
      instance.consumeWriteRateLimit(Date.now() + 61_000)
    );
    expect(afterWindow.allowed).toBe(true);
  });

  it("schedules a 24-hour cleanup alarm on draft updates and clears stale draft state when the alarm fires", async () => {
    const auth = await createMemberTokenInExistingOrg({
      name: "Alarm Expiry Rep",
      email: "alarm-expiry-rep@stockroom.example",
      orgId: ORG_DO_BETA,
      role: "member",
    });

    const beforeMs = Date.now();
    const added = await callDoTool(
      300,
      "add_to_draft",
      {
        customerId: "cust_karachi_foods",
        items: [{ productId: "prod_sku_101", quantity: 4 }],
      },
      auth.accessToken
    );
    expect(added.isError).not.toBe(true);

    const stub = getUserStateStub(
      (env as unknown as { USER_STATE: DurableObjectNamespace<UserState> }).USER_STATE,
      { orgId: ORG_DO_BETA, userId: auth.userId }
    );

    const scheduledAlarm = await runInDurableObject(stub, (_inst, state) =>
      state.storage.getAlarm()
    );
    expect(scheduledAlarm).not.toBeNull();
    expect(scheduledAlarm!).toBeGreaterThanOrEqual(beforeMs + DRAFT_TTL_MS - 5_000);
    expect(scheduledAlarm!).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS + 5_000);

    // Alarm firing while expires_at is still ~24h in the future re-arms and preserves the draft
    const earlyRan = await runDurableObjectAlarm(stub);
    expect(earlyRan).toBe(true);

    const stillPresentAfterEarlyAlarm = await callDoTool(
      301,
      "view_draft",
      {},
      auth.accessToken
    );
    expect(stillPresentAfterEarlyAlarm.isError).not.toBe(true);
    expect(stillPresentAfterEarlyAlarm.structuredContent).toMatchObject({
      hasDraft: true,
      totalQuantity: 4,
    });

    // Advance expires_at into the past and trigger the alarm -> clears the stale draft
    await runInDurableObject(stub, (_inst, state) => {
      state.storage.sql.exec(
        `UPDATE draft_order SET expires_at = ? WHERE id = 1`,
        new Date(Date.now() - 1_000).toISOString()
      );
    });
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const viewAfterAlarm = await callDoTool(
      302,
      "view_draft",
      {},
      auth.accessToken
    );
    expect(viewAfterAlarm.isError).not.toBe(true);
    expect(viewAfterAlarm.structuredContent).toMatchObject({
      hasDraft: false,
      itemCount: 0,
      totalQuantity: 0,
    });

    // Running alarm() on an already-empty draft is safe and leaves no error
    await runInDurableObject(stub, async (instance) => {
      await expect(instance.alarm()).resolves.toBeUndefined();
    });
  });

  it("uses versioned order IDs (v1 vs v2), reports partial-clear notice, enforces ID regex, and removes lines with mode='set' quantity=0", async () => {
    const auth = await createMemberTokenInExistingOrg({
      name: "Versioned Draft Rep",
      email: "versioned-draft-rep@stockroom.example",
      orgId: ORG_DO_ALPHA,
      role: "member",
    });

    // L7: invalid customerId / productId rejected by strict regex
    const badCust = await callDoTool(
      410,
      "add_to_draft",
      {
        customerId: "cust:bad/id",
        items: [{ productId: "prod_sku_101", quantity: 1 }],
      },
      auth.accessToken
    );
    expect(badCust.isError).toBe(true);

    const badProd = await callDoTool(
      411,
      "add_to_draft",
      {
        customerId: "cust_karachi_foods",
        items: [{ productId: "prod with space", quantity: 1 }],
      },
      auth.accessToken
    );
    expect(badProd.isError).toBe(true);

    // L8: quantity=0 rejected on mode='add', accepted on mode='set' to remove one line
    const zeroAdd = await callDoTool(
      412,
      "add_to_draft",
      {
        customerId: "cust_karachi_foods",
        items: [{ productId: "prod_sku_101", quantity: 0 }],
      },
      auth.accessToken
    );
    expect(zeroAdd.isError).toBe(true);

    const addedTwo = await callDoTool(
      413,
      "add_to_draft",
      {
        customerId: "cust_karachi_foods",
        orderDate: "2026-12-07",
        items: [
          { productId: "prod_sku_101", quantity: 2 },
          { productId: "prod_sku_102", quantity: 3 },
        ],
      },
      auth.accessToken
    );
    expect(addedTwo.isError).not.toBe(true);

    const removedLine = await callDoTool(
      414,
      "add_to_draft",
      {
        mode: "set",
        items: [{ productId: "prod_sku_102", quantity: 0 }],
      },
      auth.accessToken
    );
    expect(removedLine.isError).not.toBe(true);
    expect(removedLine.structuredContent).toMatchObject({
      itemCount: 1,
      totalQuantity: 2,
    });
    const draftV2 = removedLine.structuredContent?.draft as {
      draftId: string;
      version: number;
    };
    expect(draftV2.version).toBe(2);

    // M1: Race submit_draft (at v2) with a concurrent add_to_draft (bumping to v3)
    // so v2 commits to Neon, clearDraftIfMatches returns cleared: false with a
    // partial-clear notice, and submitting v3 creates a distinct orderId.
    const submitV2Promise = callDoTool(415, "submit_draft", {}, auth.accessToken);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const addV3Res = await callDoTool(
      416,
      "add_to_draft",
      {
        items: [{ productId: "prod_sku_102", quantity: 4 }],
      },
      auth.accessToken
    );
    expect(addV3Res.isError).not.toBe(true);
    const draftV3 = addV3Res.structuredContent?.draft as {
      draftId: string;
      version: number;
    };
    expect(draftV3.draftId).toBe(draftV2.draftId);
    expect(draftV3.version).toBe(3);

    const submitV2Res = await submitV2Promise;
    expect(submitV2Res.isError).not.toBe(true);
    const v2OrderId = String(submitV2Res.structuredContent?.orderId);
    expect(v2OrderId).toBe(buildOrderIdForDraft(draftV2.draftId, 2));
    expect(submitV2Res.structuredContent?.draftCleared).toBe(false);
    expect(submitV2Res.content[0]?.text).toContain(
      "draft still holds newer unsubmitted changes"
    );

    // Now submit v3 -> creates a different orderId with both lines
    const submitV3Res = await callDoTool(417, "submit_draft", {}, auth.accessToken);
    expect(submitV3Res.isError).not.toBe(true);
    const v3OrderId = String(submitV3Res.structuredContent?.orderId);
    expect(v3OrderId).toBe(buildOrderIdForDraft(draftV3.draftId, 3));
    expect(v3OrderId).not.toBe(v2OrderId);
    expect(submitV3Res.structuredContent).toMatchObject({
      draftCleared: true,
      lineCount: 2,
      totalQuantity: 6,
    });
  });

  it("preserves a newer draft when add_to_draft updates the same draftId concurrently and validates DO storage bounds", async () => {
    const auth = await createMemberTokenInExistingOrg({
      name: "Concurrency Guard Rep",
      email: "concurrency-guard-rep@stockroom.example",
      orgId: ORG_DO_BETA,
      role: "member",
    });

    const initial = await callDoTool(
      400,
      "add_to_draft",
      {
        customerId: "cust_karachi_foods",
        items: [{ productId: "prod_sku_101", quantity: 2 }],
      },
      auth.accessToken
    );
    expect(initial.isError).not.toBe(true);
    const draftV1 = initial.structuredContent?.draft as {
      draftId: string;
      version: number;
    };
    expect(draftV1.version).toBe(1);

    // Concurrent edit increments version to 2 while keeping the same draftId
    const updated = await callDoTool(
      401,
      "add_to_draft",
      {
        items: [{ productId: "prod_sku_102", quantity: 5 }],
      },
      auth.accessToken
    );
    expect(updated.isError).not.toBe(true);
    const draftV2 = updated.structuredContent?.draft as {
      draftId: string;
      version: number;
    };
    expect(draftV2.draftId).toBe(draftV1.draftId);
    expect(draftV2.version).toBe(2);

    const stub = getUserStateStub(
      (env as unknown as { USER_STATE: DurableObjectNamespace<UserState> })
        .USER_STATE,
      { orgId: ORG_DO_BETA, userId: auth.userId }
    );

    // Stale clearDraftIfMatches with version=1 must NOT wipe version=2 or its alarm
    const staleClear = await runInDurableObject(stub, (instance) =>
      instance.clearDraftIfMatches(draftV1.draftId, draftV1.version)
    );
    expect(staleClear.cleared).toBe(false);

    const alarmStillSet = await runInDurableObject(stub, (_inst, state) =>
      state.storage.getAlarm()
    );
    expect(alarmStillSet).not.toBeNull();

    // Direct DO bounds validation rejects bad dates, >25 items, >10k quantity, and oversized IDs
    await runInDurableObject(stub, async (instance) => {
      const badDate = await instance.upsertDraft({
        orderDate: "2026-02-30",
        mode: "add",
      });
      expect(badDate.ok).toBe(false);

      const badQty = await instance.upsertDraft({
        items: [{ productId: "prod_sku_101", quantity: 10_001 }],
        mode: "set",
      });
      expect(badQty.ok).toBe(false);

      const tooManyItems = Array.from({ length: 26 }, (_, idx) => ({
        productId: `prod_extra_${idx}`,
        quantity: 1,
      }));
      const overCap = await instance.upsertDraft({
        items: tooManyItems,
        mode: "set",
      });
      expect(overCap.ok).toBe(false);

      // Rate-limit table stays strictly bounded (<= 20 rows) even after expired window pruning
      const futureMs = Date.now() + 120_000;
      await instance.consumeWriteRateLimit(futureMs);
      const status = await instance.getRateLimitStatus(futureMs);
      expect(status.used).toBe(1);
    });
  });
});
