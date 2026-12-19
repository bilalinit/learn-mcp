import { DurableObject } from "cloudflare:workers";
import {
  tenantObjectName,
  validateTenantSegment,
  type TenantScope,
} from "../auth/tenant";
import type { AuthEnv } from "../auth/auth";
import type { EventName } from "../events/payloads";

/**
 * Per-company Events state, one Durable Object per company named
 * `org:<orgId>` from the verified tenant — never from client input.
 *
 * Why per-company rather than per-user `UserState`: a threshold event and the
 * fan-out to every subscriber are company-wide facts. Per-user objects cannot
 * be enumerated by company, so a queue consumer could never find a company's
 * subscribers. This object is the single-writer registry of webhook
 * subscriptions (including their signing secrets, which never enter Neon or
 * logs) and the at-least-once deduplication ledger. The once-per-month
 * threshold guard itself lives in Neon (partial unique index on the outbox),
 * where concurrent order transactions are arbitrated atomically.
 * `UserState` stays untouched for drafts and rate limits.
 */

export interface EventSubscriptionRecord {
  subscriptionId: string;
  userId: string;
  name: EventName;
  url: string;
  /** Standard Webhooks secret (`whsec_…`); internal only, never returned by tools. */
  secret: string;
  createdAt: string;
  refreshBefore: string | null;
  deliveryStatus: "active" | "failed";
  lastDeliveryAt: string | null;
  lastError: string | null;
  failedSince: string | null;
}

export interface UpsertEventSubscriptionInput {
  subscriptionId: string;
  userId: string;
  name: EventName;
  url: string;
  secret: string;
  refreshBefore: string | null;
}

interface SubscriptionRow {
  subscription_id: string;
  user_id: string;
  name: string;
  url: string;
  secret: string;
  created_at: string;
  refresh_before: string | null;
  delivery_status: string;
  last_delivery_at: string | null;
  last_error: string | null;
  failed_since: string | null;
  [key: string]: SqlStorageValue;
}

export const MAX_SUBSCRIPTIONS_PER_COMPANY = 100;
const MAX_DELIVERIES_KEPT = 1000;
/** A verified webhook endpoint is trusted for this long before re-verifying. */
const WEBHOOK_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1_000;

export function getTenantEventsObjectName(
  tenant: Pick<TenantScope, "orgId">
): string {
  return tenantObjectName(tenant, "company");
}

export function getTenantEventsStub(
  namespace: DurableObjectNamespace<TenantEvents> | undefined,
  tenant: Pick<TenantScope, "orgId">
): DurableObjectStub<TenantEvents> {
  if (!namespace) {
    throw new Error("TENANT_EVENTS Durable Object binding is not configured.");
  }
  const id = namespace.idFromName(getTenantEventsObjectName(tenant));
  return namespace.get(id);
}

function mapRow(row: SubscriptionRow): EventSubscriptionRecord {
  return {
    subscriptionId: row.subscription_id,
    userId: row.user_id,
    name: row.name as EventName,
    url: row.url,
    secret: row.secret,
    createdAt: row.created_at,
    refreshBefore: row.refresh_before,
    deliveryStatus: row.delivery_status === "failed" ? "failed" : "active",
    lastDeliveryAt: row.last_delivery_at,
    lastError: row.last_error,
    failedSince: row.failed_since,
  };
}

