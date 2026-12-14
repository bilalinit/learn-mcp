import {recordMutation} from "../billing/mutations";
import { registerBilledTool } from "../billing/register";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import type { UserState } from "../do/user-state";
import {
  CREATABLE_ORDER_STATUSES,
  type CreateOrderResult,
  createOrderForTenant,
  createdOrderItemSchema,
} from "../db/orders";
import { publishEventSeqs } from "../events/outbox-publisher";
import {
  enforceWriteRateLimit,
  executeForLiveTenantInPostgres,
  resolveLiveTenantForTool,
  toolError,
  withUntrustedDataNote,
} from "./errors";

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
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  eventsQueue: Queue | undefined,
  tenant: TenantContext
): void {
  registerBilledTool(server, "create_order", "call",
    {
      title: "Create Order",
      description:
        "Create a new sales order and 1 to 25 unique line items (quantity 1 to 10,000 per line) inside one transaction for the caller's verified company. Validates customer/product ownership, defaults orderDate to today (UTC) and status to pending, and copies current catalog_price into historical unit_price server-side; confirm customer, items, and quantities before calling, or use open_order_form for an interactive screen.",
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
      scopeChallenge: requireScopes("tools:write"),
      annotations: {
        title: "Create Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, orderDate, status, items }) => {
      const authorized = await resolveLiveTenantForTool(db, tenant);
      if (!authorized.ok) {
        return authorized.result;
      }

      const rate = await enforceWriteRateLimit(
        userStateNamespace,
        authorized.tenant
      );
      if (!rate.ok) {
        return rate.result;
      }

      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        authorized.tenant,
        "creating order",
        (client, live) =>
          recordMutation(client,createOrderForTenant(client, live, {
            customerId,
            orderDate,
            status,
            items,
          }),true),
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

      // Post-commit best-effort publish: the outbox rows committed with the
      // order; a queue failure here never fails the tool call.
      await publishEventSeqs(eventsQueue, outcome.tenant, outcome.data.eventSeqs);

      const output = outcome.data.data;
      return {
        content: [{ type: "text", text: withUntrustedDataNote(formatCreateOrderText(output)) }],
        structuredContent: output,
      };
    }
  );
}
