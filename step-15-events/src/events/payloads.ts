import { z } from "zod";

/**
 * The MCP Events extension (`io.modelcontextprotocol/events`) business payloads
 * for this server, from the Beta ext-events specification (SEP-3415).
 *
 * The installed MCP SDK (2.4.0) ships no Events extension module — only the
 * core `subscriptions/listen` change notifications — so, exactly as Step 14
 * hand-declared the Tasks wire shapes in `src/tasks/protocol.ts`, this step
 * declares the Events shapes itself and serves the `events/*` methods through
 * the SDK's generic request hooks.
 *
 * Payloads are deliberately minimal and actionable: IDs and totals that let a
 * client fetch full detail through ordinary authorized tools. They never carry
 * email addresses, phone numbers, street addresses, payment data, or free-text
 * notes. The one human-readable field, `customerName`, is required by the step
 * brief and must always be treated by clients as untrusted data.
 */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

export const EVENT_NAMES = [
  "order.created",
  "sales.threshold_reached",
] as const;
export type EventName = (typeof EVENT_NAMES)[number];

export const eventNameSchema = z.enum(EVENT_NAMES);

/** Subscription arguments for both event types: intentionally empty. */
export const eventArgumentsSchema = z.strictObject({});

export const orderCreatedPayloadSchema = z.strictObject({
  orderId: z.string().min(1).max(128),
  customerId: z.string().min(1).max(128),
  customerName: z.string().min(1).max(200),
  orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status: z.enum(["pending", "confirmed", "shipped", "delivered", "cancelled"]),
  orderTotal: z.number().min(0),
  lineCount: z.number().int().min(1),
});
export type OrderCreatedPayload = z.infer<typeof orderCreatedPayloadSchema>;

export const salesThresholdReachedPayloadSchema = z.strictObject({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  monthTotal: z.number().min(0),
  threshold: z.number().min(0),
  currency: z.string().regex(/^[A-Z]{3}$/),
  orderId: z.string().min(1).max(128),
});
export type SalesThresholdReachedPayload = z.infer<
  typeof salesThresholdReachedPayloadSchema
>;

/** Any event payload, discriminated by `name` at the occurrence level. */
export const eventPayloadSchema = z.union([
  orderCreatedPayloadSchema,
  salesThresholdReachedPayloadSchema,
]);
export type EventPayload = z.infer<typeof eventPayloadSchema>;

/**
 * One delivered occurrence (ext-events envelope):
 * `{eventId, name, timestamp, data, cursor}`. `eventId` is the outbox row's
 * stable UUID, so duplicate deliveries (queue retries, webhook re-sends) carry
 * the same id and a client can safely discard copies.
 */
export const eventOccurrenceSchema = z.object({
  eventId: z.string().min(1),
  name: eventNameSchema,
  timestamp: z.string().min(1),
  data: z.record(z.string(), z.unknown()),
  cursor: z.string().nullable().optional(),
});
export type EventOccurrence = z.infer<typeof eventOccurrenceSchema>;

/** Cursors are opaque to clients: base64url of the last outbox `seq` seen. */
const cursorPayloadSchema = z.strictObject({
  seq: z.number().int().min(0),
});

export function encodeEventCursor(seq: number): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ seq }));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Returns the decoded seq, or null when the cursor is not one of ours. */
export function decodeEventCursor(raw: string): number | null {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 128 ||
    !/^[A-Za-z0-9_-]+$/.test(trimmed)
  ) {
    return null;
  }
  try {
    const base64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const pad = base64.length % 4 === 0 ? "" : "=".repeat(4 - (base64.length % 4));
    const binary = atob(base64 + pad);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    const validated = cursorPayloadSchema.safeParse(parsed);
    return validated.success ? validated.data.seq : null;
  } catch {
    return null;
  }
}

/** `YYYY-MM` bucket for an ISO date; the threshold month key. */
export function thresholdMonthOf(orderDate: string): string {
  return orderDate.slice(0, 7);
}

/**
 * A threshold crossing is strictly the order that takes the monthly total from
 * below the threshold to at-or-above it. A threshold of 0 can never be crossed
 * (totals are never negative), so it emits nothing.
 */
export function isThresholdCrossing(
  beforeTotal: number,
  threshold: number,
  afterTotal: number
): boolean {
  return threshold > 0 && beforeTotal < threshold && afterTotal >= threshold;
}