export class TenantEvents extends DurableObject<AuthEnv> {
  constructor(ctx: DurableObjectState, env: AuthEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS event_subscriptions (
          subscription_id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          name TEXT NOT NULL,
          url TEXT NOT NULL,
          secret TEXT NOT NULL,
          created_at TEXT NOT NULL,
          refresh_before TEXT,
          delivery_status TEXT NOT NULL DEFAULT 'active',
          last_delivery_at TEXT,
          last_error TEXT,
          failed_since TEXT
        );

        CREATE INDEX IF NOT EXISTS event_subscriptions_name_idx
          ON event_subscriptions (name);

        CREATE INDEX IF NOT EXISTS event_subscriptions_user_idx
          ON event_subscriptions (user_id);

        CREATE UNIQUE INDEX IF NOT EXISTS event_subscriptions_principal_url_name_idx
          ON event_subscriptions (user_id, url, name);

        CREATE TABLE IF NOT EXISTS delivery_claims (
          event_id TEXT NOT NULL, subscription_id TEXT NOT NULL,
          token TEXT NOT NULL, expires INTEGER NOT NULL,
          PRIMARY KEY(event_id, subscription_id)
        );
        CREATE TABLE IF NOT EXISTS event_deliveries (
          event_id TEXT NOT NULL,
          subscription_id TEXT NOT NULL,
          delivered_at TEXT NOT NULL,
          PRIMARY KEY (event_id, subscription_id)
        );

        -- Successful verification-challenge echoes, so a client refreshing a
        -- subscription does not make us POST to its endpoint again.
        CREATE TABLE IF NOT EXISTS webhook_verifications (
          user_id TEXT NOT NULL,
          url TEXT NOT NULL,
          verified_at TEXT NOT NULL,
          PRIMARY KEY (user_id, url)
        );
      `);
    });
  }

  private readRow(subscriptionId: string): SubscriptionRow | null {
    const rows = this.ctx.storage.sql
      .exec<SubscriptionRow>(
        `SELECT subscription_id, user_id, name, url, secret, created_at,
                refresh_before, delivery_status, last_delivery_at, last_error,
                failed_since
         FROM event_subscriptions
         WHERE subscription_id = ?`,
        subscriptionId
      )
      .toArray();
    return rows[0] ?? null;
  }

  /**
   * Insert or refresh one subscription. The same (principal, url, name) always
   * converges on its stable derived id, so a client re-subscribing after a
   * restart replaces rather than duplicates its registration.
   */
  async upsertSubscription(
    input: UpsertEventSubscriptionInput
  ): Promise<
    | { ok: true; record: EventSubscriptionRecord }
    | { ok: false; message: string }
  > {
    const userId = validateTenantSegment("userId", input.userId);
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const existing = this.readRow(input.subscriptionId);
      if (!existing) {
        const count = this.ctx.storage.sql
          .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM event_subscriptions")
          .one().cnt;
        if (Number(count) >= MAX_SUBSCRIPTIONS_PER_COMPANY) {
          return {
            ok: false as const,
            message: "This company already has the maximum number of event subscriptions.",
          };
        }
      } else if (existing.user_id !== userId) {
        return {
          ok: false as const,
          message: "Subscription belongs to a different user.",
        };
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO event_subscriptions (
           subscription_id, user_id, name, url, secret, created_at, refresh_before
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id) DO UPDATE SET
           user_id = excluded.user_id,
           name = excluded.name,
           url = excluded.url,
           secret = excluded.secret,
           refresh_before = excluded.refresh_before`,
        input.subscriptionId,
        userId,
        input.name,
        input.url,
        input.secret,
        existing?.created_at ?? now,
        input.refreshBefore
      );
      const row = this.readRow(input.subscriptionId);
      return row
        ? { ok: true as const, record: mapRow(row) }
        : { ok: false as const, message: "Subscription could not be stored." };
    });
  }

  /** Cap check before an outbound verification POST (and again on upsert). */
  async canAddSubscription(
    subscriptionId: string
  ): Promise<{ ok: true } | { ok: false; count: number; limit: number }> {
    if (this.readRow(subscriptionId)) {
      return { ok: true };
    }
    const count = Number(
      this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM event_subscriptions")
        .one().cnt
    );
    return count >= MAX_SUBSCRIPTIONS_PER_COMPANY
      ? { ok: false, count, limit: MAX_SUBSCRIPTIONS_PER_COMPANY }
      : { ok: true };
  }

  /**
   * Delete subscriptions whose requested TTL has passed, plus their delivery
   * ledger rows. Called before every fan-out and subscription read, so an
   * expired registration can never receive one more event.
   */
  async pruneExpiredSubscriptions(
    nowIso = new Date().toISOString()
  ): Promise<number> {
    return this.ctx.storage.transactionSync(() => {
      const expired = this.ctx.storage.sql
        .exec<{ subscription_id: string }>(
          `SELECT subscription_id FROM event_subscriptions
           WHERE refresh_before IS NOT NULL AND refresh_before <= ?`,
          nowIso
        )
        .toArray();
      if (expired.length === 0) {
        return 0;
      }
      this.ctx.storage.sql.exec(
        `DELETE FROM event_deliveries
         WHERE subscription_id IN (
           SELECT subscription_id FROM event_subscriptions
           WHERE refresh_before IS NOT NULL AND refresh_before <= ?
         )`,
        nowIso
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM event_subscriptions
         WHERE refresh_before IS NOT NULL AND refresh_before <= ?`,
        nowIso
      );
      return expired.length;
    });
  }

  /** Recent successful challenge echo for this principal and URL? */
  async isWebhookVerified(userId: string, url: string): Promise<boolean> {
    const rows = this.ctx.storage.sql
      .exec<{ verified_at: string }>(
        `SELECT verified_at FROM webhook_verifications
         WHERE user_id = ? AND url = ?`,
        userId,
        url
      )
      .toArray();
    const verifiedAt = rows[0]?.verified_at;
    if (!verifiedAt) return false;
    const age = Date.now() - Date.parse(verifiedAt);
    return Number.isFinite(age) && age >= 0 && age < WEBHOOK_VERIFICATION_TTL_MS;
  }

  async recordWebhookVerified(userId: string, url: string): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO webhook_verifications (user_id, url, verified_at)
       VALUES (?, ?, ?)
       ON CONFLICT (user_id, url) DO UPDATE SET verified_at = excluded.verified_at`,
      userId,
      url,
      new Date().toISOString()
    );
  }

  /** Read one subscription owned by `userId`; foreign ids read as missing. */
  async getOwnSubscription(
    subscriptionId: string,
    userId: string
  ): Promise<EventSubscriptionRecord | null> {
    const row = this.readRow(subscriptionId);
    if (!row || row.user_id !== userId) {
      return null;
    }
    if (row.refresh_before !== null && row.refresh_before <= new Date().toISOString()) {
      await this.pruneExpiredSubscriptions();
      return null;
    }
    return mapRow(row);
  }

  /** Remove one subscription owned by `userId`. False when missing or foreign. */
  async removeOwnSubscription(
    subscriptionId: string,
    userId: string
  ): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const row = this.readRow(subscriptionId);
      if (!row || row.user_id !== userId) {
        return false;
      }
      this.ctx.storage.sql.exec(
        `DELETE FROM event_subscriptions WHERE subscription_id = ?`,
        subscriptionId
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM event_deliveries WHERE subscription_id = ?`,
        subscriptionId
      );
      return true;
    });
  }

  /** Every live subscription (any member) for one event name — queue fan-out only. */
  async listSubscriptionsForName(
    name: EventName
  ): Promise<EventSubscriptionRecord[]> {
    await this.pruneExpiredSubscriptions();
    return this.ctx.storage.sql
      .exec<SubscriptionRow>(
        `SELECT subscription_id, user_id, name, url, secret, created_at,
                refresh_before, delivery_status, last_delivery_at, last_error,
                failed_since
         FROM event_subscriptions
         WHERE name = ?
         ORDER BY created_at ASC, subscription_id ASC`,
        name
      )
      .toArray()
      .map(mapRow);
  }

  /** Drop every subscription belonging to a user (membership lost at delivery). */
  async pruneSubscriptionsForUser(userId: string): Promise<number> {
    return this.ctx.storage.transactionSync(() => {
      const before = this.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM event_subscriptions WHERE user_id = ?`,
          userId
        )
        .one().cnt;
      this.ctx.storage.sql.exec(
        `DELETE FROM event_deliveries
         WHERE subscription_id IN (
           SELECT subscription_id FROM event_subscriptions WHERE user_id = ?
         )`,
        userId
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM event_subscriptions WHERE user_id = ?`,
        userId
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM webhook_verifications WHERE user_id = ?`,
        userId
      );
      return Number(before);
    });
  }

  async claimDelivery(eventId: string, subscriptionId: string) {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      sql.exec("DELETE FROM delivery_claims WHERE expires <= ?", now);
      if (sql.exec("SELECT 1 FROM event_deliveries WHERE event_id=? AND subscription_id=?", eventId, subscriptionId).toArray().length) {
        return { state: "delivered" } as const;
      }
      const token = crypto.randomUUID();
      const claim = sql.exec(`INSERT OR IGNORE INTO delivery_claims
        SELECT ?,?,?,? WHERE (SELECT count(*) FROM delivery_claims) < 1000`,
        eventId, subscriptionId, token, now + 120_000);
      return claim.rowsWritten ? { state: "claimed", token } as const : { state: "busy" } as const;
    });
  }

  async releaseDelivery(eventId: string, subscriptionId: string, token: string) {
    this.ctx.storage.sql.exec("DELETE FROM delivery_claims WHERE event_id=? AND subscription_id=? AND token=?",
      eventId, subscriptionId, token);
  }

  async hasDelivery(eventId: string, subscriptionId: string): Promise<boolean> {
    const rows = this.ctx.storage.sql
      .exec<{ hit: number }>(
        `SELECT 1 AS hit FROM event_deliveries
         WHERE event_id = ? AND subscription_id = ?`,
        eventId,
        subscriptionId
      )
      .toArray();
    return rows.length > 0;
  }

  /** Record a successful delivery; prunes the oldest ledger rows past the cap. */
  async recordDelivery(eventId: string, subscriptionId: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO event_deliveries (event_id, subscription_id, delivered_at)
         VALUES (?, ?, ?)
         ON CONFLICT (event_id, subscription_id) DO NOTHING`,
        eventId,
        subscriptionId,
        new Date().toISOString()
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM event_deliveries
         WHERE rowid IN (
           SELECT rowid FROM event_deliveries ORDER BY rowid DESC LIMIT -1 OFFSET ?
         )`,
        MAX_DELIVERIES_KEPT
      );
    });
  }

  async recordDeliverySuccess(subscriptionId: string): Promise<void> {
    const row = this.readRow(subscriptionId);
    if (!row) return;
    this.ctx.storage.sql.exec(
      `UPDATE event_subscriptions
       SET delivery_status = 'active', last_delivery_at = ?, last_error = NULL,
           failed_since = NULL
       WHERE subscription_id = ?`,
      new Date().toISOString(),
      subscriptionId
    );
  }

  async recordDeliveryFailure(
    subscriptionId: string,
    errorCategory: string
  ): Promise<void> {
    const row = this.readRow(subscriptionId);
    if (!row) return;
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `UPDATE event_subscriptions
       SET delivery_status = 'failed', last_error = ?,
           failed_since = COALESCE(failed_since, ?)
       WHERE subscription_id = ?`,
      errorCategory,
      now,
      subscriptionId
    );
  }
}
