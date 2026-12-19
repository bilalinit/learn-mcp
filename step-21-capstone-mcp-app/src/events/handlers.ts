import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { lookupCompanyMemberContext } from "../auth/auth";
import { canReceiveEvent } from "../auth/permissions";
import type { TenantContext } from "../auth/tenant";
import { assertTokenScopes } from "../security/scopes";
import {
  getMaxEventSeq,
  getOldestSeqWithinAge,
  outboxRowToOccurrence,
  pollOutboxEvents,
} from "../db/events";
import { logTenantError } from "../db/redact";
import { forSharedTenant, type TenantDatabaseBindings } from "../db/router";
import {
  getTenantEventsStub,
  MAX_SUBSCRIPTIONS_PER_COMPANY,
  type TenantEvents,
} from "../do/company-events";
import type { UserState } from "../do/user-state";
import { enforceWriteRateLimit } from "../tools/errors";
import {
  decodeEventCursor,
  encodeEventCursor,
  eventNameSchema,
  projectEventForTenant,
  type EventName,
  type EventOccurrence,
} from "./payloads";
import {
  EVENT_CALLBACK_ENDPOINT_ERROR,
  EVENT_MAX_AGE_MS_CAP,
  EVENT_NOT_FOUND_ERROR,
  EVENT_RESOURCE_EXHAUSTED_ERROR,
  EVENT_SUBSCRIPTION_MAX_TTL_MS,
  EVENT_SUBSCRIPTION_NOT_FOUND_MESSAGE,
  EVENT_SUBSCRIPTION_TTL_MS,
  EVENT_UNSUPPORTED_DELIVERY_MODE_ERROR,
  EVENTS_DEFAULT_POLL_EVENTS,
  EVENTS_MAX_POLL_EVENTS,
  EVENTS_POLL_INTERVAL_MS,
  EVENT_TYPE_DESCRIPTORS,
  deriveSubscriptionId,
  eventsListParamsSchema,
  eventsPollParamsSchema,
  eventsSubscribeParamsSchema,
  eventsUnsubscribeParamsSchema,
} from "./protocol";
import {
  WebhookUrlError,
  WEBHOOK_URL_REJECTED_MESSAGE,
  isValidWebhookSecret,
  validateWebhookUrl,
  verifyWebhookEndpoint,
} from "./webhook";

export interface EventsDeps {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  tenantEventsNamespace: DurableObjectNamespace<TenantEvents> | undefined;
  userStateNamespace: DurableObjectNamespace<UserState> | undefined;
  tenant: TenantContext;
  /** Verified token scopes captured per request in `createServer` (M2). */
  scopes?: readonly string[];
}

/**
 * L1: uniform live tenant check — re-resolve membership in D1 here like
 * every tool handler does, instead of trusting the guard's earlier lookup.
 * Webhook fan-out additionally re-checks each subscriber at delivery time.
 */
async function requireLiveTenant(deps: EventsDeps): Promise<TenantContext> {
  let live: TenantContext | null;
  try {
    live = await lookupCompanyMemberContext(
      deps.db,
      deps.tenant.userId,
      deps.tenant.orgId,
      deps.tenant.requestId
    );
  } catch (error) {
    logTenantError(
      "Failed to verify membership for an events request:",
      deps.tenant,
      error
    );
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Temporary database error while verifying company membership. Retry in a moment."
    );
  }
  if (!live) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "You are not an active member of this company."
    );
  }
  return live;
}

function tenantEventsStubFor(deps: EventsDeps, live: TenantContext) {
  try {
    return getTenantEventsStub(deps.tenantEventsNamespace, live);
  } catch (error) {
    logTenantError("TENANT_EVENTS binding is not configured:", live, error);
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Event subscriptions are not configured on this server."
    );
  }
}

function decodeCursorOrThrow(cursor: string | null | undefined): number | null {
  if (cursor === null || cursor === undefined) return null;
  const seq = decodeEventCursor(cursor);
  if (seq === null) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor.");
  }
  return seq;
}

/** Unknown event names are Not Found (-32023), not a generic params error. */
function requireEventName(raw: string): EventName {
  const parsed = eventNameSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProtocolError(
      EVENT_NOT_FOUND_ERROR,
      `Unknown event "${raw}".`,
      { kind: "event" }
    );
  }
  return parsed.data;
}

function requireWebhookDeliveryMode(mode: string | undefined): void {
  if (mode !== undefined && mode !== "webhook") {
    throw new ProtocolError(
      EVENT_UNSUPPORTED_DELIVERY_MODE_ERROR,
      `Delivery mode "${mode}" is not supported. This server delivers events by webhook, and clients can poll.`,
      { mode }
    );
  }
}

