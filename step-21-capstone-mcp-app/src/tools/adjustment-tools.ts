import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  confirmTextInputField,
  confirmationTokenInputField,
} from "../security/confirmations";
import {
  requestStockAdjustment,
  reviewStockAdjustment,
} from "../services/inventory-service";
import { listStockAdjustmentsForRole } from "../services/read-service";
import type { BusinessToolDeps } from "./inventory-tools";
import { runTenantReadTool, runTenantWriteTool } from "./runtime";

export function registerAdjustmentTools(server: McpServer, deps: BusinessToolDeps): void {
  // #27 list_stock_adjustments
  server.registerTool(
    "list_stock_adjustments",
    {
      title: "List Stock Adjustment Requests",
      description: "List pending, approved, or rejected physical stock adjustment requests with before/after quantities and reasons.",
      inputSchema: z.strictObject({
        status: z.enum(["pending", "approved", "rejected"]).optional().describe("Filter by adjustment status."),
        cursor: z.string().max(60).optional(),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum rows (1-50)."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      runTenantReadTool({
        db: deps.db,
        bindings: deps.bindings,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:read"],
        capability: "inventory:read",
        action: "listing stock adjustments",
        fn: async (client, live) => {
          const data = await listStockAdjustmentsForRole(client, live, args);
          const lines = data.items.map(
            (a) =>
              `- ${a.adjustmentId} [${a.status}] ${a.sku} lot=${a.lotId}: ${a.recordedBeforeBaseQty} -> ${a.countedAfterBaseQty} (delta=${a.deltaBaseQty}, v${a.version}) requested ${a.createdAt}${a.reviewedAt ? " reviewed "+a.reviewedAt : ""}`
          );
          return {
            text: `Stock adjustments (${data.items.length}):\n${lines.join("\n") || "No adjustments found."}${data.nextCursor ? `\nMore results: cursor="${data.nextCursor}".` : ""}`,
            structuredContent: data,
          };
        },
      })
  );

  // #28 request_stock_adjustment
  server.registerTool(
    "request_stock_adjustment",
    {
      title: "Request Stock Adjustment",
      description:
        "Submit a physical count correction request for a specific inventory lot. Stock remains unchanged until owner approval.",
      inputSchema: z.strictObject({
        productId: z.string().min(1).max(80).describe("Product ID."),
        lotId: z.string().min(1).max(80).describe("Inventory lot ID."),
        countedAfterBaseQty: z.number().int().min(0).describe("Counted physical quantity in base units."),
        reason: z.string().min(1).max(400).describe("Reason for the physical count discrepancy."),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write"],
        capability: "adjustments:request",
        action: "requesting stock adjustment",
        toolName: "request_stock_adjustment",
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live, idemKey) => {
          const res = await requestStockAdjustment(client, live, {
            productId: args.productId,
            lotId: args.lotId,
            countedAfterBaseQty: args.countedAfterBaseQty,
            reason: args.reason,
            idempotencyKey: idemKey,
          });
          return {
            text: `Submitted stock adjustment ${res.result.adjustmentId} (${res.result.expectedBeforeBaseQty} -> ${res.result.countedAfterBaseQty}, pending owner approval).`,
            structuredContent: res,
          };
        },
      })
  );

  // #29 decide_stock_adjustment
  server.registerTool(
    "decide_stock_adjustment",
    {
      title: "Approve or Reject Stock Adjustment",
      description:
        "Owner-only decision on a pending stock adjustment request. Protects against stale lot counts (e.g. 50->40->50) using the recorded lot version. Requires confirmation.",
      inputSchema: z.strictObject({
        adjustmentId: z.string().min(1).max(80).describe("Adjustment ID."),
        decision: z.enum(["approved", "rejected"]).describe("Owner decision."),
        reason: z.string().min(1).max(400).describe("Approval or rejection rationale."),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write", "tools:admin"],
        capability: "adjustments:approve",
        action: "deciding stock adjustment",
        toolName: "decide_stock_adjustment",
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: { adjustmentId: args.adjustmentId, decision: args.decision, reason: args.reason },
          confirmationToken: args.confirmationToken,
          confirmText: args.confirmText,
          expectedWord: args.decision === "approved" ? "APPROVE" : "REJECT",
          summary: `Company "${deps.tenant.companyName}": ${args.decision} stock adjustment ${args.adjustmentId}. Reason: ${args.reason}.`,
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live, idemKey) => {
          const res = await reviewStockAdjustment(client, live, {
            adjustmentId: args.adjustmentId,
            decision: args.decision,
            decisionReason: args.reason,
            idempotencyKey: idemKey,
          });
          return {
            text: `Stock adjustment ${res.result.adjustmentId} -> ${res.result.status}.`,
            structuredContent: res,
          };
        },
      })
  );
}
