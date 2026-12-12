import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import {
  SALES_SUMMARY_GROUPS,
  type SalesSummaryResult,
  businessQuestionRowSchema,
  runSalesSummary,
} from "../db/questions";
import { SALES_CHART_RESOURCE_URI } from "../widgets/resources";
import { getCompanySettingsForTenant } from "../db/settings";
import { formatQuestionRow } from "./answer-business-question";
import {
  executeForLiveTenantInPostgres,
  toolError,
  withUntrustedDataNote,
} from "./errors";

export function describeSalesSummary(data: SalesSummaryResult, currency: string): string {
  if (currency === "USD") return data.summary;

  const { startDate, endDate } = data;
  const range = startDate && endDate ? `From ${startDate} through ${endDate} (inclusive).`
    : startDate ? `From ${startDate} (inclusive).`
    : endDate ? `Through ${endDate} (inclusive).` : "All order dates.";
  const cancelled = data.includeCancelled ? "Cancelled orders included." : "Cancelled orders excluded.";
  const totals = data.seeded
    ? `Total revenue ${currency} ${data.fullPeriodRevenue.toFixed(2)} and ${data.fullPeriodUnitsSold} units. Showing ${data.rowCount} of ${data.totalGroupCount} ${data.groupBy} groups.`
    : data.summary;
  return `${range} ${cancelled} ${totals}`;
}

export function formatSalesSummaryText(result: SalesSummaryResult, currency = "USD"): string {
  if (!result.seeded || result.rows.length === 0) {
    return `${result.summary}\nRows returned: 0.`;
  }

  const lines = result.rows.map((row) => {
    if (currency === "USD") return formatQuestionRow(row);
    const amount = row.revenue ?? row.totalSpend ?? 0;
    return `- ${row.label}: ${currency} ${amount.toFixed(2)}, ${row.unitsSold ?? 0} units`;
  });
  return `${result.summary}\n${lines.join("\n")}`;
}

/**
 * Register the read-only `get_sales_summary` tool grouped by month, product, or customer.
 */
export function registerGetSalesSummaryTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  tenant: TenantContext
): void {
  const registered = registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Open an interactive sales chart widget and return aggregated revenue (company currency) and units sold grouped by month, product, or customer for the caller's verified company. Returns 1 to 25 rows (default 10) plus full-period totals, excludes cancelled orders unless includeCancelled is true, and expects YYYY-MM-DD dates. Use this when the user asks for a sales chart, trend, revenue breakdown, or top products/customers; use list_orders to inspect individual orders or open_order_form to enter a new order.",
      inputSchema: z.strictObject({
        groupBy: z
          .enum(SALES_SUMMARY_GROUPS)
          .describe("Grouping dimension for totals: month, product, or customer."),
        startDate: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date.")
          .optional()
          .describe("Optional inclusive start order date in YYYY-MM-DD format."),
        endDate: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date.")
          .optional()
          .describe("Optional inclusive end order date in YYYY-MM-DD format."),
        includeCancelled: z
          .boolean()
          .default(false)
          .describe("Include cancelled orders in summary totals when true. Defaults to false."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Maximum number of summary rows to return (1 to 25). Defaults to 10."),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        currency: z.string().regex(/^[A-Z]{3}$/),
        groupBy: z.enum(SALES_SUMMARY_GROUPS),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        includeCancelled: z.boolean(),
        limit: z.number().int().min(1).max(25),
        seeded: z.boolean(),
        rowCount: z.number().int().min(0),
        totalGroupCount: z
          .number()
          .int()
          .min(0)
          .describe("Total matching groups across the full period before limit was applied."),
        truncated: z
          .boolean()
          .describe("True when limit capped returned rows below totalGroupCount."),
        fullPeriodRevenue: z
          .number()
          .min(0)
          .describe("Total revenue across all matching groups in the full period."),
        fullPeriodUnitsSold: z
          .number()
          .int()
          .min(0)
          .describe("Total units sold across all matching groups in the full period."),
        rows: z.array(businessQuestionRowSchema),
        summary: z.string(),
      }),
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: SALES_CHART_RESOURCE_URI,
        },
      },
    },
    async ({ groupBy, startDate, endDate, includeCancelled, limit }) => {
      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        tenant,
        `summarizing sales by "${groupBy}"`,
        async (client, live) => {
          const result = await runSalesSummary(client, live, {
            groupBy,
            startDate,
            endDate,
            includeCancelled,
            limit,
          });
          if (!result.ok) return result;
          const { currency } = await getCompanySettingsForTenant(client, live);
          const data = result.data;
          const summary = describeSalesSummary(data, currency);
          return { ok: true as const, data: { ...data, currency, summary } };
        }
      );
      if (!outcome.ok) {
        return outcome.result;
      }

      if (!outcome.data.ok) {
        return toolError(outcome.data.message);
      }

      const output = outcome.data.data;
      return {
        content: [{ type: "text", text: withUntrustedDataNote(formatSalesSummaryText(output, output.currency)) }],
        structuredContent: output,
      };
    }
  );
  // Step 19: `registerAppTool`'s config type has no `scopeChallenge` field,
  // so attach the per-tool scope via the typed `RegisteredTool.update` API.
  registered.update({ scopeChallenge: requireScopes("tools:read") });
}
