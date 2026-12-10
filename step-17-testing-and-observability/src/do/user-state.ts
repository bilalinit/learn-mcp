import { DurableObject } from "cloudflare:workers";
import type { AuthEnv } from "../auth/auth";
import { parseIsoDateString } from "../db/format";
import { logBackgroundAudit } from "../security/audit";
import type { CreatableOrderStatus } from "../db/orders";
import {
  AI_READ_RATE_LIMIT_PER_MINUTE,
  type ClearDraftResult,
  DRAFT_ENTITY_ID_REGEX,
  type DraftOrderItem,
  type DraftOrderState,
  DRAFT_TTL_MS,
  MAX_DRAFT_ID_FIELD_LENGTH,
  MAX_DRAFT_ITEM_QUANTITY,
  MAX_DRAFT_ITEMS,
  type RateLimitBucket,
  type RateLimitCheckResult,
  type UpsertDraftInput,
  type UpsertDraftResult,
  WRITE_RATE_LIMIT_PER_MINUTE,
  WRITE_RATE_LIMIT_WINDOW_MS,
  buildOrderIdForDraft,
  getUserStateObjectName,
  getUserStateStub,
} from "./user-state-helpers";

export {
  AI_READ_RATE_LIMIT_PER_MINUTE,
  type ClearDraftResult,
  DRAFT_ENTITY_ID_REGEX,
  type DraftOrderItem,
  type DraftOrderState,
  DRAFT_TTL_MS,
  MAX_DRAFT_ID_FIELD_LENGTH,
  MAX_DRAFT_ITEM_QUANTITY,
  MAX_DRAFT_ITEMS,
  type RateLimitBucket,
  type RateLimitCheckResult,
  type UpsertDraftInput,
  type UpsertDraftResult,
  WRITE_RATE_LIMIT_PER_MINUTE,
  WRITE_RATE_LIMIT_WINDOW_MS,
  buildOrderIdForDraft,
  getUserStateObjectName,
  getUserStateStub,
};

interface DraftOrderRow {
  draft_id: string;
  version: number;
  customer_id: string | null;
  order_date: string | null;
  status: string;
  items_json: string;
  updated_at: string;
  expires_at: string;
  [key: string]: SqlStorageValue;
}

interface RateLimitAggRow {
  cnt: number;
  oldest_ts: number | null;
  [key: string]: SqlStorageValue;
}

interface TableInfoRow {
  name: string;
  [key: string]: SqlStorageValue;
}

/**
 * Per-user, per-company Durable Object backed by SQLite storage holding:
 * 1) a multi-turn draft sales order with optimistic versioning and a 24-hour cleanup alarm, and
 * 2) an exact bounded sliding-window write-tool rate limiter (20 calls/minute).
 */
