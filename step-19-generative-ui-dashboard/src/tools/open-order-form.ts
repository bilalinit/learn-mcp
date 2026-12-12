import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import {
  CREATABLE_ORDER_STATUSES,
  getOrderFormOptionsForTenant,
  orderFormCustomerOptionSchema,
  orderFormProductOptionSchema,
  type OrderFormOptionsResult,
} from "../db/orders";
import type { TenantDatabaseBindings } from "../db/router";
import { ORDER_FORM_RESOURCE_URI } from "../widgets/resources";
import {
  executeForLiveTenantInPostgres,
  toolError,
  withUntrustedDataNote,
} from "./errors";

export function formatOpenOrderFormText(result: OrderFormOptionsResult): string {
  if (!result.seeded) {
    return `${result.summary}\nCustomers: 0, Products: 0.`;
  }

  const customerPreview = result.customers
    .slice(0, 5)
    .map((c) => `${c.name} [${c.customerId}]`)
    .join(", ");
  const productPreview = result.products
    .slice(0, 5)
    .map((p) => `${p.sku} ${p.name} [${p.productId}] ($${p.catalogPrice.toFixed(2)})`)
    .join(", ");

  return [
    result.summary,
    `Customers (${result.customers.length}${result.customersTruncated ? ", truncated" : ""}): ${customerPreview || "none"}${result.customers.length > 5 || result.customersTruncated ? ", ..." : ""}`,
    `Active products (${result.products.length}${result.productsTruncated ? ", truncated" : ""}): ${productPreview || "none"}${result.products.length > 5 || result.productsTruncated ? ", ..." : ""}`,
    `Use create_order to submit an order for a customer and one or more products.`,
  ].join("\n");
}

/**
 * Register the `open_order_form` tool linked to the interactive OrderForm MCP App widget.
 */
export function registerOpenOrderFormTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  tenant: TenantContext
): void {
  const registered = registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open Order Form",
      description:
        "Open an interactive order-entry form widget preloaded with the caller's verified company customers and active catalog products so staff can select a customer, products, and quantities on screen and submit via create_order. Use this when the user asks to open an order form, enter a new order interactively, or browse available customers/products before placing an order; use create_order directly when exact IDs and quantities are already known and no UI form is needed.",
      inputSchema: z.strictObject({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .optional()
          .describe("Optional customer ID belonging to your company to preselect in the form."),
        orderDate: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date.")
          .optional()
          .describe("Optional default order date in YYYY-MM-DD format."),
        status: z
          .enum(CREATABLE_ORDER_STATUSES)
          .default("pending")
          .describe("Default order status in the form (pending or confirmed). Defaults to pending."),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        seeded: z.boolean(),
        defaultOrderDate: z.string(),
        defaultStatus: z.enum(CREATABLE_ORDER_STATUSES),
        preselectedCustomerId: z.string().optional(),
        customers: z.array(orderFormCustomerOptionSchema),
        products: z.array(orderFormProductOptionSchema),
        customersTruncated: z.boolean(),
        productsTruncated: z.boolean(),
        summary: z.string(),
      }),
      annotations: {
        title: "Open Order Form",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_RESOURCE_URI,
        },
      },
    },
    async ({ customerId, orderDate, status }) => {
      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        tenant,
        "loading order form options",
        (client, live) =>
          getOrderFormOptionsForTenant(client, live, {
            customerId,
            orderDate,
            status,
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
        // M4: customer/product names are stored text — mark as data.
        content: [
          {
            type: "text",
            text: withUntrustedDataNote(formatOpenOrderFormText(output)),
          },
        ],
        structuredContent: output,
      };
    }
  );
  // Step 19: `registerAppTool`'s config type has no `scopeChallenge` field,
  // so attach the per-tool scope via the typed `RegisteredTool.update` API.
  registered.update({ scopeChallenge: requireScopes("tools:read") });
}
