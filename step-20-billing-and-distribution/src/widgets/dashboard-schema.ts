import { z } from "zod";

export const dashboardMonth = z.string().regex(/^(?:19\d{2}|2\d{3})-(?:0[1-9]|1[0-2])$/);
export const insightsInput = z.strictObject({
  kind: z.enum(["comparison", "forecast"])
    .describe("Compare recorded revenue in two completed months, or forecast revenue from pre-cutoff order history."),
  month: dashboardMonth.describe("Comparison month or first projected month (YYYY-MM)."),
  baselineMonth: dashboardMonth.optional().describe("Comparison only. Defaults to the preceding month."),
  months: z.number().int().min(1).max(3).optional().describe("Forecast only. Use 3 for a quarter."),
});

const period = z.object({ month: dashboardMonth, revenue: z.number(), orders: z.number().int().nonnegative() });
const change = z.object({
  dimension: z.enum(["product", "customer"]),
  label: z.string(),
  previous: z.number(),
  current: z.number(),
  delta: z.number(),
});

export const salesInsightsSchema = z.object({
  kind: insightsInput.shape.kind,
  currency: z.string().regex(/^[A-Z]{3}$/),
  summary: z.string(),
  periods: z.array(period).max(3),
  contributions: z.array(change).max(10),
  projections: z.array(z.object({ month: dashboardMonth, revenue: z.number().nonnegative() })).max(3),
  trainedThrough: dashboardMonth.optional(),
});

export type SalesInsights = z.infer<typeof salesInsightsSchema>;
export type InsightsInput = z.infer<typeof insightsInput>;
