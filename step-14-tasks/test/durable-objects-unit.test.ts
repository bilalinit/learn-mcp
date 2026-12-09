/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DRAFT_TTL_MS,
  WRITE_RATE_LIMIT_PER_MINUTE,
  buildOrderIdForDraft,
  getUserStateObjectName,
  getUserStateStub,
  type UserState,
} from "../src/do/user-state";

function getDoNamespace(): DurableObjectNamespace<UserState> {
  return (env as unknown as { USER_STATE: DurableObjectNamespace<UserState> })
    .USER_STATE;
}

describe("Step 14 UserState Durable Object CI unit tests (no Neon)", () => {
  it("builds tenant-scoped object names and versioned order IDs", () => {
    const a = getUserStateObjectName({ orgId: "org_a", userId: "user_1" });
    const b = getUserStateObjectName({ orgId: "org_b", userId: "user_1" });
    expect(a).toBe("org:org_a:user:user_1");
    expect(b).toBe("org:org_b:user:user_1");
    expect(a).not.toBe(b);

    expect(buildOrderIdForDraft("drf_abc123", 1)).toBe("ord_drf_abc123_v1");
    expect(buildOrderIdForDraft("drf_abc123", 2)).toBe("ord_drf_abc123_v2");
  });

  it("admits exactly 20 of 25 simultaneous consumeWriteRateLimit calls and resets after 60s", async () => {
    const stub = getUserStateStub(getDoNamespace(), {
      orgId: "org_ci_rate",
      userId: "user_ci_rate_1",
    });

    const fixedNow = 1_765_000_000_000;
    const results = await Promise.all(
      Array.from({ length: 25 }, () =>
        stub.consumeWriteRateLimit(fixedNow)
      )
    );

    const allowed = results.filter((r) => r.allowed);
    const blocked = results.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(WRITE_RATE_LIMIT_PER_MINUTE);
    expect(blocked).toHaveLength(5);
    for (const err of blocked) {
      if (!err.allowed) {
        expect(err.retryAfterSeconds).toBe(60);
        expect(err.retryAt).toBe(new Date(fixedNow + 60_000).toISOString());
      }
    }

    // Window resets cleanly once > 60s elapse
    const afterWindow = await stub.consumeWriteRateLimit(fixedNow + 60_001);
    expect(afterWindow.allowed).toBe(true);
    if (afterWindow.allowed) {
      expect(afterWindow.used).toBe(1);
      expect(afterWindow.remaining).toBe(19);
    }
  });

  it("enforces direct DO bounds validation and supports mode='set' quantity=0 line removal", async () => {
    const stub = getUserStateStub(getDoNamespace(), {
      orgId: "org_ci_bounds",
      userId: "user_ci_bounds_1",
    });

    const badCustomer = await stub.upsertDraft({
      customerId: "cust/evil:id",
      mode: "add",
    });
    expect(badCustomer.ok).toBe(false);

    const badProduct = await stub.upsertDraft({
      items: [{ productId: "prod bad space", quantity: 1 }],
      mode: "add",
    });
    expect(badProduct.ok).toBe(false);

    const badDate = await stub.upsertDraft({
      orderDate: "2026-02-30",
      mode: "add",
    });
    expect(badDate.ok).toBe(false);

    const badQty = await stub.upsertDraft({
      items: [{ productId: "prod_1", quantity: 10_001 }],
      mode: "set",
    });
    expect(badQty.ok).toBe(false);

    const zeroOnAdd = await stub.upsertDraft({
      items: [{ productId: "prod_1", quantity: 0 }],
      mode: "add",
    });
    expect(zeroOnAdd.ok).toBe(false);

    const tooMany = await stub.upsertDraft({
      items: Array.from({ length: 26 }, (_, i) => ({
        productId: `prod_${i}`,
        quantity: 1,
      })),
      mode: "set",
    });
    expect(tooMany.ok).toBe(false);

    // Add two items, then remove one via mode="set" quantity=0
    const created = await stub.upsertDraft({
      customerId: "cust_1",
      items: [
        { productId: "prod_1", quantity: 2 },
        { productId: "prod_2", quantity: 4 },
      ],
      mode: "add",
    });
    expect(created.ok).toBe(true);

    const removedOne = await stub.upsertDraft({
      items: [{ productId: "prod_1", quantity: 0 }],
      mode: "set",
    });
    expect(removedOne.ok).toBe(true);
    if (removedOne.ok) {
      expect(removedOne.draft.items).toEqual([
        { productId: "prod_2", quantity: 4 },
      ]);
    }
  });

  it("enforces clearDraftIfMatches version guard and alarm expires_at cleanup", async () => {
    const stub = getUserStateStub(getDoNamespace(), {
      orgId: "org_ci_alarm",
      userId: "user_ci_alarm_1",
    });

    const v1 = await stub.upsertDraft({
      customerId: "cust_1",
      items: [{ productId: "prod_1", quantity: 1 }],
      mode: "add",
    });
    expect(v1.ok).toBe(true);
    if (!v1.ok) return;

    const v2 = await stub.upsertDraft({
      items: [{ productId: "prod_2", quantity: 2 }],
      mode: "add",
    });
    expect(v2.ok).toBe(true);
    if (!v2.ok) return;
    expect(v2.draft.version).toBe(2);

    // Stale version clear must fail and leave v2 intact
    const staleClear = await stub.clearDraftIfMatches(
      v1.draft.draftId,
      v1.draft.version
    );
    expect(staleClear.cleared).toBe(false);
    expect(await stub.getDraft()).not.toBeNull();

    // Alarm firing while expires_at is still ~24h in the future re-arms and preserves draft
    const earlyRan = await runDurableObjectAlarm(stub);
    expect(earlyRan).toBe(true);
    expect(await stub.getDraft()).not.toBeNull();

    const rearmedAlarm = await runInDurableObject(stub, (_inst, state) =>
      state.storage.getAlarm()
    );
    expect(rearmedAlarm).not.toBeNull();
    expect(rearmedAlarm!).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);

    // Once expires_at is in the past, alarm clears the stale draft
    await runInDurableObject(stub, (_inst, state) => {
      state.storage.sql.exec(
        `UPDATE draft_order SET expires_at = ? WHERE id = 1`,
        new Date(Date.now() - 1_000).toISOString()
      );
    });
    const expiredRan = await runDurableObjectAlarm(stub);
    expect(expiredRan).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });
});
