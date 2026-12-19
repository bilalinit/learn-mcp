import { DomainNotFoundError, DomainValidationError } from "../services/authz";
import { present } from "../widgets/presentation";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  confirmTextInputField,
  confirmationTokenInputField,
} from "../security/confirmations";
import {
  receiptReview, financialReview, cancelPurchaseOrder,
  createPurchaseOrderDraft,
  placePurchaseOrder,
  proposeSupplierPriceRevision,
  recordGoodsReceipt,
  reviewPurchaseOrder,
  reviewSupplierPriceRevision,
} from "../services/purchasing-service";
import {
  listOrGetPurchaseOrders,
  openPurchasingWorkspace,
} from "../services/read-service";
import type { BusinessToolDeps } from "./inventory-tools";
import { runTenantReadTool, runTenantWriteTool } from "./runtime";

function displayPaisa(amount:number) {
  const digits = String(amount).padStart(3,"0");
  return digits.slice(0,-2) + "." + digits.slice(-2);
}

const poLineSchema = z.strictObject({
  poLineId: z.string().min(1).max(80).optional().describe("Existing line on edits. Supply for repeated products with the same pack."),
  productId: z.string().min(1).max(80).describe("Product ID."),
  packIdOrName: z.string().min(1).max(80).describe("Pack ID or pack name."),
  orderedPackQty: z.number().int().min(1).describe("Positive integer pack quantity."),
  unitPackCostPaisa: z.number().int().min(0).describe("Unit pack cost in integer paisa (1 PKR = 100 paisa)."),
});

// Positive line amounts make the running total monotone. Reject overflow
// before generating an edit confirmation with a rounded financial amount.
const orderLines = z.array(poLineSchema).min(1).max(50).refine(
  lines => Number.isSafeInteger(lines.reduce(
    (sum, line) => sum + line.orderedPackQty * line.unitPackCostPaisa, 0
  )),
  "Order total exceeds safe integer paisa."
);

