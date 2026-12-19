/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  applyD1Migrations,
  runInDurableObject,
  env,
} from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  getTenantEventsObjectName,
  getTenantEventsStub,
  type TenantEvents,
} from "../src/do/company-events";
import { fanOutEvent } from "../src/events/delivery";
import { signWebhookPayload } from "../src/events/webhook";

function getNamespace(): DurableObjectNamespace<TenantEvents> {
  return (env as unknown as { TENANT_EVENTS: DurableObjectNamespace<TenantEvents> })
    .TENANT_EVENTS;
}

const SECRET = "whsec_dGVzdC1zZWNyZXQ=";

describe("Step 20 TenantEvents Durable Object unit tests (no Neon)", () => {
  it("names objects per company only", () => {
    expect(getTenantEventsObjectName({ orgId: "org_a" })).toBe("org:org_a");
    expect(getTenantEventsObjectName({ orgId: "org_b" })).toBe("org:org_b");
  });

  it("upserts, lists by event name, and keeps foreign subscriptions invisible", async () => {
    const stub = getTenantEventsStub(getNamespace(), { orgId: "org_events_do_1" });
    const sub = {
      subscriptionId: "sub_do_1",
      userId: "user_do_1",
      name: "stock.shortage_risk" as const,
      url: "https://hooks.example.com/orders",
      secret: SECRET,
      refreshBefore: "2027-01-01T00:00:00.000Z",
    };
    const stored = await stub.upsertSubscription(sub);
    expect(stored.ok).toBe(true);

    const listed = await stub.listSubscriptionsForName("stock.shortage_risk");
    expect(listed.map((s) => s.subscriptionId)).toContain("sub_do_1");
    expect(await stub.listSubscriptionsForName("po.approval_required")).toEqual([]);

    // Foreign reads/removals behave exactly like missing ids.
    expect(await stub.getOwnSubscription("sub_do_1", "user_other")).toBeNull();
    expect(await stub.removeOwnSubscription("sub_do_1", "user_other")).toBe(false);
    expect(await stub.getOwnSubscription("sub_missing", "user_do_1")).toBeNull();
    expect(await stub.removeOwnSubscription("sub_missing", "user_do_1")).toBe(false);

    expect(await stub.removeOwnSubscription("sub_do_1", "user_do_1")).toBe(true);
    expect(await stub.listSubscriptionsForName("stock.shortage_risk")).toEqual([]);
  });

  it("records delivery dedup and failure/success status transitions", async () => {
    const stub = getTenantEventsStub(getNamespace(), { orgId: "org_events_do_2" });
    await stub.upsertSubscription({
      subscriptionId: "sub_do_2",
      userId: "user_do_2",
      name: "po.approval_required",
      url: "https://hooks.example.com/threshold",
      secret: SECRET,
      refreshBefore: null,
    });

    expect(await stub.hasDelivery("evt_1", "sub_do_2")).toBe(false);
    await stub.recordDelivery("evt_1", "sub_do_2");
    await stub.recordDelivery("evt_1", "sub_do_2");
    expect(await stub.hasDelivery("evt_1", "sub_do_2")).toBe(true);
    expect(await stub.hasDelivery("evt_2", "sub_do_2")).toBe(false);

    await stub.recordDeliveryFailure("sub_do_2", "http_5xx");
    let own = await stub.getOwnSubscription("sub_do_2", "user_do_2");
    expect(own?.deliveryStatus).toBe("failed");
    expect(own?.lastError).toBe("http_5xx");
    expect(own?.failedSince).not.toBeNull();

    await stub.recordDeliverySuccess("sub_do_2");
    own = await stub.getOwnSubscription("sub_do_2", "user_do_2");
    expect(own?.deliveryStatus).toBe("active");
    expect(own?.lastError).toBeNull();
    expect(own?.lastDeliveryAt).not.toBeNull();
  });

  it("prunes expired subscriptions, caches verification, and keeps lastError on refresh", async () => {
    const stub = getTenantEventsStub(getNamespace(), { orgId: "org_events_do_4" });
    const url = "https://hooks.example.com/refresh";
    await stub.upsertSubscription({
      subscriptionId: "sub_expired",
      userId: "user_do_4",
      name: "stock.shortage_risk",
      url: "https://hooks.example.com/expired",
      secret: SECRET,
      refreshBefore: new Date(Date.now() - 1_000).toISOString(),
    });
    await stub.upsertSubscription({
      subscriptionId: "sub_active",
      userId: "user_do_4",
      name: "stock.shortage_risk",
      url,
      secret: SECRET,
      refreshBefore: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(
      (await stub.listSubscriptionsForName("stock.shortage_risk")).map(
        (s) => s.subscriptionId
      )
    ).toEqual(["sub_active"]);
    expect(await stub.getOwnSubscription("sub_expired", "user_do_4")).toBeNull();

    expect(await stub.isWebhookVerified("user_do_4", url)).toBe(false);
    await stub.recordWebhookVerified("user_do_4", url);
    expect(await stub.isWebhookVerified("user_do_4", url)).toBe(true);

    await stub.recordDeliveryFailure("sub_active", "http_5xx");
    await stub.upsertSubscription({
      subscriptionId: "sub_active",
      userId: "user_do_4",
      name: "stock.shortage_risk",
      url,
      secret: SECRET,
      refreshBefore: new Date(Date.now() + 120_000).toISOString(),
    });
    const own = await stub.getOwnSubscription("sub_active", "user_do_4");
    expect(own?.lastError).toBe("http_5xx");
    expect(own?.deliveryStatus).toBe("failed");
  });

  it("enforces the 100-subscriptions-per-company cap", async () => {
    const stub = getTenantEventsStub(getNamespace(), { orgId: "org_events_do_5" });
    for (let i = 0; i < 100; i += 1) {
      const stored = await stub.upsertSubscription({
        subscriptionId: `sub_cap_${i}`,
        userId: "user_cap",
        name: "stock.shortage_risk",
        url: `https://hooks.example.com/cap/${i}`,
        secret: SECRET,
        refreshBefore: null,
      });
      expect(stored.ok).toBe(true);
    }
    expect(await stub.canAddSubscription("sub_new")).toEqual({
      ok: false,
      count: 100,
      limit: 100,
    });
    expect(await stub.canAddSubscription("sub_cap_0")).toEqual({ ok: true });
  });

  it("prunes every subscription of a removed member and no one else's", async () => {
    const stub = getTenantEventsStub(getNamespace(), { orgId: "org_events_do_3" });
    await stub.upsertSubscription({
      subscriptionId: "sub_do_3a",
      userId: "user_gone",
      name: "stock.shortage_risk",
      url: "https://hooks.example.com/a",
      secret: SECRET,
      refreshBefore: null,
    });
    await stub.upsertSubscription({
      subscriptionId: "sub_do_3b",
      userId: "user_gone",
      name: "po.approval_required",
      url: "https://hooks.example.com/b",
      secret: SECRET,
      refreshBefore: null,
    });
    await stub.upsertSubscription({
      subscriptionId: "sub_do_3c",
      userId: "user_stays",
      name: "stock.shortage_risk",
      url: "https://hooks.example.com/c",
      secret: SECRET,
      refreshBefore: null,
    });

    expect(await stub.pruneSubscriptionsForUser("user_gone")).toBe(2);
    expect(await stub.listSubscriptionsForName("stock.shortage_risk")).toHaveLength(1);
    expect(await stub.listSubscriptionsForName("po.approval_required")).toEqual([]);
  });
});

describe("Step 21 per-subscriber webhook authorization, redaction, and HMAC signing", () => {
  const VALID_SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
  const PUBLIC_DNS = async () => ["93.184.216.34"];

  beforeAll(async () => {
    const testEnv = env as unknown as {
      DB: D1Database;
      TEST_MIGRATIONS?: D1Migration[];
    };
    if (testEnv.TEST_MIGRATIONS) {
      await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    }
  });

  async function seedRoleMember(
    db: D1Database,
    orgId: string,
    userId: string,
    authRole: "owner" | "admin" | "member",
    businessRole:
      | "owner"
      | "administrator"
      | "purchasing_officer"
      | "warehouse_supervisor"
      | "warehouse_staff"
      | null
  ) {
    const now = new Date().toISOString();
    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
           VALUES (?, ?, ?, 1, ?, ?)`
        )
        .bind(userId, userId, `${userId}@example.test`, now, now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt")
           VALUES (?, ?, ?, ?)`
        )
        .bind(orgId, orgId, orgId, now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
           VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`
        )
        .bind(orgId, now, now),
      db
        .prepare(
          `INSERT OR REPLACE INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(`mem_${orgId}_${userId}`, orgId, userId, authRole, now),
    ]);
    if (businessRole !== null) {
      await db
        .prepare(
          `INSERT OR REPLACE INTO "company_member_roles"
             ("org_id", "user_id", "business_role", "updated_by", "created_at", "updated_at")
           VALUES (?, ?, ?, 'usr_seed', ?, ?)`
        )
        .bind(orgId, userId, businessRole, now, now)
        .run();
    } else {
      await db
        .prepare(`DELETE FROM "company_member_roles" WHERE "org_id" = ? AND "user_id" = ?`)
        .bind(orgId, userId)
        .run();
    }
  }

  it("delivers authorized financial webhooks only to owner/purchasing_officer, blocks unauthorized roles, prunes removed, and signs exact bodies", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    const orgId = "org_wh_1";
    const otherOrgId = "org_wh_other";

    await seedRoleMember(db, orgId, "u_owner", "owner", "owner");
    await seedRoleMember(db, orgId, "u_po", "member", "purchasing_officer");
    await seedRoleMember(db, orgId, "u_admin", "admin", "administrator");
    await seedRoleMember(db, orgId, "u_sup", "member", "warehouse_supervisor");
    await seedRoleMember(db, orgId, "u_staff", "member", "warehouse_staff");
    await seedRoleMember(db, orgId, "u_broken", "member", null);
    await seedRoleMember(db, otherOrgId, "u_foreign", "owner", "owner");

    const stub = getTenantEventsStub(getNamespace(), { orgId });
    const otherStub = getTenantEventsStub(getNamespace(), { orgId: otherOrgId });

    const subs = [
      { id: "sub_owner", userId: "u_owner", url: "https://hooks.example.com/owner" },
      { id: "sub_po", userId: "u_po", url: "https://hooks.example.com/po" },
      { id: "sub_admin", userId: "u_admin", url: "https://hooks.example.com/admin" },
      { id: "sub_sup", userId: "u_sup", url: "https://hooks.example.com/sup" },
      { id: "sub_staff", userId: "u_staff", url: "https://hooks.example.com/staff" },
      { id: "sub_broken", userId: "u_broken", url: "https://hooks.example.com/broken" },
      { id: "sub_removed", userId: "u_removed", url: "https://hooks.example.com/removed" },
    ];
    for (const s of subs) {
      await stub.upsertSubscription({
        subscriptionId: s.id,
        userId: s.userId,
        name: "po.approval_required",
        url: s.url,
        secret: VALID_SECRET,
        refreshBefore: null,
      });
    }
    await otherStub.upsertSubscription({
      subscriptionId: "sub_foreign",
      userId: "u_foreign",
      name: "po.approval_required",
      url: "https://hooks.example.com/foreign",
      secret: VALID_SECRET,
      refreshBefore: null,
    });

    const captured: Array<{ url: string; body: string; sig: string; msgId: string; ts: string }> = [];
    const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      captured.push({
        url: String(input),
        body: String(init?.body ?? ""),
        sig: headers.get("webhook-signature") ?? "",
        msgId: headers.get("webhook-id") ?? "",
        ts: headers.get("webhook-timestamp") ?? "",
      });
      return new Response("ok", { status: 200 });
    };

    const outcome = await fanOutEvent(
      { db, tenantEventsNamespace: getNamespace(), resolveDns: PUBLIC_DNS, fetchFn },
      {
        orgId,
        requestId: "req_wh_1",
        row: {
          seq: 1,
          eventId: "evt_po_1",
          eventType: "po.approval_required",
          payload: {
            purchaseOrderId: "po_120",
            supplierId: "sup_1",
            supplierName: "Lahore Mills",
            totalPaisa: 12_000_000,
            reason: "Exceeds PKR 100,000 limit",
            requestedBy: "u_po",
            requestedAt: "2026-12-14T10:00:00Z",
          },
          createdAt: "2026-12-14T10:00:00Z",
          publishedAt: null,
        },
      }
    );

    // Only owner + purchasing_officer receive po.approval_required; foreign org untouched.
    expect(outcome.delivered).toBe(2);
    expect(outcome.prunedSubscriptions).toBe(1);
    expect(outcome.failed).toBe(4); // admin, sup, staff (role_unauthorized) + broken (membership_unavailable)
    expect(captured.map((c) => c.url).sort()).toEqual([
      "https://hooks.example.com/owner",
      "https://hooks.example.com/po",
    ]);

    for (const req of captured) {
      const parsed = JSON.parse(req.body);
      expect(parsed.data.totalPaisa).toBe(12_000_000);
      const expectedSig = await signWebhookPayload(VALID_SECRET, req.msgId, Number(req.ts), req.body);
      expect(req.sig).toBe(expectedSig);
    }
  });

  it("blocks demoted subscriber on retry and never reuses another subscriber's serialized payload", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    const orgId = "org_wh_demote";

    await seedRoleMember(db, orgId, "u_owner_r", "owner", "owner");
    await seedRoleMember(db, orgId, "u_demote_r", "member", "purchasing_officer");

    const stub = getTenantEventsStub(getNamespace(), { orgId });
    await stub.upsertSubscription({
      subscriptionId: "sub_owner_r",
      userId: "u_owner_r",
      name: "po.approval_required",
      url: "https://hooks.example.com/owner-retry",
      secret: VALID_SECRET,
      refreshBefore: null,
    });
    await stub.upsertSubscription({
      subscriptionId: "sub_demote_r",
      userId: "u_demote_r",
      name: "po.approval_required",
      url: "https://hooks.example.com/demote-retry",
      secret: VALID_SECRET,
      refreshBefore: null,
    });

    // Demote u_demote_r to warehouse_staff BEFORE delivery/retry
    await seedRoleMember(db, orgId, "u_demote_r", "member", "warehouse_staff");

    let ownerAttempts = 0;
    const capturedUrls: string[] = [];
    const fetchFn = async (input: RequestInfo | URL) => {
      const url = String(input);
      capturedUrls.push(url);
      if (url.includes("owner-retry") && ownerAttempts === 0) {
        ownerAttempts += 1;
        return new Response("err", { status: 503 });
      }
      return new Response("ok", { status: 200 });
    };

    const outcome = await fanOutEvent(
      { db, tenantEventsNamespace: getNamespace(), resolveDns: PUBLIC_DNS, fetchFn },
      {
        orgId,
        requestId: "req_wh_retry",
        row: {
          seq: 2,
          eventId: "evt_po_retry",
          eventType: "po.approval_required",
          payload: {
            purchaseOrderId: "po_999",
            supplierId: "sup_1",
            supplierName: "Lahore Mills",
            totalPaisa: 15_000_000,
            reason: "Above limit",
            requestedBy: "u_owner_r",
            requestedAt: "2026-12-14T10:00:00Z",
          },
          createdAt: "2026-12-14T10:00:00Z",
          publishedAt: null,
        },
      }
    );

    expect(outcome.delivered).toBe(1);
    expect(outcome.failed).toBe(1);
    expect(capturedUrls.every((u) => u.includes("owner-retry"))).toBe(true);
    expect(capturedUrls).not.toContain("https://hooks.example.com/demote-retry");
  });

  it("revalidates authorization between retry attempts when demoted, removed, or invalid-config after HTTP 503", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    const orgId = "org_wh_midretry";

    await seedRoleMember(db, orgId, "u_stay_auth", "owner", "owner");
    await seedRoleMember(db, orgId, "u_demote_mid", "member", "purchasing_officer");
    await seedRoleMember(db, orgId, "u_remove_mid", "member", "purchasing_officer");
    await seedRoleMember(db, orgId, "u_break_mid", "member", "purchasing_officer");

    const stub = getTenantEventsStub(getNamespace(), { orgId });
    for (const [id, uid, path] of [
      ["sub_stay_auth", "u_stay_auth", "/stay"],
      ["sub_demote_mid", "u_demote_mid", "/demote-mid"],
      ["sub_remove_mid", "u_remove_mid", "/remove-mid"],
      ["sub_break_mid", "u_break_mid", "/break-mid"],
    ] as const) {
      await stub.upsertSubscription({
        subscriptionId: id,
        userId: uid,
        name: "po.approval_required",
        url: `https://hooks.example.com${path}`,
        secret: VALID_SECRET,
        refreshBefore: null,
      });
    }

    const attemptsByPath = new Map<string, number>();
    const deliveredBodies: Array<{ path: string; body: string; sig: string; msgId: string; ts: string }> = [];

    const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const count = (attemptsByPath.get(url.pathname) ?? 0) + 1;
      attemptsByPath.set(url.pathname, count);

      if (count === 1) {
        // Mutate authorization BETWEEN attempt 1 (503) and attempt 2!
        if (url.pathname === "/demote-mid") {
          await seedRoleMember(db, orgId, "u_demote_mid", "member", "warehouse_staff");
        } else if (url.pathname === "/remove-mid") {
          await db
            .prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`)
            .bind(orgId, "u_remove_mid")
            .run();
        } else if (url.pathname === "/break-mid") {
          await seedRoleMember(db, orgId, "u_break_mid", "member", null);
        }
        return new Response("busy", { status: 503 });
      }

      const headers = new Headers(init?.headers);
      deliveredBodies.push({
        path: url.pathname,
        body: String(init?.body ?? ""),
        sig: headers.get("webhook-signature") ?? "",
        msgId: headers.get("webhook-id") ?? "",
        ts: headers.get("webhook-timestamp") ?? "",
      });
      return new Response("ok", { status: 200 });
    };

    const outcome = await fanOutEvent(
      { db, tenantEventsNamespace: getNamespace(), resolveDns: PUBLIC_DNS, fetchFn },
      {
        orgId,
        requestId: "req_midretry",
        row: {
          seq: 3,
          eventId: "evt_po_midretry",
          eventType: "po.approval_required",
          payload: {
            purchaseOrderId: "po_777",
            supplierId: "sup_1",
            supplierName: "Lahore Mills",
            totalPaisa: 25_000_000,
            reason: "Above limit",
            requestedBy: "u_stay_auth",
            requestedAt: "2026-12-14T10:00:00Z",
          },
          createdAt: "2026-12-14T10:00:00Z",
          publishedAt: null,
        },
      }
    );

    expect(outcome.delivered).toBe(1);
    expect(outcome.prunedSubscriptions).toBe(1);
    expect(outcome.failed).toBe(2); // demote-mid + break-mid stopped before attempt 2

    expect(attemptsByPath.get("/stay")).toBe(2);
    expect(attemptsByPath.get("/demote-mid")).toBe(1);
    expect(attemptsByPath.get("/remove-mid")).toBe(1);
    expect(attemptsByPath.get("/break-mid")).toBe(1);

    expect(deliveredBodies).toHaveLength(1);
    expect(deliveredBodies[0]!.path).toBe("/stay");
    const sig = await signWebhookPayload(
      VALID_SECRET,
      deliveredBodies[0]!.msgId,
      Number(deliveredBodies[0]!.ts),
      deliveredBodies[0]!.body
    );
    expect(deliveredBodies[0]!.sig).toBe(sig);
  });
});

it("retains the newest thousand deliveries and serializes claims by company", async () => {
  const stub = getTenantEventsStub(getNamespace(), {orgId:"org_ledger"});
  for (let i=1; i<=1500; i++) {
    await stub.recordDelivery("event_"+i,"sub");
    if ([999,1000,1001,1500].includes(i)) {
      expect(await stub.hasDelivery("event_"+i,"sub")).toBe(true);
      expect(await stub.hasDelivery("event_1","sub")).toBe(i<=1000);
      expect(await stub.hasDelivery("event_"+Math.max(1,i-999),"sub")).toBe(true);
    }
  }
  const claims = await Promise.all([stub.claimDelivery("new","sub"),stub.claimDelivery("new","sub")]);
  expect(claims.map(c=>c.state).sort()).toEqual(["busy","claimed"]);
  const other = getTenantEventsStub(getNamespace(),{orgId:"org_other"});
  expect((await other.claimDelivery("new","sub")).state).toBe("claimed");
  expect((await stub.claimDelivery("event_1500","sub")).state).toBe("delivered");
  await runInDurableObject(stub,async (_,state)=>{
    state.storage.sql.exec("UPDATE delivery_claims SET expires=0");
  });
  const recovered = await stub.claimDelivery("new","sub");
  expect(recovered.state).toBe("claimed");
  if (recovered.state === "claimed") await stub.releaseDelivery("new","sub",recovered.token);
  expect((await stub.claimDelivery("new","sub")).state).toBe("claimed");
});
