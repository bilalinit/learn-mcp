import { DurableObject } from "cloudflare:workers";
import type { AuthEnv } from "../auth/auth";
import { logBackgroundAudit } from "../security/audit";
import {
  type RateLimitBucket,
  type RateLimitCheckResult,
  WRITE_RATE_LIMIT_PER_MINUTE,
  WRITE_RATE_LIMIT_WINDOW_MS,
  getUserStateObjectName,
  getUserStateStub,
} from "./user-state-helpers";

export {
  type RateLimitBucket,
  type RateLimitCheckResult,
  WRITE_RATE_LIMIT_PER_MINUTE,
  WRITE_RATE_LIMIT_WINDOW_MS,
  getUserStateObjectName,
  getUserStateStub,
};

interface RateLimitAggRow {
  cnt: number;
  oldest_ts: number | null;
  [key: string]: SqlStorageValue;
}

/**
 * Per-user, per-company Durable Object backed by SQLite storage holding:
 * 1) an exact bounded sliding-window write-tool rate limiter (20 calls/minute), and
 * 2) single-use confirmation nonces (`jti`) with 300s TTL replay protection.
 */
export class UserState extends DurableObject<AuthEnv> {
  constructor(ctx: DurableObjectState, env: AuthEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS rate_limit_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          ts_ms INTEGER NOT NULL,
          bucket TEXT NOT NULL DEFAULT 'write'
        );

        CREATE INDEX IF NOT EXISTS rate_limit_events_ts_idx
          ON rate_limit_events (ts_ms);

        CREATE INDEX IF NOT EXISTS rate_limit_events_bucket_ts_idx
          ON rate_limit_events (bucket, ts_ms);

        CREATE TABLE IF NOT EXISTS confirmation_nonces (
          jti TEXT PRIMARY KEY,
          exp_ms INTEGER NOT NULL
        );
      `);
    });
  }

  /**
   * Atomically check and record one invocation against the write sliding window.
   */
  async consumeRateLimit(
    bucket: RateLimitBucket,
    limitPerMinute: number,
    nowMs = Date.now()
  ): Promise<RateLimitCheckResult> {
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    return this.ctx.storage.transactionSync(() => {
      const windowStart = safeNowMs - WRITE_RATE_LIMIT_WINDOW_MS;
      this.ctx.storage.sql.exec(
        `DELETE FROM rate_limit_events WHERE ts_ms <= ?`,
        windowStart
      );

      const agg = this.ctx.storage.sql
        .exec<RateLimitAggRow>(
          `SELECT COUNT(*) AS cnt, MIN(ts_ms) AS oldest_ts FROM rate_limit_events WHERE bucket = ?`,
          bucket
        )
        .one();

      const currentCount = Number(agg.cnt ?? 0);
      if (currentCount >= limitPerMinute) {
        const oldestTs = Number(agg.oldest_ts ?? safeNowMs);
        const resetAtMs = oldestTs + WRITE_RATE_LIMIT_WINDOW_MS;
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((resetAtMs - safeNowMs) / 1000)
        );
        return {
          allowed: false,
          limit: limitPerMinute,
          used: currentCount,
          remaining: 0,
          retryAfterSeconds,
          retryAt: new Date(resetAtMs).toISOString(),
        };
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO rate_limit_events (ts_ms, bucket) VALUES (?, ?)`,
        safeNowMs,
        bucket
      );
      const used = currentCount + 1;
      return {
        allowed: true,
        limit: limitPerMinute,
        used,
        remaining: Math.max(0, limitPerMinute - used),
      };
    });
  }

  /** Write-tool bucket (20/min). */
  async consumeWriteRateLimit(nowMs = Date.now()): Promise<RateLimitCheckResult> {
    return this.consumeRateLimit("write", WRITE_RATE_LIMIT_PER_MINUTE, nowMs);
  }

  /**
   * One-time consume of a confirmation nonce (`jti` from a sealed `requestState`
   * payload). Returns `true` only for the first caller; replays return `false`.
   */
  async consumeConfirmationNonce(
    jti: string,
    nowMs = Date.now()
  ): Promise<boolean> {
    if (typeof jti !== "string" || jti.length === 0 || jti.length > 128) {
      return false;
    }
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `DELETE FROM confirmation_nonces WHERE exp_ms <= ?`,
        safeNowMs
      );
      const existing = this.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM confirmation_nonces WHERE jti = ?`,
          jti
        )
        .one();
      if (Number(existing.cnt ?? 0) > 0) {
        return false;
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO confirmation_nonces (jti, exp_ms) VALUES (?, ?)`,
        jti,
        safeNowMs + 300_000
      );
      return true;
    });
  }

  async getRateLimitStatus(nowMs = Date.now()): Promise<{
    limit: number;
    used: number;
    remaining: number;
  }> {
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    return this.ctx.storage.transactionSync(() => {
      const windowStart = safeNowMs - WRITE_RATE_LIMIT_WINDOW_MS;
      this.ctx.storage.sql.exec(
        `DELETE FROM rate_limit_events WHERE ts_ms <= ?`,
        windowStart
      );
      const agg = this.ctx.storage.sql
        .exec<RateLimitAggRow>(
          `SELECT COUNT(*) AS cnt FROM rate_limit_events WHERE bucket = 'write'`
        )
        .one();
      const used = Number(agg.cnt ?? 0);
      return {
        limit: WRITE_RATE_LIMIT_PER_MINUTE,
        used,
        remaining: Math.max(0, WRITE_RATE_LIMIT_PER_MINUTE - used),
      };
    });
  }

  /** Prune expired rate-limit and confirmation-nonce rows. */
  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    const cutoff = nowMs - WRITE_RATE_LIMIT_WINDOW_MS;

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `DELETE FROM rate_limit_events WHERE ts_ms <= ?`,
        cutoff
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM confirmation_nonces WHERE exp_ms <= ?`,
        nowMs
      );
    });

    const nameParts = (this.ctx.id.name ?? "").split(":");
    logBackgroundAudit({
      orgId: nameParts[0] === "org" && nameParts[1] ? nameParts[1] : "unknown",
      service: "user_state_alarm",
      action: "state_cleanup",
      outcome: "ok",
    });
  }
}