export function registerPurchasingTools(server: McpServer, deps: BusinessToolDeps): void {
  // #19 open_purchasing_workspace
  server.registerTool(
    "open_purchasing_workspace",
    {
      _meta: { ui: {resourceUri:"ui://stockroom/buy.html"} },
      title: "Open Purchasing Workspace",
      description:
        "Load reorder recommendations (including confirmed inbound stock), supplier lead times, supplier prices, and remaining monthly budget in Asia/Karachi.",
      inputSchema: z.strictObject({
        textCursor:z.number().int().nonnegative().optional(),search:z.string().max(120).optional(),catalog:z.boolean().optional(),limit:z.number().int().min(1).max(50).optional(),supplierSearch:z.string().max(120).optional(),supplierCursor:z.string().max(32).optional(),cursor:z.string().max(32).optional(),
        productId: z.string().max(80).optional().describe("Optional product ID to focus recommendations."),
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
        capability: "budgets:read",
        action: "opening purchasing workspace",
        fn: async (client, live) => {
          const data = await openPurchasingWorkspace(client, live, args);
          return present("buy",live,deps.tokenScopes,args,data,"");
        },
      })
  );

  // #20 list_or_get_purchase_orders
  server.registerTool(
    "list_or_get_purchase_orders",
    {
      _meta: { ui: {resourceUri:"ui://stockroom/orders.html"} },
      title: "List or Get Purchase Orders",
      description:
        "List purchase orders or inspect full details (lines, receipts, approvals, and price revisions) for one purchaseOrderId. Financial fields are redacted for warehouse roles.",
      inputSchema: z.strictObject({
        textCursor:z.number().int().nonnegative().optional(),historyCursor:z.string().max(32).optional(),cursor:z.string().max(32).optional(),overdueOnly:z.boolean().optional(),
        purchaseOrderId: z.string().max(80).optional().describe("Optional PO ID for full detail view."),
        status: z
          .enum(["draft", "pending_approval", "approved", "placed", "partially_received", "received", "rejected", "cancelled", "partially_received_cancelled"])
          .optional()
          .describe("Filter by PO status."),
        supplierId: z.string().max(80).optional().describe("Filter by supplier ID."),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum POs to return (1-50)."),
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
        action: "listing purchase orders",
        fn: async (client, live) => {
          const data = await listOrGetPurchaseOrders(client, live, args);
          return present("orders",live,deps.tokenScopes,args,data,"");
        },
      })
  );

  // #21 create_purchase_order
  server.registerTool(
    "create_purchase_order",
    {
      title: "Create Purchase Order Draft",
      description: "Create a new draft purchase order (does not consume monthly budget until placed).",
      inputSchema: z.strictObject({
        supplierId: z.string().min(1).max(80).describe("Supplier ID."),
        expectedDeliveryDate: z.string().max(20).optional().describe("Expected delivery date (YYYY-MM-DD)."),
        lines: orderLines.describe("Order lines."),
        viewKey:z.string().max(128).optional(),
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
        capability: "purchase_orders:create_routine",
        action: "creating purchase order draft",
        toolName: "create_purchase_order",
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live) => {
          const po = await createPurchaseOrderDraft(client, live, {
            supplierId: args.supplierId,
            expectedDeliveryDate: args.expectedDeliveryDate,
            lines: args.lines,
          });
          return {
            text: `Created draft purchase order ${po.purchaseOrderId} (${po.lineCount} line(s)). Use decide_purchase_order(action="place") to place it.`,
            structuredContent: po,
          };
        },
      })
  );

  // #22 edit_purchase_order
  server.registerTool(
    "edit_purchase_order",
    {
      title: "Edit Purchase Order",
      description:
        "Update an existing draft, pending_approval, or approved purchase order. Editing a pending/approved PO resets status to draft and invalidates stale approvals. Requires confirmation.",
      inputSchema: z.strictObject({
        expectedVersion: z.number().int().positive(),
        purchaseOrderId: z.string().trim().min(1).max(80).describe("Purchase order ID to edit."),
        supplierId: z.string().min(1).max(80).describe("Supplier ID."),
        expectedDeliveryDate: z.string().max(20).optional().describe("Expected delivery date (YYYY-MM-DD)."),
        lines: orderLines.describe("Updated order lines."),
        viewKey:z.string().max(128).optional(),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const totalPaisa = args.lines.reduce((s, l) => s + l.orderedPackQty * l.unitPackCostPaisa, 0);
      return runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write"],
        capability: "purchase_orders:create_routine",
        action: "editing purchase order",
        toolName: "edit_purchase_order",
        workflowPurchaseOrderId: args.purchaseOrderId,
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: {
            purchaseOrderId: args.purchaseOrderId,
            supplierId: args.supplierId,
            expectedDeliveryDate: args.expectedDeliveryDate ?? null,
            lines: args.lines,
          },
          confirmationToken: args.confirmationToken,
          confirmText: args.confirmText,
          expectedWord: "CONFIRM",
          summary: `Company "${deps.tenant.companyName}": update PO ${args.purchaseOrderId} (supplier ${args.supplierId}, ${args.lines.length} line(s), total PKR ${displayPaisa(totalPaisa)}, v${args.expectedVersion}). Any prior approval will be invalidated.`,
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live) => {
          const po = await createPurchaseOrderDraft(client, live, {
            expectedVersion: args.expectedVersion,
            purchaseOrderId: args.purchaseOrderId,
            supplierId: args.supplierId,
            expectedDeliveryDate: args.expectedDeliveryDate,
            lines: args.lines,
          });
          return {
            text: `Updated PO ${po.purchaseOrderId} -> status=${po.status}.`,
            structuredContent: po,
          };
        },
      });
    }
  );

  // #23 decide_purchase_order
  server.registerTool(
    "decide_purchase_order",
    {
      title: "Place, Approve, Reject, or Cancel Purchase Order",
      description:
        "Execute a lifecycle decision on a purchase order: place a draft, owner-approve or reject a pending PO (with explicit over-budget overrun authorization when required), or cancel a PO. Requires confirmation.",
      inputSchema: z.strictObject({
        purchaseOrderId: z.string().min(1).max(80).describe("Purchase order ID."),
        action: z.enum(["place", "approve", "reject", "cancel"]).describe("Lifecycle action."),
        expectedVersion: z.number().int().min(1).describe("Version of the reviewed PO. Refresh after any edit or receipt."),
        reason: z.string().max(400).optional().describe("Decision or cancellation reason (required for approve, reject, cancel)."),
        approveOverBudget: z.boolean().optional().describe("Explicit owner authorization for monthly budget overrun."),
        approvedOverrunPaisa: z.number().int().min(1).optional().describe("Exact overrun amount in paisa authorized by the owner."),
        viewKey:z.string().max(128).optional(),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      let decisionTime: Date;
      const cap =
        args.action === "place"
          ? "purchase_orders:create_routine"
          : args.action === "approve" || args.action === "reject"
            ? "purchase_orders:approve_exception"
            : "purchase_orders:cancel_routine";
      const scope =
        args.action === "approve" || args.action === "reject"
          ? ["tools:write", "tools:admin"]
          : args.action === "cancel"
            ? ["tools:write", "tools:destructive"]
            : ["tools:write"];
      const word =
        args.action === "place"
          ? "PLACE"
          : args.action === "approve"
            ? "APPROVE"
            : args.action === "reject"
              ? "REJECT"
              : "CANCEL";

      return runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: scope,
        capability: cap,
        action: `${args.action} purchase order`,
        toolName: "decide_purchase_order",
        workflowPurchaseOrderId: args.purchaseOrderId,
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: {
            purchaseOrderId: args.purchaseOrderId,
            action: args.action,
            expectedVersion: args.expectedVersion ?? null,
            reason: args.reason ?? null,
            approveOverBudget: args.approveOverBudget ?? false,
            approvedOverrunPaisa: args.approvedOverrunPaisa ?? null,
          },
          confirmationToken: args.confirmationToken,
          confirmText: args.confirmText,
          review: async (client, live) => {
            if (args.action !== "place" && !args.reason?.trim()) throw new DomainValidationError("A reason is required for this decision.");
            if (args.action !== "approve" && (args.approveOverBudget || args.approvedOverrunPaisa !== undefined))
              throw new DomainValidationError("Overrun authorization is only valid for approval.");
            const { rows } = await client.query(`SELECT p.version, p.total_paisa, p.supplier_id, s.name,
              p.expected_delivery_date::text AS due, p.status,
              (SELECT count(*) FROM public.purchase_order_lines l
               WHERE l.org_id=p.org_id AND l.purchase_order_id=p.id) AS lines
              FROM public.purchase_orders p JOIN public.suppliers s ON s.org_id=p.org_id AND s.id=p.supplier_id
              WHERE p.org_id=$1 AND p.id=$2 FOR UPDATE OF p, s`, [live.orgId,args.purchaseOrderId]);
            const po = rows[0];
            if (!po) throw new DomainNotFoundError("Purchase order unavailable");
            decisionTime = new Date();
            const financial = args.action === "approve" || args.action === "place"
              ? await financialReview(client,live,args,decisionTime) : "";
            return `${financial} Supplier ${po.name} (${po.supplier_id}), ${po.lines} lines, PKR ${displayPaisa(Number(po.total_paisa))}, ${po.status}, v${po.version}, due ${po.due ?? "unspecified"}. Reviewed v${args.expectedVersion}.`;
          },
          expectedWord: word,
          summary: `Company "${deps.tenant.companyName}": ${args.action.toUpperCase()} purchase order ${args.purchaseOrderId}${args.approveOverBudget ? ` (with explicit over-budget authorization of ${args.approvedOverrunPaisa ?? 0} paisa)` : ""}. Reason: ${args.reason ?? "routine placement"}.`,
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live, idemKey) => {
          if (args.action === "place") {
            const res = await placePurchaseOrder(client, live, {
              placedAt: decisionTime,
              expectedVersion: args.expectedVersion,
              purchaseOrderId: args.purchaseOrderId,
              idempotencyKey: idemKey,
            });
            return {
              text: `PO ${res.result.purchaseOrderId} -> ${res.result.status}.`,
              structuredContent: res,
            };
          }
          if (args.action === "cancel") {
            const res = await cancelPurchaseOrder(client, live, {
              expectedVersion: args.expectedVersion,
              purchaseOrderId: args.purchaseOrderId,
              reason: args.reason ?? "",
              idempotencyKey: idemKey,
            });
            return {
              text: `PO ${res.result.purchaseOrderId} -> ${res.result.status}.`,
              structuredContent: res,
            };
          }
          const res = await reviewPurchaseOrder(client, live, {
            reviewedAt: decisionTime,
            purchaseOrderId: args.purchaseOrderId,
            expectedVersion: args.expectedVersion,
            decision: args.action === "approve" ? "approved" : "rejected",
            reason: args.reason ?? "",
            approveOverBudget: args.approveOverBudget,
            approvedOverrunPaisa: args.approvedOverrunPaisa,
            idempotencyKey: idemKey,
          });
          return {
            text: `PO ${res.result.purchaseOrderId} -> ${res.result.status}.`,
            structuredContent: res,
          };
        },
      });
    }
  );

  // #24 record_receipt
  server.registerTool(
    "record_receipt",
    {
      title: "Record Operational Goods Receipt",
      description:
        "Record physical accepted and damaged pack quantities against a placed or partially received purchase order. Damaged stock is quarantined automatically. No financial/price fields are accepted. Requires confirmation.",
      inputSchema: z.strictObject({
        purchaseOrderId: z.string().min(1).max(80).describe("Purchase order ID."),
        expectedVersion:z.number().int().positive().optional().describe("Version reviewed before receiving."),
        notes: z.string().max(400).optional().describe("Optional delivery note."),
        lines: z
          .array(
            z.strictObject({
              poLineId: z.string().min(1).max(80).describe("PO line ID."),
              acceptedPackQty: z.number().int().min(0).describe("Accepted sellable pack quantity."),
              damagedPackQty: z.number().int().min(0).describe("Damaged pack quantity (quarantined immediately)."),
              supplierBatchNo: z.string().min(1).max(120).describe("Supplier batch identifier."),
              expiryDate: z.string().max(20).optional().describe("Expiry date (YYYY-MM-DD), if applicable."),
              storageAreaId: z.string().max(80).optional().describe("Storage area ID."),
            })
          )
          .min(1)
          .max(50)
          .describe("Received line quantities."),
        viewKey:z.string().max(128).optional(),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      let reviewedAt: Date;
      return runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write"],
        capability: "receipts:write",
        action: "recording goods receipt",
        toolName: "record_receipt",
        workflowPurchaseOrderId: args.purchaseOrderId,
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: {purchaseOrderId:args.purchaseOrderId},
          confirmationToken: args.confirmationToken, confirmText: args.confirmText,
          expectedWord: "RECEIVE",
          summary: `Company "${deps.tenant.companyName}": confirm receipt ${args.purchaseOrderId}.`,
          review: (client,live) => receiptReview(client,live,args,reviewedAt = new Date()),
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live, idemKey) => {
          const res = await recordGoodsReceipt(client, live, {
            purchaseOrderId: args.purchaseOrderId,
            notes: args.notes,
            receivedAt: reviewedAt,
            lines: args.lines,
            idempotencyKey: idemKey,
          });
          return {
            text: `Recorded receipt ${res.result.receiptId} against PO ${res.result.purchaseOrderId} -> status=${res.result.status}, outstandingBaseQty=${res.result.outstandingBaseQty}, damagedBaseQty=${res.result.damagedBaseQty}.`,
            structuredContent: res,
          };
        },
      });
    }
  );

  // #25 propose_price_revision
  server.registerTool(
    "propose_price_revision",
    {
      title: "Propose Supplier Price Revision",
      description:
        "Propose a supplier price revision for a specific_receipt, remaining_quantity, or entire_line. Bound to the current PO/line/receipt snapshot. Requires confirmation.",
      inputSchema: z.strictObject({
        purchaseOrderId: z.string().min(1).max(80).describe("Purchase order ID."),
        poLineId: z.string().min(1).max(80).describe("PO line ID."),
        receiptLineId: z.string().min(1).max(80).optional().describe("Required for multiple batches on one line."),
        receiptId: z.string().max(80).optional().describe("Required when scope is specific_receipt."),
        scope: z.enum(["specific_receipt", "remaining_quantity", "entire_line"]).describe("Financial revision scope."),
        proposedUnitPackCostPaisa: z.number().int().min(0).describe("Proposed unit pack cost in integer paisa."),
        reason: z.string().min(1).max(400).describe("Reason for supplier price change."),
        viewKey:z.string().max(128).optional(),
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
        requiredScopes: ["tools:write"],
        capability: "price_revisions:propose",
        action: "proposing price revision",
        toolName: "propose_price_revision",
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: {
            purchaseOrderId: args.purchaseOrderId,
            poLineId: args.poLineId,
            receiptLineId: args.receiptLineId,
            receiptId: args.receiptId ?? null,
            scope: args.scope,
            proposedUnitPackCostPaisa: args.proposedUnitPackCostPaisa,
            reason: args.reason,
          },
          confirmationToken: args.confirmationToken,
          confirmText: args.confirmText,
          expectedWord: "PROPOSE",
          summary: `Company "${deps.tenant.companyName}": propose ${args.scope} price revision on PO ${args.purchaseOrderId} line ${args.poLineId} receipt ${args.receiptId ?? "-"} batch line ${args.receiptLineId ?? "-"} to ${args.proposedUnitPackCostPaisa} paisa/pack. Reason: ${args.reason}.`,
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live) => {
          const res = await proposeSupplierPriceRevision(client, live, {
            purchaseOrderId: args.purchaseOrderId,
            poLineId: args.poLineId,
            receiptLineId: args.receiptLineId,
            receiptId: args.receiptId,
            scope: args.scope,
            proposedUnitPackCostPaisa: args.proposedUnitPackCostPaisa,
            reason: args.reason,
          });
          return {
            text: `Proposed price revision ${res.revisionId} (${args.scope}): delta=${res.deltaPaisa} paisa (spent=${res.spentDeltaPaisa}, committed=${res.committedDeltaPaisa}), awaiting owner approval.`,
            structuredContent: res,
          };
        },
      })
  );

  // #26 decide_price_revision
  server.registerTool(
    "decide_price_revision",
    {
      title: "Approve or Reject Supplier Price Revision",
      description:
        "Owner-only approval or rejection of a pending supplier price revision. Rejects stale proposals if PO/line/receipt changed since proposal, and requires explicit over-budget authorization when exceeding remaining budget. Requires confirmation.",
      inputSchema: z.strictObject({
        revisionId: z.string().min(1).max(80).describe("Price revision ID."),
        decision: z.enum(["approved", "rejected"]).describe("Owner decision."),
        reason: z.string().min(1).max(400).describe("Approval or rejection rationale."),
        approveOverBudget: z.boolean().optional().describe("Explicit owner authorization if revision exceeds remaining budget."),
        approvedOverrunPaisa: z.number().int().min(1).optional().describe("Exact overrun amount in paisa authorized."),
        viewKey:z.string().max(128).optional(),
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
        capability: "price_revisions:approve",
        action: "deciding price revision",
        toolName: "decide_price_revision",
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: {
            revisionId: args.revisionId,
            decision: args.decision,
            reason: args.reason,
            approveOverBudget: args.approveOverBudget ?? false,
            approvedOverrunPaisa: args.approvedOverrunPaisa ?? null,
          },
          confirmationToken: args.confirmationToken,
          confirmText: args.confirmText,
          review: async (client, live) => {
            if (args.decision !== "approved" && (args.approveOverBudget || args.approvedOverrunPaisa !== undefined))
              throw new DomainValidationError("Overrun authorization is only valid for approval.");
            return financialReview(client,live,args,new Date());
          },
          expectedWord: args.decision === "approved" ? "APPROVE" : "REJECT",
          summary: `Company "${deps.tenant.companyName}": ${args.decision} price revision ${args.revisionId}. Authorized overrun: ${args.approveOverBudget ? args.approvedOverrunPaisa : "none"} paisa. Reason: ${args.reason}.`,
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live, idemKey) => {
          const res = await reviewSupplierPriceRevision(client, live, {
            revisionId: args.revisionId,
            decision: args.decision,
            reason: args.reason,
            approveOverBudget: args.approveOverBudget,
            approvedOverrunPaisa: args.approvedOverrunPaisa,
            idempotencyKey: idemKey,
          });
          return {
            text: `Price revision ${res.result.revisionId} -> ${res.result.status}.`,
            structuredContent: res,
          };
        },
      })
  );
}
