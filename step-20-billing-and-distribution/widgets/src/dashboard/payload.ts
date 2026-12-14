import { z } from "zod";
import { salesInsightsSchema } from "../../../src/widgets/dashboard-schema";
import { eventNameSchema, orderCreatedPayloadSchema, salesThresholdReachedPayloadSchema } from "../../../src/events/payloads";
import { IMPORT_STATUSES } from "../../../src/queues/import-status";

const count = z.number().int().nonnegative();
const commonEvent = { eventId: z.string(), timestamp: z.string() };
const eventSchema = z.discriminatedUnion("name", [
  z.object({ ...commonEvent, name: z.literal(eventNameSchema.enum["order.created"]), data: orderCreatedPayloadSchema }),
  z.object({ ...commonEvent, name: z.literal(eventNameSchema.enum["sales.threshold_reached"]), data: salesThresholdReachedPayloadSchema }),
]);
const importSchema = z.object({
  importId: z.string(), status: z.enum(IMPORT_STATUSES), rowsTotal: count, rowsDone: count,
  rowsFailed: count, rowsRemaining: count, refusalReason: z.string().optional(), summary: z.string(),
  failures: z.array(z.object({ rowNumber: count, reason: z.string() })).max(25), failuresTruncated: z.boolean(),
});
const draftSchema = z.object({
  hasDraft: z.boolean(), itemCount: count, totalQuantity: count,
  draft: z.object({
    customerId: z.string().optional(), orderDate: z.string().optional(), status: z.enum(["pending", "confirmed"]),
    expiresAt: z.string(), items: z.array(z.object({ productId: z.string(), quantity: count })),
  }).optional(),
});
const eventsSchema = z.object({ events: z.array(eventSchema).max(50), summary: z.string(), hasMore: z.boolean() });
const policySchema = z.object({
  abstained: z.boolean(), message: z.string(),
  passages: z.array(z.object({ documentId: z.string(), documentTitle: z.string(), line: count, content: z.string() })).max(3),
});

export const dashboardPayload = z.union([
  salesInsightsSchema.transform((data) => ({ view: "insights" as const, data })),
  importSchema.transform((data) => ({ view: "import" as const, data })),
  draftSchema.transform((data) => ({ view: "draft" as const, data })),
  eventsSchema.transform((data) => ({ view: "events" as const, data })),
  policySchema.transform((data) => ({ view: "policy" as const, data })),
]);

export type DashboardResult = z.output<typeof dashboardPayload>;
export type DashboardInput = z.input<typeof dashboardPayload>;
export const isDashboardPayload = (value: unknown): value is DashboardInput => dashboardPayload.safeParse(value).success;
