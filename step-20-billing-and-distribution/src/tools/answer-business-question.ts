import { registerBilledTool } from "../billing/register";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import {
  BUSINESS_QUESTION_IDS,
  type BusinessQuestionResult,
  type BusinessQuestionRow,
  businessQuestionRowSchema,
  runBusinessQuestion,
} from "../db/questions";
import type { UserState } from "../do/user-state";
import {
  enforceAiReadRateLimit,
  executeForLiveTenantInPostgres,
  withUntrustedDataNote,
} from "./errors";

export function formatQuestionRow(row: BusinessQuestionRow): string {
  const details: string[] = [];
  if (row.orderDate !== undefined) details.push(`date: ${row.orderDate}`);
  if (row.status !== undefined && row.label !== row.status) {
    details.push(`status: ${row.status}`);
  }
  if (row.city !== undefined && row.label !== row.city) details.push(`city: ${row.city}`);
  if (row.categoryName !== undefined && row.label !== row.categoryName) {
    details.push(`category: ${row.categoryName}`);
  }
  if (row.taxRate !== undefined) details.push(`taxRate: ${row.taxRate}`);
  if (row.orderCount !== undefined) details.push(`orders: ${row.orderCount}`);
  if (row.lineCount !== undefined) details.push(`lines: ${row.lineCount}`);
  if (row.customerCount !== undefined) details.push(`customers: ${row.customerCount}`);
  if (row.productCount !== undefined) details.push(`products: ${row.productCount}`);
  if (row.unitsSold !== undefined) details.push(`units: ${row.unitsSold}`);
  if (row.quantity !== undefined) details.push(`qty: ${row.quantity}`);
  if (row.revenue !== undefined) details.push(`revenue: $${row.revenue.toFixed(2)}`);
  if (row.totalSpend !== undefined) details.push(`spend: $${row.totalSpend.toFixed(2)}`);
  if (row.totalRevenue !== undefined) details.push(`totalRevenue: $${row.totalRevenue.toFixed(2)}`);
  if (row.averageOrderValue !== undefined) {
    details.push(`aov: $${row.averageOrderValue.toFixed(2)}`);
  }
  if (row.historicalUnitPrice !== undefined) {
    details.push(`paid: $${row.historicalUnitPrice.toFixed(2)}`);
  }
  if (row.catalogPrice !== undefined) {
    details.push(`catalog: $${row.catalogPrice.toFixed(2)}`);
  }
  if (row.unitPriceDiff !== undefined) {
    details.push(`priceDiff: $${row.unitPriceDiff.toFixed(2)}`);
  }
  if (row.revenueDifference !== undefined) {
    details.push(`revDiff: $${row.revenueDifference.toFixed(2)}`);
  }
  if (row.isActive !== undefined) details.push(`active: ${row.isActive}`);
  return `- ${row.label}: ${details.join(", ")}`;
}

/**
 * Format `answer_business_question` results into concise, scannable plain text.
 */
export function formatBusinessQuestionText(
  result: BusinessQuestionResult
): string {
  if (!result.seeded || result.rows.length === 0) {
    return `${result.summary}\nRows returned: 0.`;
  }

  const lines = result.rows.map(formatQuestionRow);
  return `${result.summary}\n${lines.join("\n")}`;
}

/**
 * Register the read-only `answer_business_question` tool backed by 10 fixed SQL queries.
 */
export function registerAnswerBusinessQuestionTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
): void {
  registerBilledTool(server, "answer_business_question", "call",
    {
      title: "Answer Sales Question",
      description:
        "Answer one of 10 predefined Stockroom sales and catalog questions from the normalized 3NF PostgreSQL tables strictly scoped to the caller's verified company. Does not accept arbitrary SQL or company IDs. Use describe_schema to inspect table columns and constraints, use compare_designs to compare flat spreadsheet results against normalized 3NF outputs, and use who_am_i to inspect company identity.",
      inputSchema: z.strictObject({
        question: z
          .enum(BUSINESS_QUESTION_IDS)
          .describe(
            "Predefined question ID: monthly_revenue, top_products_by_revenue, top_customers_by_spend, revenue_by_category, revenue_by_city, order_status_breakdown, average_order_value, repeat_vs_one_time_customers, price_drift_from_catalog, or products_without_orders."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Maximum number of result rows to return (1 to 25). Defaults to 10."),
        includeCancelled: z
          .boolean()
          .default(false)
          .describe(
            "Include cancelled orders in sales aggregations when true. Defaults to false. Ignored by order_status_breakdown and products_without_orders."
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        question: z.enum(BUSINESS_QUESTION_IDS),
        includeCancelled: z.boolean(),
        limit: z.number().int().min(1).max(25),
        seeded: z.boolean(),
        rowCount: z.number().int().min(0),
        rows: z.array(businessQuestionRowSchema),
        summary: z.string(),
      }),
      scopeChallenge: requireScopes("tools:read"),
      annotations: {
        title: "Answer Sales Question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit, includeCancelled }) => {
      // Step 20: bounded expensive-read bucket (60/min, separate from writes).
      const rate = await enforceAiReadRateLimit(userStateNamespace, tenant);
      if (!rate.ok) {
        return rate.result;
      }
      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        tenant,
        `running sales question "${question}"`,
        (client, live) =>
          runBusinessQuestion(client, live, { question, limit, includeCancelled })
      );
      if (!outcome.ok) {
        return outcome.result;
      }

      const output = outcome.data;
      return {
        content: [{ type: "text", text: withUntrustedDataNote(formatBusinessQuestionText(output)) }],
        structuredContent: output,
      };
    }
  );
}
