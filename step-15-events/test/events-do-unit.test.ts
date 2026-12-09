/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  getTenantEventsObjectName,
  getTenantEventsStub,
  type TenantEvents,
} from "../src/do/company-events";

function getNamespace(): DurableObjectNamespace<TenantEvents> {
  return (env as unknown as { TENANT_EVENTS: DurableObjectNamespace<TenantEvents> })
    .TENANT_EVENTS;
}

const SECRET = "whsec_dGVzdC1zZWNyZXQ=";

describe("Step 15 TenantEvents Durable Object unit tests (no Neon)", () => {
  it("names objects per company only", () => {
    expect(getTenantEventsObjectName({ orgId: "org_a" })).toBe("org:org_a");
    expect(getTenantEventsObjectName({ orgId: "org_b" })).toBe("org:org_b");
  });

  it("upserts, lists by event name, and keeps foreign subscriptions invisible", async () => {
    const stub = getTenantEventsStub(getNamespace(), { orgId: "org_events_do_1" });
    const sub = {
      subscriptionId: "sub_do_1",
      userId: "user_do_1",
      name: "order.created" as const,
      url: "https://hooks.example.com/orders",
      secret: SECRET,
      refreshBefore: "2027-01-01T00:00:00.000Z",
    };
    const stored = await stub.upsertSubscription(sub);
    expect(stored.ok).toBe(true);

    const listed = await stub.listSubscriptionsForName("order.created");
    expect(listed.map((s) => s.subscriptionId)).toContain("sub_do_1");
    expect(await stub.listSubscriptionsForName("sales.threshold_reached")).toEqual([]);

    // Foreign reads/removals behave exactly like missing ids.
    expect(await stub.getOwnSubscription("sub_do_1", "user_other")).toBeNull();
    expect(await stub.removeOwnSubscription("sub_do_1", "user_other")).toBe(false);
    expect(await stub.getOwnSubscription("sub_missing", "user_do_1")).toBeNull();
    expect(await stub.removeOwnSubscription("sub_missing", "user_do_1")).toBe(false);

    expect(await stub.removeOwnSubscription("sub_do_1", "user_do_1")).toBe(true);
    expect(await stub.listSubscriptionsForName("order.created")).toEqual([]);
  });

  it("records delivery dedup and failure/success status transitions", async () => {
    const stub = getTenantEventsStub(getNamespace(), { orgId: "org_events_do_2" });
    await stub.upsertSubscription({
      subscriptionId: "sub_do_2",
      userId: "user_do_2",
      name: "sales.threshold_reached",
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
      name: "order.created",
      url: "https://hooks.example.com/expired",
      secret: SECRET,
      refreshBefore: new Date(Date.now() - 1_000).toISOString(),
    });
    await stub.upsertSubscription({
      subscriptionId: "sub_active",
      userId: "user_do_4",
      name: "order.created",
      url,
      secret: SECRET,
      refreshBefore: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(
      (await stub.listSubscriptionsForName("order.created")).map(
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
      name: "order.created",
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
        name: "order.created",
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
      name: "order.created",
      url: "https://hooks.example.com/a",
      secret: SECRET,
      refreshBefore: null,
    });
    await stub.upsertSubscription({
      subscriptionId: "sub_do_3b",
      userId: "user_gone",
      name: "sales.threshold_reached",
      url: "https://hooks.example.com/b",
      secret: SECRET,
      refreshBefore: null,
    });
    await stub.upsertSubscription({
      subscriptionId: "sub_do_3c",
      userId: "user_stays",
      name: "order.created",
      url: "https://hooks.example.com/c",
      secret: SECRET,
      refreshBefore: null,
    });

    expect(await stub.pruneSubscriptionsForUser("user_gone")).toBe(2);
    expect(await stub.listSubscriptionsForName("order.created")).toHaveLength(1);
    expect(await stub.listSubscriptionsForName("sales.threshold_reached")).toEqual([]);
  });
});
