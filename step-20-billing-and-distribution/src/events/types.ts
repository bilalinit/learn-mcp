import { z } from "zod";
import { tenantEnvelopeSchema } from "../queues/types";
import type { TenantEnvelope } from "../auth/tenant";
import { queueNames } from "../deployment";

export const { events: EVENTS_QUEUE_NAME, eventsDlq: EVENTS_DLQ_NAME } = queueNames();

/**
 * Internal queue hint: "outbox seq N was committed for this company". The
 * message carries only the position and the Step 7 tenant envelope — the
 * consumer re-reads the event from Neon under RLS and re-checks live D1
 * membership for every subscriber before delivering anything.
 */
export const eventQueueMessageSchema = z.strictObject({
  version: z.literal(1),
  eventSeq: z.number().int().min(1),
  tenantEnvelope: tenantEnvelopeSchema,
});

export type EventQueueMessage = Omit<
  z.infer<typeof eventQueueMessageSchema>,
  "tenantEnvelope"
> & {
  tenantEnvelope: TenantEnvelope;
};
