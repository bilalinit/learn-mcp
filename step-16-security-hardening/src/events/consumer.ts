import {
  type AuthEnv,
  lookupTenantRoutingStatusInDb,
} from "../auth/auth";
import { validateTenantSegment } from "../auth/tenant";
import { DatabaseConfigurationError, forTenant } from "../db/client";
import {
  getOutboxEventBySeq,
  markEventPublished,
} from "../db/events";
import { logTenantError } from "../db/redact";
import { logBackgroundAudit } from "../security/audit";
import { resolveTenantHyperdrive, type TenantDatabaseBindings } from "../db/router";
import { classifyQueueError } from "../queues/types";
import { fanOutEvent, type FanOutDeps } from "./delivery";
import {
  EVENTS_DLQ_NAME,
  eventQueueMessageSchema,
  type EventQueueMessage,
} from "./types";

function parseEventMessage(rawBody: unknown): EventQueueMessage | null {
  const parsed = eventQueueMessageSchema.safeParse(rawBody);
  if (!parsed.success) {
    return null;
  }
  const data = parsed.data;
  try {
    validateTenantSegment("orgId", data.tenantEnvelope.orgId);
    validateTenantSegment("userId", data.tenantEnvelope.userId);
    validateTenantSegment("requestId", data.tenantEnvelope.requestId);
  } catch {
    return null;
  }
  return data;
}

async function handleMainMessage(
  msg: Message<unknown>,
  payload: EventQueueMessage,
  envArg: AuthEnv,
  bindings: TenantDatabaseBindings,
  fanOutOverrides: Pick<FanOutDeps, "resolveDns" | "fetchFn">
): Promise<void> {
  const { eventSeq, tenantEnvelope: envelope } = payload;
  try {
    const routingStatus = await lookupTenantRoutingStatusInDb(envArg.DB, envelope.orgId);
    if (routingStatus.kind === "invalid_config") {
      throw new DatabaseConfigurationError(routingStatus.reason);
    }
    if (routingStatus.kind === "not_found") {
      msg.ack();
      return;
    }

    const hyperdrive = resolveTenantHyperdrive(bindings, routingStatus);
    const row = await forTenant(hyperdrive, envelope.orgId, (client) =>
      getOutboxEventBySeq(client, envelope.orgId, eventSeq)
    );
    if (!row) {
      // A seq that is not this company's event (or was pruned): nothing to do,
      // and retrying can never change that.
      console.error(
        `Discarding events message for unknown seq ${eventSeq} in company "${envelope.orgId}".`
      );
      msg.ack();
      return;
    }

    await fanOutEvent(
      {
        db: envArg.DB,
        tenantEventsNamespace: envArg.TENANT_EVENTS,
        ...fanOutOverrides,
      },
      { orgId: envelope.orgId, requestId: envelope.requestId, row }
    );

    await forTenant(hyperdrive, envelope.orgId, (client) =>
      markEventPublished(client, envelope.orgId, eventSeq)
    );
    // L3: background completion audit for webhook fan-out.
    logBackgroundAudit({
      orgId: envelope.orgId,
      userId: envelope.userId,
      action: "webhook_delivery",
      outcome: "ok",
      requestId: envelope.requestId,
    });
    msg.ack();
  } catch (error) {
    logTenantError(
      "Error processing events queue message:",
      {
        orgId: envelope.orgId,
        userId: envelope.userId,
        requestId: envelope.requestId,
      },
      error
    );
    if (classifyQueueError(error) === "permanent_config") {
      msg.ack();
      return;
    }
    msg.retry();
  }
}

async function handleDlqMessage(
  msg: Message<unknown>,
  payload: EventQueueMessage,
  envArg: AuthEnv,
  bindings: TenantDatabaseBindings
): Promise<void> {
  const { eventSeq, tenantEnvelope: envelope } = payload;
  try {
    const routingStatus = await lookupTenantRoutingStatusInDb(envArg.DB, envelope.orgId);
    if (routingStatus.kind === "ok") {
      const hyperdrive = resolveTenantHyperdrive(bindings, routingStatus);
      // The event stays in the outbox log for poll/list_recent_events; the DLQ
      // only records that webhook fan-out gave up after retries.
      await forTenant(hyperdrive, envelope.orgId, (client) =>
        markEventPublished(client, envelope.orgId, eventSeq)
      );
    }
    console.error(
      `Events message dead-lettered (seq=${eventSeq}, org="${envelope.orgId}"); event remains available via events/poll and list_recent_events.`
    );
    // L3: DLQ audit — fan-out gave up; the event stays in the outbox log.
    logBackgroundAudit({
      orgId: envelope.orgId,
      userId: envelope.userId,
      action: "webhook_delivery",
      outcome: "refused",
      reason: "dead_lettered",
      requestId: envelope.requestId,
    });
    msg.ack();
  } catch (error) {
    logTenantError(
      "Error recording dead-lettered events message:",
      {
        orgId: envelope.orgId,
        userId: envelope.userId,
        requestId: envelope.requestId,
      },
      error
    );
    if (classifyQueueError(error) === "retryable") {
      msg.retry();
      return;
    }
    msg.ack();
  }
}

/**
 * Process the Step 16 events queue (`learn-mcp-step-16-events`) and its
 * dead-letter queue. Routed from `src/index.ts` by `batch.queue`.
 */
export async function handleEventsQueueBatch(
  batch: MessageBatch<unknown>,
  envArg: AuthEnv,
  fanOutOverrides: Pick<FanOutDeps, "resolveDns" | "fetchFn"> = {}
): Promise<void> {
  const bindings: TenantDatabaseBindings = {
    HYPERDRIVE: envArg.HYPERDRIVE,
    HYPERDRIVE_ENTERPRISE: envArg.HYPERDRIVE_ENTERPRISE,
  };
  const isDlq = batch.queue === EVENTS_DLQ_NAME;

  for (const msg of batch.messages) {
    const payload = parseEventMessage(msg.body);
    if (!payload) {
      console.error(
        `Discarding malformed events queue message on "${batch.queue}" (id=${msg.id}).`
      );
      msg.ack();
      continue;
    }
    if (isDlq) {
      await handleDlqMessage(msg, payload, envArg, bindings);
    } else {
      await handleMainMessage(msg, payload, envArg, bindings, fanOutOverrides);
    }
  }
}
