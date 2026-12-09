import { createTenantEnvelope, type TenantContext } from "../auth/tenant";
import { logTenantError } from "../db/redact";
import type { EventQueueMessage } from "./types";

/**
 * Best-effort post-commit publish of outbox seqs to the events queue.
 *
 * This runs AFTER the Neon transaction commits, so a queue failure can never
 * roll back the order — it only delays webhook fan-out (the event remains in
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
      await queue.send(message);
      sent += 1;
    } catch (error) {
      logTenantError(
        `Failed to publish outbox seq ${eventSeq} to the events queue:`,
        tenant,
        error
      );
    }
  }
  return sent;
}
