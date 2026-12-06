import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import {
  CREATABLE_ORDER_STATUSES,
  type CreateOrderResult,
  createOrderForTenant,
  createdOrderItemSchema,
} from "../db/orders";
import { executeForLiveTenantInPostgres, toolError } from "./errors";

export function formatCreateOrderText(result: CreateOrderResult): string {
  const lines = result.items.map(
    (item) =>
      `- #${item.lineNumber} ${item.sku} (${item.name}): qty ${item.quantity} x $${item.unitPrice.toFixed(2)} = $${item.lineTotal.toFixed(2)}`
  );
  return `${result.summary}\n${lines.join("\n")}`;
}

/**
 * Register the transactional `create_order` write tool scoped to the caller's company.
 */
export function registerCreateOrderTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  tenant: TenantContext
): void {
  server.registerTool(
    "create_order",
    {
      title: "Create Order",
      description:
        "Create a new sales order and its atomic line items inside one transaction strictly for the caller's verified company. Validates that the customer and all active products belong to your company and copies current catalog_price into historical unit_price automatically; unit prices and company context are resolved server-side rather than accepted as input. Use open_order_form when the user asks for an interactive form to pick a customer and products on screen.",
      inputSchema: z.strictObject({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .describe("ID of an existing customer belonging to your company."),
        orderDate: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date.")
          .optional()
          .describe("Optional order date in YYYY-MM-DD format. Defaults to today (UTC) if omitted."),
        status: z
          .enum(CREATABLE_ORDER_STATUSES)
          .default("pending")
          .describe("Initial order status (pending or confirmed). Defaults to pending."),
        items: z
          .array(
            z.strictObject({
              productId: z
                .string()
                .trim()
                .min(1)
                .max(128)
                .describe("ID of an active catalog product belonging to your company."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(10_000)
                .describe("Positive integer quantity ordered (1 to 10000)."),
            })
          )
          .min(1)
          .max(25)
          .describe("At least one unique product line item (1 to 25 lines)."),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        orderId: z.string(),
        orderDate: z.string(),
        status: z.enum(CREATABLE_ORDER_STATUSES),
        customerId: z.string(),
        customerName: z.string(),
        lineCount: z.number().int().min(1),
        totalQuantity: z.number().int().min(1),
        orderTotal: z.number().min(0),
        items: z.array(createdOrderItemSchema),
        summary: z.string(),
      }),
      annotations: {
        title: "Create Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, orderDate, status, items }) => {
      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        tenant,
        "creating order",
        (client, live) =>
          createOrderForTenant(client, live, {
            customerId,
            orderDate,
            status,
            items,
          }),
        {
          transientRetryHint:
            "Check list_orders before retrying to confirm the order was not already recorded so duplicate orders are not created.",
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
        content: [{ type: "text", text: formatCreateOrderText(output) }],
        structuredContent: output,
      };
    }
  );
}
