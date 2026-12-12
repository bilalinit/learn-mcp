import type { Client } from "pg";
import { validateTenantSegment } from "../auth/tenant";
import {
  encodeEventCursor,
  isThresholdCrossing,
  orderCreatedPayloadSchema,
  salesThresholdReachedPayloadSchema,
  thresholdMonthOf,
  type EventName,
  type EventOccurrence,
  type OrderCreatedPayload,
} from "../events/payloads";
import { roundMoney, toFiniteInt } from "./format";
import { getCompanySettingsForTenant } from "./settings";

/**
 * Transactional outbox for MCP Events (Step 19).
 *
 * Every function here runs inside the caller's existing `forTenant` transaction
 * (RLS tenant already set): event rows are written in the same transaction as
 * the order change that caused them, so a rollback can never announce an order
 * and a commit can never lose its event. The Cloudflare Queue message sent
 * after commit is only a delivery hint for webhook fan-out; `events/poll` and
 * `list_recent_events` read this table directly.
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
    data: row.payload,
    cursor: encodeEventCursor(row.seq),
  };
}

/**
 * Monthly sales total (excluding cancelled orders) for one `YYYY-MM` month,
 * read inside the active RLS transaction. `monthStart` is a `YYYY-MM-01` date.
 */
export async function getMonthlySalesTotal(
  client: Client,
  orgId: string,
  monthStart: string
): Promise<number> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const res = await client.query<{ month_total: string }>(
    `SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0)::text AS month_total
     FROM public.orders AS o
     JOIN public.order_items AS oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND o.status <> 'cancelled'
       AND o.order_date >= $2::date
       AND o.order_date < ($2::date + INTERVAL '1 month')`,
    [safeOrgId, monthStart]
  );
  return roundMoney(res.rows[0]?.month_total ?? 0, "month_total");
}

/** Month-start ISO dates (`YYYY-MM-01`) for a list of `YYYY-MM` months. */
export function monthStartOf(month: string): string {
  return `${month}-01`;
}

export interface CreatedOrderEventInput extends OrderCreatedPayload {
  /** Cancelled orders never count toward the monthly threshold total. */
  countsTowardMonthlyTotal: boolean;
}

async function appendOrderCreatedRow(
  client: Client,
  safeOrgId: string,
  payload: OrderCreatedPayload
): Promise<number | null> {
  // The payload schema caps display text; a long legacy customer name must
  // never fail the order transaction that the event merely describes. An
  // invalid row is skipped (never inserted), so the outbox only ever holds
  // bounded, schema-valid IDs and payloads.
  const validated = orderCreatedPayloadSchema.safeParse({
    ...payload,
    customerName: payload.customerName.slice(0, 200),
  });
  if (!validated.success) {
    console.error("Skipping order.created outbox row: payload failed validation.");
    return null;
  }
  const res = await client.query<{ seq: number | string }>(
    `INSERT INTO public.event_outbox (
       org_id, event_type, subject_id, payload
     ) VALUES ($1, 'order.created', $2, $3::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING seq`,
    [safeOrgId, validated.data.orderId, JSON.stringify(validated.data)]
  );
  const row = res.rows[0];
  return row ? toFiniteInt(row.seq, "seq") : null;
}

async function appendThresholdRow(
  client: Client,
  safeOrgId: string,
  payload: {
    month: string;
    monthTotal: number;
    threshold: number;
    currency: string;
    orderId: string;
  }
): Promise<number | null> {
  const validated = salesThresholdReachedPayloadSchema.safeParse(payload);
  if (!validated.success) {
    console.error("Skipping sales.threshold_reached outbox row: payload failed validation.");
    return null;
  }
  const res = await client.query<{ seq: number | string }>(
    `INSERT INTO public.event_outbox (
       org_id, event_type, subject_id, threshold_month, threshold_amount, payload
     ) VALUES ($1, 'sales.threshold_reached', $2, $3, $4, $5::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING seq`,
    [
      safeOrgId,
      validated.data.month,
      validated.data.month,
      validated.data.threshold,
      JSON.stringify(validated.data),
    ]
  );
  const row = res.rows[0];
  return row ? toFiniteInt(row.seq, "seq") : null;
}

/**
 * Append `order.created` (and, on a threshold crossing, one
 * `sales.threshold_reached`) rows for orders already inserted in this
 * transaction. `monthTotalsBefore` maps each affected `YYYY-MM` to the monthly
 * total read *before* the caller's inserts; this helper advances a running
 * total per month in input order. The partial unique indexes make duplicate
 * calls and concurrent crossings safe: the loser inserts nothing.
 *
 * Returns the outbox seqs actually inserted, for best-effort queue publishing
 * after the transaction commits.
 */
export async function appendEventsForCreatedOrders(
  client: Client,
  orgId: string,
  createdOrders: readonly CreatedOrderEventInput[],
  monthTotalsBefore: ReadonlyMap<string, number>
): Promise<number[]> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  if (createdOrders.length === 0) {
    return [];
  }

  const settings = await getCompanySettingsForTenant(client, { orgId: safeOrgId });
  const runningTotals = new Map(monthTotalsBefore);
  const insertedSeqs: number[] = [];

  for (const order of createdOrders) {
    // `countsTowardMonthlyTotal` is an internal hint for the threshold check,
    // not part of the event payload, so keep it out of the strict schema.
    const { countsTowardMonthlyTotal, ...orderPayload } = order;
    const orderSeq = await appendOrderCreatedRow(client, safeOrgId, orderPayload);
    if (orderSeq !== null) {
      insertedSeqs.push(orderSeq);
    }

    if (!countsTowardMonthlyTotal) {
      continue;
    }
    const month = thresholdMonthOf(order.orderDate);
    const beforeTotal = runningTotals.get(month) ?? 0;
    const afterTotal = roundMoney(beforeTotal + order.orderTotal, "month_total");
    runningTotals.set(month, afterTotal);

    if (
      isThresholdCrossing(beforeTotal, settings.salesThreshold, afterTotal)
    ) {
      const thresholdSeq = await appendThresholdRow(client, safeOrgId, {
        month,
        monthTotal: afterTotal,
        threshold: roundMoney(settings.salesThreshold, "threshold"),
        currency: settings.currency,
        orderId: order.orderId,
      });
      if (thresholdSeq !== null) {
        insertedSeqs.push(thresholdSeq);
      }
    }
  }

  return insertedSeqs;
}

/** Highest outbox seq for the company (optionally one event type); 0 if none. */
export async function getMaxEventSeq(
  client: Client,
  orgId: string,
  name?: EventName
): Promise<number> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const res = await client.query<{ max_seq: number | string | null }>(
    `SELECT MAX(seq) AS max_seq
     FROM public.event_outbox
     WHERE org_id = $1 AND ($2::text IS NULL OR event_type = $2)`,
    [safeOrgId, name ?? null]
  );
  const value = res.rows[0]?.max_seq;
  return value === null || value === undefined ? 0 : toFiniteInt(value, "max_seq");
}

/**
 * Oldest seq still inside the replay window ending now, used to decide whether
 * a stale poll cursor must report `truncated: true`. Returns null when the
 * window is empty (no events at all).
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
