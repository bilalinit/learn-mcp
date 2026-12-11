import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import {
  type ListOrdersResult,
  ORDER_STATUSES,
  listOrdersForTenant,
  orderSummaryRowSchema,
} from "../db/orders";
import { ORDERS_TABLE_RESOURCE_URI } from "../widgets/resources";
import {
  executeForLiveTenantInPostgres,
  toolError,
  withUntrustedDataNote,
} from "./errors";

export function formatListOrdersText(result: ListOrdersResult): string {
  if (!result.seeded || result.orders.length === 0) {
    return `${result.summary}\nOrders returned: 0.`;
  }

  const lines = result.orders.map(
    (order) =>
      `- ${order.orderId} (${order.orderDate}, ${order.status}) - ${order.customerName} [${order.customerId}]: ${order.lineCount} line(s), ${order.totalQuantity} unit(s), total $${order.orderTotal.toFixed(2)}`
  );
  const footer =
    result.hasMore && result.nextCursor
      ? `\nMore orders available. Pass cursor "${result.nextCursor}" to list_orders for the next page.`
      : "";

  return `${result.summary}\n${lines.join("\n")}${footer}`;
}

/**
 * Register the read-only `list_orders` tool with filters and keyset cursor pagination.
 */
export function registerListOrdersTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  tenant: TenantContext
): void {
  const registered = registerAppTool(
    server,
    "list_orders",
    {
      title: "List Orders",
      description:
        "Open an interactive orders table widget and list Stockroom sales orders for the caller's verified company (newest first) using keyset cursor pagination. Returns 1 to 25 orders per page (default 10) with totals in company currency and YYYY-MM-DD date filters. Use this when the user wants to view, browse, search, or paginate individual orders; use get_sales_summary for revenue charts and totals or open_order_form for an interactive new-order screen.",
      inputSchema: z.strictObject({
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
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .optional()
          .describe("Optional customer ID filter within your company."),
        productId: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .optional()
          .describe(
            "Optional product ID filter; returns orders containing at least one line for this product while preserving full order totals."
          ),
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe(
            "Optional order status filter: pending, confirmed, shipped, delivered, or cancelled."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Maximum number of orders to return per page (1 to 25). Defaults to 10."),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .optional()
          .describe(
            "Opaque keyset pagination cursor returned as nextCursor by a previous list_orders call. Omit for the first page."
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        seeded: z.boolean(),
        returned: z.number().int().min(0),
        hasMore: z.boolean(),
        nextCursor: z.string().optional(),
        orders: z.array(orderSummaryRowSchema),
        summary: z.string(),
      }),
      annotations: {
        title: "List Orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDERS_TABLE_RESOURCE_URI,
        },
      },
    },
    async ({ startDate, endDate, customerId, productId, status, limit, cursor }) => {
      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        tenant,
        "listing orders",
        (client, live) =>
          listOrdersForTenant(client, live, {
            startDate,
            endDate,
            customerId,
            productId,
            status,
            limit,
            cursor,
          })
      );
      if (!outcome.ok) {
        return outcome.result;
      }

      if (!outcome.data.ok) {
        return toolError(outcome.data.message);
      }

      const output = outcome.data.data;
      return {
        content: [{ type: "text", text: withUntrustedDataNote(formatListOrdersText(output)) }],
        structuredContent: output,
      };
    }
  );
  // Step 18: `registerAppTool`'s config type has no `scopeChallenge` field,
  // so attach the per-tool scope via the typed `RegisteredTool.update` API.
  registered.update({ scopeChallenge: requireScopes("tools:read") });
}
