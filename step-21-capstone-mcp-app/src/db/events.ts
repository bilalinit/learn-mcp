import type { Client } from "pg";
import { validateTenantSegment } from "../auth/tenant";
import {
  EVENT_PAYLOAD_SCHEMAS,
  encodeEventCursor,
  type EventDataByName,
  type EventName,
  type EventOccurrence,
} from "../events/payloads";
import { toFiniteInt } from "./format";

/**
 * Transactional outbox for Stockroom Inventory MCP Events.
 *
 * Every function runs inside the caller's existing `forSharedTenant` transaction
 * (with `app.org_id` already set): event rows are written in the same transaction
 * as the business change, so a rollback never emits an event and a commit never
 * loses one.
 */

export interface OutboxEventRow {
  seq: number;
  eventId: string;
  eventType: EventName;
  payload: Record<string, unknown>;
  createdAt: string;
  publishedAt: string | null;
}

interface OutboxDbRow {
  seq: number | string;
  event_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: Date | string;
  published_at: Date | string | null;
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapOutboxRow(row: OutboxDbRow): OutboxEventRow {
  return {
    seq: toFiniteInt(row.seq, "seq"),
    eventId: String(row.event_id),
    eventType: row.event_type as EventName,
    payload: row.payload,
    createdAt: toIsoTimestamp(row.created_at),
    publishedAt: row.published_at ? toIsoTimestamp(row.published_at) : null,
  };
}

/** Serialize one outbox row into the ext-events occurrence envelope. */
export function outboxRowToOccurrence(row: OutboxEventRow): EventOccurrence {
  return {
    eventId: row.eventId,
    name: row.eventType,
    timestamp: row.createdAt,
    data: row.payload as EventOccurrence["data"],
    cursor: encodeEventCursor(row.seq),
  };
}

/**
 * Append one validated inventory or purchasing event to `public.event_outbox`
 * inside the active RLS transaction.
 */
export async function appendInventoryOutboxEvent<N extends EventName>(
  client: Client,
  orgId: string,
  eventType: N,
  subjectId: string,
  payload: EventDataByName[N]
): Promise<number | null> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const schema = EVENT_PAYLOAD_SCHEMAS[eventType];
  const validated = schema.safeParse(payload);
  if (!validated.success) {
    console.error(`Skipping ${eventType} outbox row: payload failed validation.`);
    return null;
  }

  const res = await client.query<{ seq: number | string }>(
    `INSERT INTO public.event_outbox (
       org_id, event_type, subject_id, payload
     ) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING seq`,
    [safeOrgId, eventType, subjectId, JSON.stringify(validated.data)]
  );
  const row = res.rows[0];
  return row ? toFiniteInt(row.seq, "seq") : null;
}

/** Current highest `seq` for a company (optionally filtered by event type), or 0 when empty. */
export async function getMaxEventSeq(
  client: Client,
  orgId: string,
  name?: EventName
): Promise<number> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const res = await client.query<{ max_seq: number | string | null }>(
    `SELECT MAX(seq) AS max_seq
     FROM public.event_outbox
     WHERE org_id = $1
       AND ($2::text IS NULL OR event_type = $2)`,
    [safeOrgId, name ?? null]
  );
  const value = res.rows[0]?.max_seq;
  return value === null || value === undefined
    ? 0
    : toFiniteInt(value, "max_seq");
}

/**
 * Oldest `seq` for a company and event type created within `maxAgeMs`.
 */
export async function getOldestSeqWithinAge(
  client: Client,
  orgId: string,
  name: EventName,
  maxAgeMs: number
): Promise<number | null> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const res = await client.query<{ min_seq: number | string | null }>(
    `SELECT MIN(seq) AS min_seq
     FROM public.event_outbox
     WHERE org_id = $1
       AND event_type = $2
       AND created_at >= to_timestamp($3::double precision / 1000.0)`,
    [safeOrgId, name, Date.now() - maxAgeMs]
  );
  const value = res.rows[0]?.min_seq;
  return value === null || value === undefined
    ? null
    : toFiniteInt(value, "min_seq");
}

/** Poll page: events of one type strictly after `afterSeq`, oldest first. */
export async function pollOutboxEvents(
  client: Client,
  orgId: string,
  input: { name: EventName; afterSeq: number; limit: number }
): Promise<OutboxEventRow[]> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const res = await client.query<OutboxDbRow>(
    `SELECT seq, event_id, event_type, payload, created_at, published_at
     FROM public.event_outbox
     WHERE org_id = $1 AND event_type = $2 AND seq > $3
     ORDER BY seq ASC
     LIMIT $4`,
    [safeOrgId, input.name, input.afterSeq, input.limit]
  );
  return res.rows.map(mapOutboxRow);
}

/** Recent-events page for the fallback tool: newest first, keyset by seq. */
export async function listRecentOutboxEvents(
  client: Client,
  orgId: string,
  input: {
    name?: EventName;
    beforeSeq?: number;
    limit: number;
  }
): Promise<OutboxEventRow[]> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const res = await client.query<OutboxDbRow>(
    `SELECT seq, event_id, event_type, payload, created_at, published_at
     FROM public.event_outbox
     WHERE org_id = $1
       AND ($2::text IS NULL OR event_type = $2)
       AND ($3::bigint IS NULL OR seq < $3)
     ORDER BY seq DESC
     LIMIT $4`,
    [safeOrgId, input.name ?? null, input.beforeSeq ?? null, input.limit]
  );
  return res.rows.map(mapOutboxRow);
}

/** One event by seq for webhook fan-out; null when it is not this company's. */
export async function getOutboxEventBySeq(
  client: Client,
  orgId: string,
  seq: number
): Promise<OutboxEventRow | null> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const res = await client.query<OutboxDbRow>(
    `SELECT seq, event_id, event_type, payload, created_at, published_at
     FROM public.event_outbox
     WHERE org_id = $1 AND seq = $2
     LIMIT 1`,
    [safeOrgId, seq]
  );
  const row = res.rows[0];
  return row ? mapOutboxRow(row) : null;
}

/** Mark an event published (queue fan-out attempted). True when newly marked. */
export async function markEventPublished(
  client: Client,
  orgId: string,
  seq: number
): Promise<boolean> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const res = await client.query<{ seq: number | string }>(
    `UPDATE public.event_outbox
     SET published_at = now()
     WHERE org_id = $1 AND seq = $2 AND published_at IS NULL
     RETURNING seq`,
    [safeOrgId, seq]
  );
  return res.rows.length > 0;
}
