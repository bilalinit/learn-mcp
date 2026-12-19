import { processDailyMessage } from "../scheduled/daily-reconciler";
import { queueNames } from "../deployment";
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
import { inQueueSpan } from "../observability/trace";
import { type TenantDatabaseBindings } from "../db/router";
import { classifyQueueError } from "../queues/types";
import { fanOutEvent, type FanOutDeps } from "./delivery";
import {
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
  msg: Pick<Message<unknown>, "ack" | "retry">,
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

    const hyperdrive = bindings.HYPERDRIVE;
    const row = await forTenant(hyperdrive, envelope.orgId, (client) =>
      getOutboxEventBySeq(client, envelope.orgId, eventSeq)
    );
    if (row?.publishedAt) {
      msg.ack();
      return;
    }
    if (!row) {
      // A seq that is not this company's event (or was pruned): nothing to do,
      // and retrying can never change that.
      console.error("Discarding an event queue hint for a missing outbox row.");
      msg.ack();
      return;
    }

    const outcome = await fanOutEvent(
      {
        db: envArg.DB,
        tenantEventsNamespace: envArg.TENANT_EVENTS,
        ...fanOutOverrides,
      },
      { orgId: envelope.orgId, requestId: envelope.requestId, row }
    );

    if (outcome.retryNeeded) {
      msg.retry();
      return;
    }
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
    if (classifyQueueError(error) === "permanent") {
      msg.ack();
      return;
    }
    msg.retry();
  }
}

async function handleDlqMessage(
  msg: Pick<Message<unknown>, "ack" | "retry">,
  payload: EventQueueMessage,
  envArg: AuthEnv,
  bindings: TenantDatabaseBindings
): Promise<void> {
  const { eventSeq, tenantEnvelope: envelope } = payload;
  try {
    const routingStatus = await lookupTenantRoutingStatusInDb(envArg.DB, envelope.orgId);
    if (routingStatus.kind === "ok") {
      const hyperdrive = bindings.HYPERDRIVE;
      // The event stays in the outbox log for poll/list_audit_and_events; the DLQ
      // only records that webhook fan-out gave up after retries.
      await forTenant(hyperdrive, envelope.orgId, (client) =>
        client.query(`UPDATE public.workflow_dispatch_state SET status='failed',updated_at=now()
          WHERE org_id=$1 AND workflow_type='event_hint' AND entity_id=$2`, [envelope.orgId,String(eventSeq)])
      );
    }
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
 * Process the current Worker's events queue and its
 * dead-letter queue. Routed from `src/index.ts` by `batch.queue`.
 */
export async function handleEventsQueueBatch(
  batch: MessageBatch<unknown>,
  envArg: AuthEnv,
  fanOutOverrides: Pick<FanOutDeps, "resolveDns" | "fetchFn"> = {}
): Promise<void> {
  const bindings: TenantDatabaseBindings = {
    HYPERDRIVE: envArg.HYPERDRIVE,
  };
  const isDlq = batch.queue === queueNames(envArg.WORKER_NAME).eventsDlq;

  for (const msg of batch.messages) {
    if (await processDailyMessage(envArg,msg,isDlq)) continue;
    const payload = parseEventMessage(msg.body);
    if (!payload) {
      console.error("Discarding malformed event queue message.");
      msg.ack();
      continue;
    }
    await inQueueSpan(
      isDlq ? "queue.events.dead_letter" : "queue.events.consume",
      payload.tenantEnvelope,
      msg,
      (settlement) => isDlq
        ? handleDlqMessage(settlement, payload, envArg, bindings)
        : handleMainMessage(settlement, payload, envArg, bindings, fanOutOverrides)
    );
  }
}
