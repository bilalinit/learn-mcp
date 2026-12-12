import { createTenantEnvelope, type TenantContext } from "../auth/tenant";
import { inSpan } from "../observability/trace";
import { logTenantError } from "../db/redact";
import { logBackgroundAudit } from "../security/audit";
import type { EventQueueMessage } from "./types";

/**
 * Best-effort post-commit publish of outbox seqs to the events queue.
 *
 * This runs AFTER the Neon transaction commits, so a queue failure can never
 * roll back the order â€” it only delays webhook fan-out (the event remains in
 * the outbox for poll/`list_recent_events` readers). Failures are logged with
 * the tenant envelope and swallowed by design.
 */
export async function publishEventSeqs(
  queue: Queue | undefined,
  tenant: TenantContext,
  eventSeqs: readonly number[] | undefined
): Promise<number> {
  if (!eventSeqs || eventSeqs.length === 0) {
    return 0;
  }
  if (!queue) {
    logTenantError(
      "EVENTS_QUEUE binding is not configured; outbox events stay poll-only.",
      tenant,
      new Error("Missing EVENTS_QUEUE binding")
    );
    return 0;
  }
  let sent = 0;
  for (const eventSeq of eventSeqs) {
    const message: EventQueueMessage = {
      version: 1,
      eventSeq,
      tenantEnvelope: createTenantEnvelope(tenant),
    };
    try {
      await inSpan("queue.events.send", message.tenantEnvelope, () => queue.send(message));
      sent += 1;
    } catch (error) {
      logTenantError(
        `Failed to publish outbox seq ${eventSeq} to the events queue:`,
        tenant,
        error
      );
    }
  }
  if (sent > 0) {
    // No-person service action: forwards committed outbox seqs only — it
    // holds no user token and writes no business data (the consumer
    // re-checks authority per subscriber before any webhook is sent).
    logBackgroundAudit({
      orgId: tenant.orgId,
      service: "outbox_publisher",
      action: "event_publish",
      outcome: "ok",
      requestId: tenant.requestId,
    });
  }
  return sent;
}
