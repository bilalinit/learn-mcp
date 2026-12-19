import { forSharedTenant, type TenantDatabaseBindings } from "../db/router";
import { createTenantEnvelope, type TenantContext } from "../auth/tenant";
import { inSpan } from "../observability/trace";
import { logTenantError } from "../db/redact";
import { logBackgroundAudit } from "../security/audit";
import type { EventQueueMessage } from "./types";

/**
 * Best-effort post-commit publish of outbox seqs to the events queue.
 *
 * This runs AFTER the Neon transaction commits, so a queue failure can never
 * roll back the order. It only delays webhook fan-out (the event remains in
 * the outbox for poll/`list_audit_and_events` readers). Failures are logged with
 * the tenant envelope and swallowed by design.
 */
export async function publishEventSeqs(
  queue: Queue | undefined,
  tenant: TenantContext,
  eventSeqs: readonly number[] | undefined
): Promise<number[]> {
  if (!eventSeqs || eventSeqs.length === 0) {
    return [];
  }
  if (!queue) {
    logTenantError(
      "EVENTS_QUEUE binding is not configured; outbox events stay poll-only.",
      tenant,
      new Error("Missing EVENTS_QUEUE binding")
    );
    return [];
  }
  const sent: number[] = [];
  for (const eventSeq of eventSeqs) {
    const message: EventQueueMessage = {
      version: 1,
      eventSeq,
      tenantEnvelope: createTenantEnvelope(tenant),
    };
    try {
      await inSpan("queue.events.send", message.tenantEnvelope, () => queue.send(message));
      sent.push(eventSeq);
    } catch (error) {
      logTenantError(
        `Failed to publish outbox seq ${eventSeq} to the events queue:`,
        tenant,
        error
      );
    }
  }
  if (sent.length > 0) {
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

export const EVENT_HINT_PAGE_SIZE = 10;

export async function flushEventHints(bindings: TenantDatabaseBindings, tenant: TenantContext) {
  if (!bindings.EVENTS_QUEUE) return { selected: 0, claimed: 0, queued: 0, failed: 0 };
  const seqs = await forSharedTenant(bindings, tenant, async client => {
    const rows = await client.query<{seq:string}>(`WITH page AS (
      SELECT e.seq FROM public.event_outbox e
      LEFT JOIN public.workflow_dispatch_state d ON d.org_id=e.org_id
        AND d.workflow_type='event_hint' AND d.entity_id=e.seq::text
      WHERE e.org_id=$1 AND e.published_at IS NULL
        AND (d.updated_at IS NULL OR d.updated_at < now() - interval '10 minutes')
      ORDER BY d.updated_at NULLS FIRST, e.seq LIMIT ${EVENT_HINT_PAGE_SIZE} FOR UPDATE OF e SKIP LOCKED
    ) INSERT INTO public.workflow_dispatch_state (org_id,workflow_type,entity_id,status)
      SELECT $1,'event_hint',seq::text,'pending_start' FROM page
      ON CONFLICT (org_id,workflow_type,entity_id) DO UPDATE SET status='pending_start',updated_at=now()
      RETURNING entity_id AS seq`, [tenant.orgId]);
    return rows.rows.map(row => Number(row.seq));
  });
  const sent = await publishEventSeqs(bindings.EVENTS_QUEUE,tenant,seqs);
  if (sent.length) {
    await forSharedTenant(bindings,tenant,client => client.query(`UPDATE public.workflow_dispatch_state
      SET status='started',updated_at=now() WHERE org_id=$1 AND workflow_type='event_hint'
      AND entity_id=ANY($2::text[]) AND status='pending_start'`,[tenant.orgId,sent.map(String)]));
  }
  // The single INSERT ... RETURNING claims every selected row or rolls back.
  return { selected: seqs.length, claimed: seqs.length, queued: sent.length, failed: seqs.length - sent.length };
}