export class UserState extends DurableObject<AuthEnv> {
  constructor(ctx: DurableObjectState, env: AuthEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS draft_order (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          draft_id TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          customer_id TEXT,
          order_date TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          items_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );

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

      // Forward-compatible column check if an instance was created before `version` existed.
      const cols = this.ctx.storage.sql
        .exec<TableInfoRow>(`PRAGMA table_info(draft_order)`)
        .toArray();
      if (!cols.some((c) => c.name === "version")) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE draft_order ADD COLUMN version INTEGER NOT NULL DEFAULT 1`
        );
      }
      // Step 17: forward-compatible `bucket` column for the separate
      // expensive-AI-read rate-limit window (existing rows stay `write`).
      const rateCols = this.ctx.storage.sql
        .exec<TableInfoRow>(`PRAGMA table_info(rate_limit_events)`)
        .toArray();
      if (!rateCols.some((c) => c.name === "bucket")) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE rate_limit_events ADD COLUMN bucket TEXT NOT NULL DEFAULT 'write'`
        );
      }
    });
  }

  private readDraftRow(): DraftOrderState | null {
    const rows = this.ctx.storage.sql
      .exec<DraftOrderRow>(
        `SELECT draft_id, version, customer_id, order_date, status, items_json, updated_at, expires_at
         FROM draft_order
         WHERE id = 1`
      )
      .toArray();

    const row = rows[0];
    if (!row) {
      return null;
    }

    let parsedItems: DraftOrderItem[] = [];
    try {
      const raw = JSON.parse(row.items_json) as unknown;
      if (Array.isArray(raw)) {
        parsedItems = raw.filter(
          (item): item is DraftOrderItem =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as { productId?: unknown }).productId === "string" &&
            typeof (item as { quantity?: unknown }).quantity === "number" &&
            Number.isInteger((item as { quantity: number }).quantity) &&
            (item as { quantity: number }).quantity >= 1
        );
      }
    } catch {
      parsedItems = [];
    }

    return {
      draftId: row.draft_id,
      version: Number(row.version ?? 1),
      ...(row.customer_id ? { customerId: row.customer_id } : {}),
      ...(row.order_date ? { orderDate: row.order_date } : {}),
      status: row.status === "confirmed" ? "confirmed" : "pending",
      items: parsedItems,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    };
  }

  async getDraft(): Promise<DraftOrderState | null> {
    return this.readDraftRow();
  }

  async upsertDraft(input: UpsertDraftInput): Promise<UpsertDraftResult> {
    let safeCustomerId: string | undefined;
    if (input.customerId !== undefined) {
      safeCustomerId = input.customerId.trim();
      if (
        safeCustomerId.length === 0 ||
        safeCustomerId.length > MAX_DRAFT_ID_FIELD_LENGTH ||
        !DRAFT_ENTITY_ID_REGEX.test(safeCustomerId)
      ) {
        return {
          ok: false,
          message: `customerId must be 1 to ${MAX_DRAFT_ID_FIELD_LENGTH} characters matching [A-Za-z0-9._-].`,
        };
      }
    }

    let safeOrderDate: string | undefined;
    if (input.orderDate !== undefined) {
      const trimmedDate = input.orderDate.trim();
      const parsedDate = parseIsoDateString(trimmedDate);
      if (!parsedDate) {
        return {
          ok: false,
          message: `Invalid orderDate "${input.orderDate}". Expected a valid YYYY-MM-DD calendar date.`,
        };
      }
      safeOrderDate = parsedDate;
    }

    if (
      input.status !== undefined &&
      input.status !== "pending" &&
      input.status !== "confirmed"
    ) {
      return {
        ok: false,
        message: `Invalid draft status "${String(input.status)}". Expected "pending" or "confirmed".`,
      };
    }

    const sanitizedIncoming: DraftOrderItem[] = [];
    for (const incoming of input.items ?? []) {
      const pid = incoming.productId.trim();
      if (
        pid.length === 0 ||
        pid.length > MAX_DRAFT_ID_FIELD_LENGTH ||
        !DRAFT_ENTITY_ID_REGEX.test(pid)
      ) {
        return {
          ok: false,
          message: `productId must be 1 to ${MAX_DRAFT_ID_FIELD_LENGTH} characters matching [A-Za-z0-9._-].`,
        };
      }
      const minQty = input.mode === "set" ? 0 : 1;
      if (
        !Number.isInteger(incoming.quantity) ||
        incoming.quantity < minQty ||
        incoming.quantity > MAX_DRAFT_ITEM_QUANTITY
      ) {
        return {
          ok: false,
          message:
            input.mode === "set"
              ? `Quantity for product "${pid}" must be an integer between 0 and ${MAX_DRAFT_ITEM_QUANTITY} (0 removes the item).`
              : `Quantity for product "${pid}" must be an integer between 1 and ${MAX_DRAFT_ITEM_QUANTITY}.`,
        };
      }
      sanitizedIncoming.push({ productId: pid, quantity: incoming.quantity });
    }

    const nowMs = Date.now();
    const expiresAtMs = nowMs + DRAFT_TTL_MS;
    const updatedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(expiresAtMs).toISOString();

    // Arm the cleanup alarm before committing so a draft can never exist without an alarm.
    await this.ctx.storage.setAlarm(expiresAtMs);

    let hadExistingDraft = false;
    let previousExpiresAtMs: number | null = null;

    const txResult = this.ctx.storage.transactionSync<UpsertDraftResult>(() => {
      const existing = this.readDraftRow();
      hadExistingDraft = existing !== null;
      if (existing) {
        const parsedPrev = Date.parse(existing.expiresAt);
        if (Number.isFinite(parsedPrev)) {
          previousExpiresAtMs = parsedPrev;
        }
      }

      const draftId =
        existing?.draftId ??
        `drf_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const version = (existing?.version ?? 0) + 1;

      const customerId = safeCustomerId ?? existing?.customerId;
      const orderDate = safeOrderDate ?? existing?.orderDate;
      const status: CreatableOrderStatus =
        input.status ?? existing?.status ?? "pending";

      const mergedItems = new Map<string, number>();
      for (const item of existing?.items ?? []) {
        mergedItems.set(item.productId, item.quantity);
      }

      for (const incoming of sanitizedIncoming) {
        if (input.mode === "set" && incoming.quantity === 0) {
          mergedItems.delete(incoming.productId);
          continue;
        }
        const prevQty = mergedItems.get(incoming.productId) ?? 0;
        const nextQty =
          input.mode === "set"
            ? incoming.quantity
            : prevQty + incoming.quantity;
        if (nextQty > MAX_DRAFT_ITEM_QUANTITY) {
          return {
            ok: false,
            message: `Quantity for product "${incoming.productId}" would become ${nextQty}, exceeding the maximum of ${MAX_DRAFT_ITEM_QUANTITY} per line.`,
          };
        }
        mergedItems.set(incoming.productId, nextQty);
      }

      if (mergedItems.size > MAX_DRAFT_ITEMS) {
        return {
          ok: false,
          message: `Draft order cannot exceed ${MAX_DRAFT_ITEMS} unique product line items (currently ${mergedItems.size}).`,
        };
      }

      const items: DraftOrderItem[] = Array.from(mergedItems.entries()).map(
        ([productId, quantity]) => ({ productId, quantity })
      );

      this.ctx.storage.sql.exec(
        `INSERT INTO draft_order (
           id, draft_id, version, customer_id, order_date, status, items_json, updated_at, expires_at
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           draft_id = excluded.draft_id,
           version = excluded.version,
           customer_id = excluded.customer_id,
           order_date = excluded.order_date,
           status = excluded.status,
           items_json = excluded.items_json,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`,
        draftId,
        version,
        customerId ?? null,
        orderDate ?? null,
        status,
        JSON.stringify(items),
        updatedAt,
        expiresAt
      );

      return {
        ok: true,
        draft: {
          draftId,
          version,
          ...(customerId ? { customerId } : {}),
          ...(orderDate ? { orderDate } : {}),
          status,
          items,
          updatedAt,
          expiresAt,
        },
      };
    });

    if (!txResult.ok) {
      if (!hadExistingDraft) {
        await this.ctx.storage.deleteAlarm();
      } else if (previousExpiresAtMs !== null) {
        await this.ctx.storage.setAlarm(previousExpiresAtMs);
      }
    }

    return txResult;
  }

  async clearDraft(): Promise<ClearDraftResult> {
    const result = this.ctx.storage.transactionSync<ClearDraftResult>(() => {
      const existing = this.readDraftRow();
      this.ctx.storage.sql.exec(`DELETE FROM draft_order WHERE id = 1`);
      return {
        cleared: existing !== null,
        ...(existing ? { previousDraftId: existing.draftId } : {}),
      };
    });
    await this.ctx.storage.deleteAlarm();
    return result;
  }

  /**
   * Clear the draft ONLY if it still matches `draftId` (and optionally `expectedVersion`),
   * so a concurrent `add_to_draft` running while `submit_draft` wrote to Neon is never wiped.
   */
  async clearDraftIfMatches(
    draftId: string,
    expectedVersion?: number
  ): Promise<ClearDraftResult> {
    const result = this.ctx.storage.transactionSync<ClearDraftResult>(() => {
      const existing = this.readDraftRow();
      if (!existing || existing.draftId !== draftId) {
        return { cleared: false };
      }
      if (
        expectedVersion !== undefined &&
        existing.version !== expectedVersion
      ) {
        return { cleared: false };
      }
      this.ctx.storage.sql.exec(
        `DELETE FROM draft_order WHERE id = 1 AND draft_id = ?`,
        draftId
      );
      return {
        cleared: true,
        previousDraftId: existing.draftId,
      };
    });

    if (result.cleared) {
      await this.ctx.storage.deleteAlarm();
    }
    return result;
  }

  /**
   * Atomically check and record one invocation against a bucket's sliding
   * window (`write`: 20/min, `ai_read`: 60/min for the expensive AI-backed
   * read tools). Buckets share one table but never share quota. Pruning
   * expired entries first keeps `rate_limit_events` strictly bounded.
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

  /** Write-tool bucket (20/min) â€” the pre-Step-16 behaviour, unchanged. */
  async consumeWriteRateLimit(nowMs = Date.now()): Promise<RateLimitCheckResult> {
    return this.consumeRateLimit("write", WRITE_RATE_LIMIT_PER_MINUTE, nowMs);
  }

  /** Expensive AI-read bucket (60/min): embedding-backed search/answer tools. */
  async consumeAiReadRateLimit(nowMs = Date.now()): Promise<RateLimitCheckResult> {
    return this.consumeRateLimit("ai_read", AI_READ_RATE_LIMIT_PER_MINUTE, nowMs);
  }

  /**
   * Step 17: one-time consume of a confirmation nonce (`jti` from a sealed
   * `requestState` payload). Returns `true` only for the first caller;
   * replays of the same sealed confirmation — even inside its TTL and by the
   * same user — return `false`. Expired nonces are pruned first, which bounds
   * the table to confirmations confirmed within their 300s TTL window.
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

  /**
   * Automatically expire drafts left untouched for 24 hours and prune stale
   * rate-limit rows. If the draft's `expires_at` is still in the future (e.g. a
   * concurrent update extended it), re-arm the alarm instead of deleting.
   */
  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    const cutoff = nowMs - WRITE_RATE_LIMIT_WINDOW_MS;

    const nextAlarmMs = this.ctx.storage.transactionSync<number | null>(() => {
      this.ctx.storage.sql.exec(
        `DELETE FROM rate_limit_events WHERE ts_ms <= ?`,
        cutoff
      );
      const existing = this.readDraftRow();
      if (existing) {
        const expiresAtMs = Date.parse(existing.expiresAt);
        if (Number.isFinite(expiresAtMs) && expiresAtMs > nowMs) {
          return expiresAtMs;
        }
      }
      this.ctx.storage.sql.exec(`DELETE FROM draft_order WHERE id = 1`);
      return null;
    });

    if (nextAlarmMs !== null) {
      await this.ctx.storage.setAlarm(nextAlarmMs);
    }

    // No-person service action (SECURITY.md R6/R10): the alarm only prunes
    // this one tenant-scoped object's own expired rows; it acts for nobody,
    // so the audit line names the service identity, not a user.
    const nameParts = (this.ctx.id.name ?? "").split(":");
    logBackgroundAudit({
      orgId: nameParts[0] === "org" && nameParts[1] ? nameParts[1] : "unknown",
      service: "user_state_alarm",
      action: "draft_cleanup",
      outcome: "ok",
    });
  }
}