/**
 * SEP-2243: the `Mcp-Name` header must mirror the event name on events/poll,
 * events/subscribe and events/unsubscribe, so intermediaries can route without
 * parsing the body. Missing and mismatched are both HTTP-level header errors
 * (-32020).
 */
function requireMcpName(
  ctx: { http?: { req?: Request } } | undefined,
  expected: string
): void {
  const actual = ctx?.http?.req?.headers.get("mcp-name")?.trim();
  if (actual === expected) return;
  throw new ProtocolError(
    -32020,
    actual === undefined
      ? `Missing Mcp-Name header: expected "${expected}".`
      : `Mcp-Name header "${actual}" does not match the requested event "${expected}".`
  );
}

async function internalError(
  live: TenantContext,
  context: string,
  error: unknown
): Promise<never> {
  logTenantError(`${context}:`, live, error);
  throw new ProtocolError(
    ProtocolErrorCode.InternalError,
    "Temporary database error while handling the events request. Retry in a moment."
  );
}

/**
 * Register the Events extension methods (`events/list`, `events/poll`,
 * `events/subscribe`, `events/unsubscribe`) as generic MCP request handlers,
 * mirroring Step 14's Tasks registration. The extension itself is advertised
 * by the server capabilities in server.ts.
 */
export function registerEventsExtension(server: McpServer, deps: EventsDeps): void {
  server.server.setRequestHandler(
    "events/list",
    { params: eventsListParamsSchema },
    async () => {
      assertTokenScopes(deps.scopes, ["tools:read"], "events/list");
      const live = await requireLiveTenant(deps);
      return {
        resultType: "complete",
        events: EVENT_TYPE_DESCRIPTORS.filter((descriptor) =>
          canReceiveEvent(live, descriptor.name)
        ),
      };
    }
  );

  server.server.setRequestHandler(
    "events/poll",
    { params: eventsPollParamsSchema },
    async (params, ctx) => {
      assertTokenScopes(deps.scopes, ["tools:read"], "events/poll");
      const live = await requireLiveTenant(deps);
      requireMcpName(ctx, params.name);
      const name = requireEventName(params.name);
      if (!canReceiveEvent(live, name)) {
        throw new ProtocolError(
          -32000,
          `Forbidden: role "${live.businessRole}" is not permitted to poll "${name}".`
        );
      }
      const cursorSeq = decodeCursorOrThrow(params.cursor);
      const limit = Math.min(
        params.maxEvents ?? EVENTS_DEFAULT_POLL_EVENTS,
        EVENTS_MAX_POLL_EVENTS
      );
      const maxAgeMs =
        params.maxAgeMs === undefined
          ? undefined
          : Math.min(params.maxAgeMs, EVENT_MAX_AGE_MS_CAP);
      try {
        return await forSharedTenant(deps.bindings, live, async (client) => {
          const maxSeq = await getMaxEventSeq(client, live.orgId, name);
          // null cursor means "start from now" (spec); maxAgeMs is ignored then.
          let startSeq = cursorSeq ?? maxSeq;
          let truncated = false;
          if (cursorSeq !== null && maxAgeMs !== undefined) {
            const oldest = await getOldestSeqWithinAge(
              client,
              live.orgId,
              name,
              maxAgeMs
            );
            if (oldest === null) {
              if (cursorSeq < maxSeq) truncated = true;
              startSeq = maxSeq;
            } else if (cursorSeq < oldest - 1) {
              truncated = true;
              startSeq = oldest - 1;
            }
          }
          const rows = await pollOutboxEvents(client, live.orgId, {
            name,
            afterSeq: startSeq,
            limit: limit + 1,
          });
          const hasMore = rows.length > limit;
          const page = hasMore ? rows.slice(0, limit) : rows;
          const lastSeq = page[page.length - 1]?.seq ?? maxSeq;
          return {
            resultType: "complete",
            events: page
              .map((row) => projectEventForTenant(outboxRowToOccurrence(row), live))
              .filter((occ): occ is EventOccurrence => occ !== null),
            cursor: encodeEventCursor(lastSeq),
            truncated,
            hasMore,
            nextPollMs: hasMore ? 0 : EVENTS_POLL_INTERVAL_MS,
          };
        });
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        return internalError(live, "Failed to poll events", error);
      }
    }
  );

  server.server.setRequestHandler(
    "events/subscribe",
    { params: eventsSubscribeParamsSchema },
    async (params, ctx) => {
      assertTokenScopes(deps.scopes, ["tools:write"], "events/subscribe");
      const live = await requireLiveTenant(deps);
      requireMcpName(ctx, params.name);
      const name = requireEventName(params.name);
      if (!canReceiveEvent(live, name)) {
        throw new ProtocolError(
          -32000,
          `Forbidden: role "${live.businessRole}" is not permitted to subscribe to "${name}".`
        );
      }
      const { url, secret } = params.delivery;
      requireWebhookDeliveryMode(params.delivery.mode);

      if (!isValidWebhookSecret(secret)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Webhook secret must be a whsec_ Standard Webhooks secret whose base64 body decodes to 24-64 bytes."
        );
      }

      // Writing a subscription is a write action: same per-user quota as tools.
      const rate = await enforceWriteRateLimit(deps.userStateNamespace, live);
      if (!rate.ok) {
        const text =
          rate.result.content[0]?.type === "text"
            ? rate.result.content[0].text
            : "Write rate limit reached.";
        throw new ProtocolError(EVENT_RESOURCE_EXHAUSTED_ERROR, text, {
          reason: "rate_limit",
        });
      }

      try {
        await validateWebhookUrl(url);
      } catch (error) {
        if (error instanceof WebhookUrlError) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            WEBHOOK_URL_REJECTED_MESSAGE
          );
        }
        return internalError(live, "Failed to validate webhook URL", error);
      }

      const subscriptionId = await deriveSubscriptionId({
        orgId: live.orgId,
        userId: live.userId,
        name,
        url,
      });
      const stub = tenantEventsStubFor(deps, live);

      // Check the per-company cap before the outbound verification POST.
      const cap = await stub.canAddSubscription(subscriptionId);
      if (!cap.ok) {
        throw new ProtocolError(
          EVENT_RESOURCE_EXHAUSTED_ERROR,
          `This company already has the maximum number of event subscriptions (${cap.limit}).`,
          { limit: cap.limit }
        );
      }

      // A refresh of an already-verified endpoint does not POST again.
      if (!(await stub.isWebhookVerified(live.userId, url))) {
        const verified = await verifyWebhookEndpoint({
          url,
          secret,
          subscriptionId,
        });
        if (!verified.ok) {
          throw new ProtocolError(
            EVENT_CALLBACK_ENDPOINT_ERROR,
            "Webhook endpoint verification failed.",
            { category: "challenge_failed", reason: verified.reason }
          );
        }
        await stub.recordWebhookVerified(live.userId, url);
      }

      const ttlMs =
        params.ttlMs === null
          ? null
          : Math.min(
              params.ttlMs ?? EVENT_SUBSCRIPTION_TTL_MS,
              EVENT_SUBSCRIPTION_MAX_TTL_MS
            );
      const refreshBefore =
        ttlMs === null ? null : new Date(Date.now() + ttlMs).toISOString();
      const stored = await stub.upsertSubscription({
        subscriptionId,
        userId: live.userId,
        name,
        url,
        secret,
        refreshBefore,
      });
      if (!stored.ok) {
        throw new ProtocolError(EVENT_RESOURCE_EXHAUSTED_ERROR, stored.message, {
          limit: MAX_SUBSCRIPTIONS_PER_COMPANY,
        });
      }

      const cursorSeq = decodeCursorOrThrow(params.cursor);
      let cursor: string;
      if (cursorSeq !== null) {
        cursor = encodeEventCursor(cursorSeq);
      } else {
        try {
          const maxSeq = await forSharedTenant(deps.bindings, live, (client) =>
            getMaxEventSeq(client, live.orgId)
          );
          cursor = encodeEventCursor(maxSeq);
        } catch (error) {
          return internalError(live, "Failed to resolve events cursor", error);
        }
      }

      return {
        resultType: "complete",
        id: subscriptionId,
        refreshBefore: stored.record.refreshBefore,
        cursor,
        truncated: false,
        deliveryStatus: {
          active: stored.record.deliveryStatus === "active",
          lastDeliveryAt: stored.record.lastDeliveryAt,
          lastError: stored.record.lastError,
        },
      };
    }
  );

  server.server.setRequestHandler(
    "events/unsubscribe",
    { params: eventsUnsubscribeParamsSchema },
    async (params, ctx) => {
      assertTokenScopes(deps.scopes, ["tools:write"], "events/unsubscribe");
      const live = await requireLiveTenant(deps);
      requireMcpName(ctx, params.name);
      const name = requireEventName(params.name);
      requireWebhookDeliveryMode(params.delivery.mode);
      const subscriptionId = await deriveSubscriptionId({
        orgId: live.orgId,
        userId: live.userId,
        name,
        url: params.delivery.url,
      });
      const stub = tenantEventsStubFor(deps, live);
      const removed = await stub.removeOwnSubscription(subscriptionId, live.userId);
      if (!removed) {
        // Foreign and missing ids are indistinguishable by design.
        throw new ProtocolError(
          EVENT_NOT_FOUND_ERROR,
          EVENT_SUBSCRIPTION_NOT_FOUND_MESSAGE,
          { kind: "subscription" }
        );
      }
      return { resultType: "complete" };
    }
  );
}
