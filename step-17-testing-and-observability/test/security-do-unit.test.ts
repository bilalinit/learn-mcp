/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  AI_READ_RATE_LIMIT_PER_MINUTE,
  WRITE_RATE_LIMIT_PER_MINUTE,
  getUserStateStub,
  type UserState,
} from "../src/do/user-state";

function getDoNamespace(): DurableObjectNamespace<UserState> {
  return (env as unknown as { USER_STATE: DurableObjectNamespace<UserState> })
    .USER_STATE;
}

const FIXED_NOW = 1_765_000_000_000;

describe("Step 17 UserState rate-limit buckets (no Neon)", () => {
  it("keeps the write and AI-read buckets independent", async () => {
    const ns = getDoNamespace();
    const stub = getUserStateStub(ns, {
      orgId: "org_sec_bucket",
      userId: "user_sec_bucket",
    });

    const writes = await Promise.all(
      Array.from({ length: WRITE_RATE_LIMIT_PER_MINUTE + 5 }, () =>
        stub.consumeWriteRateLimit(FIXED_NOW)
      )
    );
    expect(writes.filter((r) => r.allowed)).toHaveLength(
      WRITE_RATE_LIMIT_PER_MINUTE
    );

    // Write bucket full, AI-read bucket untouched.
    const aiReads = await Promise.all(
      Array.from({ length: AI_READ_RATE_LIMIT_PER_MINUTE + 5 }, () =>
        stub.consumeAiReadRateLimit(FIXED_NOW)
      )
    );
    expect(aiReads.filter((r) => r.allowed)).toHaveLength(
      AI_READ_RATE_LIMIT_PER_MINUTE
    );
    const aiBlocked = aiReads.find((r) => !r.allowed);
    expect(aiBlocked).toMatchObject({
      allowed: false,
      limit: AI_READ_RATE_LIMIT_PER_MINUTE,
      remaining: 0,
    });

    // getRateLimitStatus reports the write bucket only.
    const status = await stub.getRateLimitStatus(FIXED_NOW);
    expect(status).toEqual({
      limit: WRITE_RATE_LIMIT_PER_MINUTE,
      used: WRITE_RATE_LIMIT_PER_MINUTE,
      remaining: 0,
    });

    // Both windows reset after 60s.
    expect((await stub.consumeWriteRateLimit(FIXED_NOW + 60_001)).allowed).toBe(
      true
    );
    expect((await stub.consumeAiReadRateLimit(FIXED_NOW + 60_001)).allowed).toBe(
      true
    );
  });
});

describe("Step 17 UserState confirmation nonces (no Neon)", () => {
  it("consumes each nonce exactly once and allows it again after expiry pruning", async () => {
    const stub = getUserStateStub(getDoNamespace(), {
      orgId: "org_sec_nonce",
      userId: "user_sec_nonce",
    });

    expect(await stub.consumeConfirmationNonce("jti-1", FIXED_NOW)).toBe(true);
    expect(await stub.consumeConfirmationNonce("jti-1", FIXED_NOW)).toBe(false);
    expect(await stub.consumeConfirmationNonce("jti-2", FIXED_NOW)).toBe(true);
    expect(await stub.consumeConfirmationNonce("", FIXED_NOW)).toBe(false);
    expect(await stub.consumeConfirmationNonce("x".repeat(129), FIXED_NOW)).toBe(
      false
    );

    // After the 300s TTL window the stored nonce is pruned, so the same jti
    // is consumable again (the sealed state itself will have expired by then
    // and be refused by the codec — this only proves store hygiene).
    expect(await stub.consumeConfirmationNonce("jti-1", FIXED_NOW + 300_001)).toBe(
      true
    );
  });

  it("scopes nonces per user Durable Object (cross-user replay cannot consume)", async () => {
    const ns = getDoNamespace();
    const alice = getUserStateStub(ns, {
      orgId: "org_sec_nonce2",
      userId: "user_alice",
    });
    const bob = getUserStateStub(ns, {
      orgId: "org_sec_nonce2",
      userId: "user_bob",
    });
    expect(await alice.consumeConfirmationNonce("shared-jti", FIXED_NOW)).toBe(
      true
    );
    // Bob has his own DO, so his consume succeeds — which is precisely why
    // the codec bind (org+user) must also pass before the nonce is checked:
    // Bob can never present Alice's sealed state to his own gate.
    expect(await bob.consumeConfirmationNonce("shared-jti", FIXED_NOW)).toBe(true);
  });
});
