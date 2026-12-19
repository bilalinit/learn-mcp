import { canonicalArgsHash } from "../security/confirmations";
import {
  lookupCompanyMemberStatus,
  type CompanyMemberLookupStatus,
} from "../auth/auth";
import { DatabaseConfigurationError } from "../db/client";
import {
  outboxRowToOccurrence,
  type OutboxEventRow,
} from "../db/events";
import { logTenantError } from "../db/redact";
import { logBackgroundAudit } from "../security/audit";
import {
  getTenantEventsStub,
  type EventSubscriptionRecord,
  type TenantEvents,
} from "../do/company-events";
import { projectEventForTenant } from "./payloads";
import {
  WebhookDnsError,
  WebhookUrlError,
  postSignedWebhook,
  type DnsResolver,
  type WebhookFetch,
} from "./webhook";

export interface FanOutDeps {
  db: D1Database;
  tenantEventsNamespace: DurableObjectNamespace<TenantEvents> | undefined;
  /** Injected in tests; production uses DoH and the global fetch. */
  resolveDns?: DnsResolver;
  fetchFn?: WebhookFetch;
}

export interface FanOutOutcome {
  delivered: number;
  alreadyDelivered: number;
  failed: number;
  retryNeeded: boolean;
  prunedSubscriptions: number;
}

/** Subscribers are delivered to in parallel, but bounded to protect the Worker. */
const FAN_OUT_CONCURRENCY = 5;
const DELIVERY_MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 100;

interface DeliveryAttempt {
  ok: boolean;
  category: string;
  retryable: boolean;
}

function isRetryableCategory(category: string): boolean {
  return (
    category === "timeout" ||
    category === "http_5xx" ||
    category === "connection_refused" ||
    category === "dns_error"
  );
}

/**
 * One signed delivery with bounded exponential backoff. Permanent failures
 * (4xx, unsafe URL) stop immediately; transient ones (5xx, timeout, DoH
 * outage, connection refused) get up to three attempts before being recorded.
 */
async function deliverWithRetries(input: {
  subscription: EventSubscriptionRecord;
  initialBody: string;
  webhookId: string;
  revalidateBeforeRetry: () => Promise<
    | { ok: true; body: string }
    | { ok: false; category: string; alreadyPruned?: boolean }
  >;
  resolveDns?: DnsResolver;
  fetchFn?: WebhookFetch;
}): Promise<DeliveryAttempt & { alreadyPruned?: boolean }> {
  const { subscription } = input;
  // A distinct id per delivery (not the eventId) is the Standard Webhooks
  // recommendation: it identifies one delivery attempt series, while the event
  // itself is deduplicated by the Durable Object ledger.
  const webhookId = input.webhookId;
  let last: DeliveryAttempt = {
    ok: false,
    category: "connection_refused",
    retryable: true,
  };
  let bodyForAttempt = input.initialBody;

  for (let attempt = 1; attempt <= DELIVERY_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      const revalidated = await input.revalidateBeforeRetry();
      if (!revalidated.ok) {
        return {
          ok: false,
          category: revalidated.category,
          retryable: false,
          alreadyPruned: revalidated.alreadyPruned,
        };
      }
      bodyForAttempt = revalidated.body;
    }
    try {
      const result = await postSignedWebhook({
        url: subscription.url,
        secret: subscription.secret,
        subscriptionId: subscription.subscriptionId,
        webhookId,
        body: bodyForAttempt,
        resolveDns: input.resolveDns,
        fetchFn: input.fetchFn,
      });
      if (result.ok) {
        return { ok: true, category: "none", retryable: false };
      }
      const category = result.errorCategory ?? "connection_refused";
      last = { ok: false, category, retryable: isRetryableCategory(category) };
    } catch (error) {
      if (error instanceof WebhookUrlError) {
        // The URL became private/unsafe since subscribe: permanent for this
        // subscription, and never the whole queue message's problem.
        return { ok: false, category: "url_rejected", retryable: false };
      }
      if (error instanceof WebhookDnsError) {
        last = { ok: false, category: "dns_error", retryable: true };
      } else {
        throw error;
      }
    }
    if (!last.retryable || attempt === DELIVERY_MAX_ATTEMPTS) {
      break;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
    );
  }
  return last;
}

