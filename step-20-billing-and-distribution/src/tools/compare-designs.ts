import { registerBilledTool } from "../billing/register";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import {
  DESIGN_COMPARISON_IDS,
  type DesignComparisonResult,
  type DesignComparisonRow,
  designComparisonRowSchema,
  runDesignComparison,
} from "../db/comparisons";
import type { UserState } from "../do/user-state";
import {
  enforceAiReadRateLimit,
  executeForLiveTenantInPostgres,
  withUntrustedDataNote,
} from "./errors";

function formatComparisonRow(row: DesignComparisonRow): string {
  const details: string[] = [];
  if (row.rowCount !== undefined) details.push(`flatRows: ${row.rowCount}`);
  if (row.customerCount !== undefined) details.push(`customers: ${row.customerCount}`);
  if (row.orderCount !== undefined) details.push(`orders: ${row.orderCount}`);
  if (row.quantity !== undefined) details.push(`qty: ${row.quantity}`);
  if (row.quantitiesRaw !== undefined) details.push(`quantities: "${row.quantitiesRaw}"`);
  if (row.unitPrice !== undefined) details.push(`unitPrice: $${row.unitPrice.toFixed(2)}`);
  if (row.unitsSold !== undefined) details.push(`units: ${row.unitsSold}`);
  if (row.revenue !== undefined) details.push(`revenue: $${row.revenue.toFixed(2)}`);
  if (row.categoryName !== undefined) details.push(`category: ${row.categoryName}`);
  if (row.minOrderDate !== undefined && row.maxOrderDate !== undefined) {
    details.push(`dates: ${row.minOrderDate}..${row.maxOrderDate}`);
  }
  return `  - ${row.label}: ${details.join(", ")}`;
}

/**
 * Format `compare_designs` results into concise flat-vs-3NF comparison text.
 */
export function formatDesignComparisonText(result: DesignComparisonResult): string {
  if (!result.seeded) {
    return `${result.summary}\nFlat rows: 0 | Normalized rows: 0.`;
  }

  const anomalyLines =
    result.anomalies.length > 0
      ? result.anomalies.map((item) => `- ${item}`)
      : ["- No discrepancies detected for this company."];

  const flatLines =
    result.flatRows.length > 0
      ? result.flatRows.map(formatComparisonRow)
      : ["  - (none)"];

  const normalizedLines =
    result.normalizedRows.length > 0
      ? result.normalizedRows.map(formatComparisonRow)
      : ["  - (none)"];

  return [
    result.summary,
    "",
    `Detected flat-table anomalies (${result.anomalies.length}):`,
    ...anomalyLines,
    "",
    `Flat staging.flat_sales (${result.flatRowCount}):`,
    ...flatLines,
    "",
    `Normalized 3NF (${result.normalizedRowCount}):`,
    ...normalizedLines,
  ].join("\n");
}

/**
 * Register the read-only `compare_designs` tool contrasting flat vs. 3NF schemas.
 */
export function registerCompareDesignsTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
): void {
  registerBilledTool(server, "compare_designs", "call",
    {
      title: "Compare Flat vs. 3NF Designs",
      description:
        "Compare query outputs and anomalies between Stockroom's unnormalized staging.flat_sales table and normalized 3NF tables strictly for the caller's verified company across 4 fixed comparisons (revenue_by_city, top_products_by_revenue, customer_city_conflicts, multi_product_cells). Does not accept arbitrary SQL or company IDs; use answer_business_question for standard 3NF business reporting or describe_schema to inspect table metadata.",
      inputSchema: z.strictObject({
        comparison: z
          .enum(DESIGN_COMPARISON_IDS)
          .describe(
            "Fixed comparison scenario: revenue_by_city, top_products_by_revenue, customer_city_conflicts, or multi_product_cells."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe(
            "Maximum flat-table groups or multi-product orders to return (1 to 25). Normalized lines matching multi-product orders expand to keep each order complete. Defaults to 10."
          ),
        includeCancelled: z
          .boolean()
          .default(false)
          .describe(
            "Include cancelled orders in revenue comparisons when true. Defaults to false. Ignored by structural anomaly checks."
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        comparison: z.enum(DESIGN_COMPARISON_IDS),
        includeCancelled: z.boolean(),
        limit: z.number().int().min(1).max(25),
        seeded: z.boolean(),
        flatRowCount: z.number().int().min(0),
        normalizedRowCount: z.number().int().min(0),
        flatRows: z.array(designComparisonRowSchema),
        normalizedRows: z.array(designComparisonRowSchema),
        anomalies: z.array(z.string()),
        summary: z.string(),
      }),
      scopeChallenge: requireScopes("tools:read"),
      annotations: {
        title: "Compare Flat vs. 3NF Designs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison, limit, includeCancelled }) => {
      // Step 20: bounded expensive-read bucket (60/min, separate from writes).
      const rate = await enforceAiReadRateLimit(userStateNamespace, tenant);
      if (!rate.ok) {
        return rate.result;
      }
      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        tenant,
        `comparing flat vs. 3NF design for "${comparison}"`,
        (client, live) =>
          runDesignComparison(client, live, {
            comparison,
            limit,
            includeCancelled,
          })
      );
      if (!outcome.ok) {
        return outcome.result;
      }

      const output = outcome.data;
      return {
        content: [{ type: "text", text: withUntrustedDataNote(formatDesignComparisonText(output)) }],
        structuredContent: output,
      };
    }
  );
}
