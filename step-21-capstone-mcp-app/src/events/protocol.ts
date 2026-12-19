import { z } from "zod";
import {
  EVENTS_EXTENSION_ID,
  adjustmentApprovalRequiredPayloadSchema,
  deliveryDiscrepancyPayloadSchema,
  deliveryOverduePayloadSchema,
  eventArgumentsSchema,
  poApprovalRequiredPayloadSchema,
  stockShortageRiskPayloadSchema,
  type EventName,
} from "./payloads";

/**
 * Events extension wire shapes (Beta ext-events spec, SEP-3415) and the
 * server capability advertised in `server/discover`. Delivery modes shipped
 * by this server: poll (`events/poll`) and webhook (`events/subscribe`).
 * Push (`events/stream`) is deliberately not advertised: the stateless HTTP
 * handler cannot hold per-client streams. Clients without Events support
 * can use the list_audit_and_events tool.
 */
export const EVENTS_SERVER_CAPABILITY: Record<string, Record<string, never>> = {
  [EVENTS_EXTENSION_ID]: {},
};

export const EVENT_DELIVERY_MODES = ["poll", "webhook"] as const;

export const EVENTS_POLL_INTERVAL_MS = 5_000;
export const EVENTS_MAX_POLL_EVENTS = 100;
export const EVENTS_DEFAULT_POLL_EVENTS = 50;
export const EVENT_SUBSCRIPTION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
export const EVENT_SUBSCRIPTION_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
export const EVENT_MAX_AGE_MS_CAP = 7 * 24 * 60 * 60 * 1_000;

/** ext-events error codes beyond the JSON-RPC defaults. */
export const EVENT_NOT_FOUND_ERROR = -32023;
export const EVENT_RESOURCE_EXHAUSTED_ERROR = -32025;
export const EVENT_UNSUPPORTED_DELIVERY_MODE_ERROR = -32026;
export const EVENT_CALLBACK_ENDPOINT_ERROR = -32027;
export const EVENT_SUBSCRIPTION_NOT_FOUND_MESSAGE = "Subscription not found.";

/**
 * Event names are validated in the handler, not by the wire schema, so an
 * unknown name can answer the extension's own -32023 NotFound instead of a
 * generic -32602 Invalid Params.
 */
export const eventNameParamSchema = z.string().min(1).max(128);

export const eventsListParamsSchema = z
  .object({
    cursor: z.string().min(1).max(256).optional(),
  })
  .optional();

export const eventsPollParamsSchema = z.object({
  name: eventNameParamSchema,
  arguments: eventArgumentsSchema.nullable().optional(),
  cursor: z.string().max(256).nullable().optional(),
  // Upper bounds are clamped by the handler, not rejected: a client asking
  // for more replay than we serve gets the bounded window, still truncated.
  maxAgeMs: z.number().int().min(1_000).optional(),
  maxEvents: z.number().int().min(1).optional(),
});
export type EventsPollParams = z.infer<typeof eventsPollParamsSchema>;

export const eventsSubscribeParamsSchema = z.object({
  name: eventNameParamSchema,
  arguments: eventArgumentsSchema.nullable().optional(),
  delivery: z.strictObject({
    // Validated in the handler: an unknown mode answers -32026, not -32602.
    mode: z.string().min(1).max(32),
    url: z.string().min(8).max(2_048),
    secret: z
      .string()
      .regex(/^whsec_[A-Za-z0-9+/=_-]+$/, "secret must be a whsec_ Standard Webhooks secret")
      .min(16)
      .max(512),
  }),
  cursor: z.string().max(256).nullable().optional(),
  maxAgeMs: z.number().int().min(1_000).optional(),
  // Clamped by the handler to the server maximum (short values are allowed).
  ttlMs: z.number().int().positive().nullable().optional(),
});
export type EventsSubscribeParams = z.infer<typeof eventsSubscribeParamsSchema>;

export const eventsUnsubscribeParamsSchema = z.object({
  name: eventNameParamSchema,
  arguments: eventArgumentsSchema.nullable().optional(),
  delivery: z.strictObject({
    mode: z.string().min(1).max(32).optional(),
    url: z.string().min(8).max(2_048),
  }),
});
export type EventsUnsubscribeParams = z.infer<typeof eventsUnsubscribeParamsSchema>;

export interface EventTypeDescriptor {
  name: EventName;
  title: string;
  description: string;
  delivery: string[];
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
}

const EMPTY_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

export const EVENT_TYPE_DESCRIPTORS: EventTypeDescriptor[] = [
  {
    name: "stock.shortage_risk",
    title: "Stock shortage risk",
    description:
      "Available stock fell below reorder minimum or below open customer reservations.",
    delivery: [...EVENT_DELIVERY_MODES],
    inputSchema: EMPTY_INPUT_SCHEMA,
    payloadSchema: z.toJSONSchema(stockShortageRiskPayloadSchema) as Record<
      string,
      unknown
    >,
  },
  {
    name: "delivery.discrepancy",
    title: "Delivery discrepancy recorded",
    description:
      "A supplier goods receipt recorded damaged, expired, or short-delivered stock.",
    delivery: [...EVENT_DELIVERY_MODES],
    inputSchema: EMPTY_INPUT_SCHEMA,
    payloadSchema: z.toJSONSchema(deliveryDiscrepancyPayloadSchema) as Record<
      string,
      unknown
    >,
  },
  {
    name: "delivery.overdue",
    title: "Supplier delivery overdue",
    description:
      "An open purchase order passed its expected delivery date with outstanding quantity remaining.",
    delivery: [...EVENT_DELIVERY_MODES],
    inputSchema: EMPTY_INPUT_SCHEMA,
    payloadSchema: z.toJSONSchema(deliveryOverduePayloadSchema) as Record<
      string,
      unknown
    >,
  },
  {
    name: "po.approval_required",
    title: "Purchase order approval required",
    description:
      "A purchase order requires owner approval (above threshold, new supplier, over monthly budget, or same-day supplier total).",
    delivery: [...EVENT_DELIVERY_MODES],
    inputSchema: EMPTY_INPUT_SCHEMA,
    payloadSchema: z.toJSONSchema(poApprovalRequiredPayloadSchema) as Record<
      string,
      unknown
    >,
  },
  {
    name: "adjustment.approval_required",
    title: "Stock adjustment approval required",
    description:
      "A stock adjustment request was submitted and requires owner approval before taking effect.",
    delivery: [...EVENT_DELIVERY_MODES],
    inputSchema: EMPTY_INPUT_SCHEMA,
    payloadSchema: z.toJSONSchema(adjustmentApprovalRequiredPayloadSchema) as Record<
      string,
      unknown
    >,
  },
];

/**
 * Server-derived subscription id: stable for one (principal, name, url)
 * identity across refreshes, per the ext-events spec. Derived from the
 * verified principal only — a client can never name another user's row.
 */
export async function deriveSubscriptionId(input: {
  orgId: string;
  userId: string;
  name: EventName;
  url: string;
}): Promise<string> {
  const material = `${input.orgId}:${input.userId}:${input.name}:${input.url}`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(material)
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sub_${hex.slice(0, 32)}`;
}