/**
 * Fan one committed outbox event out to the company's webhook subscribers.
 *
 * Authority is re-checked per subscriber at delivery time: a user removed
 * from the company since subscribing has their subscriptions pruned and
 * receives nothing (a demotion to member keeps subscriptions â€” subscribing
 * never required a role). Delivery is at-least-once: the queue may redeliver,
 * and the Durable Object ledger makes a second fan-out of the same eventId to
 * the same subscription a no-op; clients also dedupe on the eventId envelope.
 *
 * Subscribers are processed with bounded concurrency. One broken subscriber
 * (invalid member row, dead webhook, unsafe URL) is recorded on its own
 * subscription and never prevents the others from being delivered. A global
 * D1/DO failure still rejects, so the queue message retries.
 */
export async function fanOutEvent(
  deps: FanOutDeps,
  input: { orgId: string; requestId: string; row: OutboxEventRow }
): Promise<FanOutOutcome> {
  const outcome: FanOutOutcome = {
    delivered: 0,
    alreadyDelivered: 0,
    failed: 0,
    retryNeeded: false,
    prunedSubscriptions: 0,
  };
  let stub: ReturnType<typeof getTenantEventsStub>;
  try {
    stub = getTenantEventsStub(deps.tenantEventsNamespace, {
      orgId: input.orgId,
    });
  } catch (error) {
    // Missing binding is a permanent config error (consumer acks), not a retry.
    throw new DatabaseConfigurationError(
      error instanceof Error ? error.message : "TENANT_EVENTS binding is not configured."
    );
  }
  // Listing prunes subscriptions whose TTL has passed.
  const subscriptions = await stub.listSubscriptionsForName(input.row.eventType);
  if (subscriptions.length === 0) {
    return outcome;
  }

  const baseOccurrence = outboxRowToOccurrence(input.row);
  const prunedUsers = new Set<string>();
  const memberLookups = new Map<string, Promise<CompanyMemberLookupStatus>>();
  const memberStatusFor = (userId: string): Promise<CompanyMemberLookupStatus> => {
    let pending = memberLookups.get(userId);
    if (!pending) {
      pending = lookupCompanyMemberStatus(
        deps.db,
        userId,
        input.orgId,
        input.requestId
      );
      memberLookups.set(userId, pending);
    }
    return pending;
  };

  const handleSubscription = async (
    subscription: EventSubscriptionRecord
  ): Promise<void> => {
    if (
      subscription.refreshBefore !== null &&
      subscription.refreshBefore <= new Date().toISOString()
    ) {
      return; // expired between listing and delivery
    }
    if (prunedUsers.has(subscription.userId)) {
      return;
    }

    const status = await memberStatusFor(subscription.userId);
    if (status.kind === "invalid_config") {
      // One bad member row must not abort the company's other subscribers.
      await stub.recordDeliveryFailure(
        subscription.subscriptionId,
        "membership_unavailable"
      );
      outcome.retryNeeded = true;
      outcome.failed += 1;
      return;
    }
    if (status.kind === "not_member") {
      logBackgroundAudit({
        orgId: input.orgId,
        userId: subscription.userId,
        action: "webhook_delivery",
        outcome: "refused",
        reason: "subscriber_removed",
        requestId: input.requestId,
      });
      outcome.prunedSubscriptions += await stub.pruneSubscriptionsForUser(
        subscription.userId
      );
      prunedUsers.add(subscription.userId);
      return;
    }

    const projected = projectEventForTenant(baseOccurrence, status.tenant);
    if (projected === null) {
      logBackgroundAudit({
        orgId: input.orgId,
        userId: subscription.userId,
        action: "webhook_delivery",
        outcome: "refused",
        reason: "role_demoted",
        requestId: input.requestId,
      });
      await stub.recordDeliveryFailure(
        subscription.subscriptionId,
        "role_unauthorized"
      );
      outcome.failed += 1;
      return;
    }

    const claim = await stub.claimDelivery(input.row.eventId, subscription.subscriptionId);
    if (claim.state === "delivered") {
      outcome.alreadyDelivered += 1;
      return;
    }

    if (claim.state === "busy") {
      outcome.retryNeeded = true;
      return;
    }
    try {
      const subscriberBody = JSON.stringify(projected);
      const attempt = await deliverWithRetries({
        subscription,
        initialBody: subscriberBody,
        webhookId: await canonicalArgsHash([input.orgId, input.row.eventId, subscription.subscriptionId]),
        revalidateBeforeRetry: async () => {
          if (
            subscription.refreshBefore !== null &&
            subscription.refreshBefore <= new Date().toISOString()
          ) {
            return { ok: false, category: "subscription_expired" };
          }
          let freshStatus: CompanyMemberLookupStatus;
          try {
            freshStatus = await lookupCompanyMemberStatus(
              deps.db,
              subscription.userId,
              input.orgId,
              input.requestId
            );
          } catch {
            return { ok: false, category: "membership_unavailable" };
          }
          if (freshStatus.kind === "invalid_config") {
            return { ok: false, category: "membership_unavailable" };
          }
          if (freshStatus.kind === "not_member") {
            logBackgroundAudit({
              orgId: input.orgId,
              userId: subscription.userId,
              action: "webhook_delivery",
              outcome: "refused",
              reason: "subscriber_removed",
              requestId: input.requestId,
            });
            outcome.prunedSubscriptions += await stub.pruneSubscriptionsForUser(
              subscription.userId
            );
            prunedUsers.add(subscription.userId);
            return {
              ok: false,
              category: "subscriber_removed",
              alreadyPruned: true,
            };
          }
          const freshProjected = projectEventForTenant(
            baseOccurrence,
            freshStatus.tenant
          );
          if (freshProjected === null) {
            logBackgroundAudit({
              orgId: input.orgId,
              userId: subscription.userId,
              action: "webhook_delivery",
              outcome: "refused",
              reason: "role_demoted",
              requestId: input.requestId,
            });
            return { ok: false, category: "role_unauthorized" };
          }
          return { ok: true, body: JSON.stringify(freshProjected) };
        },
        resolveDns: deps.resolveDns,
        fetchFn: deps.fetchFn,
      });
      if (attempt.ok) {
        await stub.recordDelivery(input.row.eventId, subscription.subscriptionId);
        await stub.recordDeliverySuccess(subscription.subscriptionId);
        outcome.delivered += 1;
      } else if (!attempt.alreadyPruned) {
        if (attempt.retryable || attempt.category === "membership_unavailable") outcome.retryNeeded = true;
        await stub.recordDeliveryFailure(subscription.subscriptionId, attempt.category);
        outcome.failed += 1;
      }
    } finally {
      await stub.releaseDelivery(input.row.eventId, subscription.subscriptionId, claim.token);
    }
  };

  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      const subscription = subscriptions[index];
      if (!subscription) return;
      await handleSubscription(subscription);
    }
  };
  const settled = await Promise.allSettled(
    Array.from(
      { length: Math.min(FAN_OUT_CONCURRENCY, subscriptions.length) },
      () => worker()
    )
  );
  const rejected = settled.find(
    (entry): entry is PromiseRejectedResult => entry.status === "rejected"
  );
  if (rejected) {
    throw rejected.reason;
  }

  if (outcome.prunedSubscriptions > 0 || outcome.failed > 0) {
    logTenantError(
      "Events fan-out finished with drops/failures:",
      {
        orgId: input.orgId,
        userId: "system",
        requestId: input.requestId,
      },
      new Error(
        `delivered=${outcome.delivered} failed=${outcome.failed} pruned=${outcome.prunedSubscriptions}`
      )
    );
  }
  return outcome;
}
