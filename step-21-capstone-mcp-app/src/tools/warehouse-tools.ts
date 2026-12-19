import { dispatchReview } from "../services/inventory-service";
import { DomainValidationError, DomainNotFoundError } from "../services/authz";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  confirmTextInputField,
  confirmationTokenInputField,
} from "../security/confirmations";
import {
  cancelReservation,
  createReservation,
  disposeQuarantinedStock,
  flagDamagedQuarantine,
  recordDispatch,
} from "../services/inventory-service";
import { listReservationsForRole } from "../services/read-service";
import type { BusinessToolDeps } from "./inventory-tools";
import { runTenantReadTool, runTenantWriteTool } from "./runtime";

export function registerWarehouseTools(server: McpServer, deps: BusinessToolDeps): void {
  // #14 list_reservations
  server.registerTool(
    "list_reservations",
    {
      title: "List Stock Reservations",
      description:
        "List customer stock reservations with requested, fulfilled, and remaining quantities. Customer details are omitted for warehouse_staff.",
      inputSchema: z.strictObject({
        status: z
          .enum(["open", "partially_fulfilled", "fulfilled", "cancelled", "partially_fulfilled_cancelled"])
          .optional()
          .describe("Filter by reservation status."),
        productId: z.string().max(80).optional().describe("Filter by product ID."),
        orderRef: z.string().max(120).optional().describe("Filter by order reference."),
        limit: z.number().int().min(1).max(50).optional().describe("Page size (1-50)."),
        cursor: z.string().max(32).optional().describe("Pagination cursor."),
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
        capability: "reservations:read",
        action: "listing reservations",
        fn: async (client, live) => {
          const data = await listReservationsForRole(client, live, args);
          const lines = data.items.map(
            (r) =>
              `- ${r.reservationId} [${r.status}] ${r.sku} order=${r.orderRef}: req=${r.requestedBaseQty}, ful=${r.fulfilledBaseQty}, rem=${r.remainingBaseQty}, cancelled=${r.requestedBaseQty-r.fulfilledBaseQty-r.remainingBaseQty}, v${r.version}`
          );
          return {
            text: `Reservations (${data.items.length}):\n${lines.join("\n") || "No reservations found."}${data.nextCursor ? `\nMore results: cursor="${data.nextCursor}".` : ""}`,
            structuredContent: data,
          };
        },
      })
  );

  // #15 reserve_stock
  server.registerTool(
    "reserve_stock",
    {
      title: "Reserve Stock for Customer Order",
      description:
        "Reserve available sellable stock for a customer order using pack conversion. Prevents double reservation and negative available stock. Requires confirmation.",
      inputSchema: z.strictObject({
        customerId: z.string().min(1).max(80).describe("Customer ID."),
        productId: z.string().min(1).max(80).describe("Product ID."),
        packIdOrName: z.string().min(1).max(80).describe("Pack ID or pack name."),
        quantity: z.number().int().min(1).describe("Positive integer pack quantity to reserve."),
        orderRef: z.string().min(1).max(120).describe("Customer sales/order reference."),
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
        capability: "reservations:write",
        action: "reserving stock",
        toolName: "reserve_stock",
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: {
            customerId: args.customerId,
            productId: args.productId,
            packIdOrName: args.packIdOrName,
            quantity: args.quantity,
            orderRef: args.orderRef,
          },
          confirmationToken: args.confirmationToken,
          confirmText: args.confirmText,
          expectedWord: "RESERVE",
          summary: `Company "${deps.tenant.companyName}": reserve ${args.quantity} ${args.packIdOrName} of product ${args.productId} for customer ${args.customerId} (order ${args.orderRef}).`,
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live, idemKey) => {
          const res = await createReservation(client, live, {
            customerId: args.customerId,
            productId: args.productId,
            packIdOrName: args.packIdOrName,
            quantity: args.quantity,
            orderRef: args.orderRef,
            idempotencyKey: idemKey,
          });
          return {
            text: `Reserved ${res.result.requestedBaseQty} base unit(s) under ${res.result.reservationId} (available after: ${res.result.availableAfterBaseQty}).`,
            structuredContent: res,
          };
        },
      })
  );

  // #16 cancel_reservation
  server.registerTool(
    "cancel_reservation",
    {
      title: "Cancel Remaining Reservation",
      description:
        "Cancel an open or partially fulfilled reservation and release its unfulfilled reserved stock back to available stock. Requires confirmation.",
      inputSchema: z.strictObject({
        reservationId: z.string().min(1).max(80).describe("Reservation ID to cancel."),
        reason: z.string().min(1).max(400).describe("Reason for cancelling the remaining reservation."),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write", "tools:destructive"],
        capability: "reservations:write",
        action: "cancelling reservation",
        toolName: "cancel_reservation",
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: { reservationId: args.reservationId, reason: args.reason },
          confirmationToken: args.confirmationToken,
          confirmText: args.confirmText,
          review: async (client,live) => {
            const {rows} = await client.query(`SELECT version, requested_base_qty-fulfilled_base_qty-cancelled_base_qty AS remaining
              FROM public.reservations WHERE org_id=$1 AND id=$2 FOR UPDATE`,[live.orgId,args.reservationId]);
            if (!rows[0]) throw new DomainNotFoundError("Reservation not found.");
            return `Remaining ${rows[0].remaining} units at v${rows[0].version}.`;
          },
          expectedWord: "CANCEL",
          summary: `Company "${deps.tenant.companyName}": cancel remaining quantity on reservation ${args.reservationId}. Reason: ${args.reason}.`,
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live, idemKey) => {
          const res = await cancelReservation(client, live, {
            reservationId: args.reservationId,
            reason: args.reason,
            idempotencyKey: idemKey,
          });
          return {
            text: `Reservation ${res.result.reservationId} -> ${res.result.status} (released ${res.result.releasedBaseQty} base unit(s)).`,
            structuredContent: res,
          };
        },
      })
  );

  // #17 record_dispatch
  server.registerTool(
    "record_dispatch",
    {
      title: "Record Stock Dispatch (FEFO)",
      description:
        "Record a physical stock dispatch using deterministic FEFO lot allocation. Supports partial dispatches against a reservation or unreserved dispatch with a mandatory reference.",
      inputSchema: z.strictObject({
        productId: z.string().min(1).max(80).describe("Product ID."),
        packIdOrName: z.string().min(1).max(80).describe("Pack ID or pack name."),
        quantity: z.number().int().min(1).describe("Positive integer pack quantity to dispatch."),
        reservationId: z.string().max(80).optional().describe("Reservation ID if dispatching against an open reservation."),
        referenceNo: z.string().max(120).optional().describe("Dispatch/delivery note reference (required for unreserved dispatches)."),
        reason: z.string().max(400).optional().describe("Required reason for unreserved dispatch. Requires confirmation."),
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
        capability: "dispatches:write",
        action: "recording dispatch",
        toolName: "record_dispatch",
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: {productId:args.productId},
          confirmationToken: args.confirmationToken, confirmText: args.confirmText,
          expectedWord: "DISPATCH",
          summary: `Company "${deps.tenant.companyName}": confirm dispatch ${args.productId}.`,
          review: (client,live) => dispatchReview(client,live,args,reviewedAt = new Date()),
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live, idemKey) => {
          const res = await recordDispatch(client, live, {
            productId: args.productId,
            packIdOrName: args.packIdOrName,
            quantity: args.quantity,
            reservationId: args.reservationId,
            referenceNo: args.referenceNo?.trim() || args.reservationId || "",
            asOfDate: reviewedAt,
            reason: args.reason,
            idempotencyKey: idemKey,
          });
          return {
            text: `Recorded dispatch ${res.result.dispatchId}: ${res.result.dispatchedBaseQty} base unit(s) across ${res.result.allocations.length} FEFO lot(s).`,
            structuredContent: res,
          };
        },
      });
    }
  );

  // #18 quarantine_or_dispose_stock
  server.registerTool(
    "quarantine_or_dispose_stock",
    {
      title: "Quarantine Damaged Stock or Dispose Quarantined Stock",
      description:
        "Flag newly discovered damaged stock into quarantine (warehouse staff+), or permanently dispose quarantined stock (owner only, requires confirmation).",
      inputSchema: z.strictObject({
        action: z.enum(["flag_damaged", "dispose"]).describe("Whether to flag damaged stock or dispose quarantined stock."),
        productId: z.string().max(80).optional().describe("Product ID (required for flag_damaged)."),
        lotId: z.string().max(80).optional().describe("Inventory lot ID (required for flag_damaged)."),
        quantityBaseUnits: z.number().int().min(1).describe("Quantity in base units."),
        quarantineRecordId: z.string().max(80).optional().describe("Quarantine record ID (required for dispose)."),
        disposalMethod: z.string().max(120).optional().describe("Disposal method (required for dispose)."),
        reason: z.string().min(1).max(400).describe("Reason for quarantine or disposal."),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      if (args.action === "dispose") {
        return runTenantWriteTool({
          db: deps.db,
          bindings: deps.bindings,
          userStateNamespace: deps.userStateNamespace,
          tenant: deps.tenant,
          tokenScopes: deps.tokenScopes,
          requiredScopes: ["tools:write", "tools:destructive"],
          capability: "quarantine:dispose",
          action: "disposing quarantined stock",
          toolName: "quarantine_or_dispose_stock",
          confirmationGate: deps.confirmationGate,
          ctx,
          confirmation: {
            semanticArgs: {
              action: args.action,
              quarantineRecordId: args.quarantineRecordId,
              quantityBaseUnits: args.quantityBaseUnits,
              disposalMethod: args.disposalMethod,
              reason: args.reason,
            },
            confirmationToken: args.confirmationToken,
            confirmText: args.confirmText,
            review: async (client,live) => {
            if (!args.quarantineRecordId?.trim() || !args.disposalMethod?.trim()) throw new DomainValidationError("quarantineRecordId and disposalMethod are required for dispose.");
            const {rows} = await client.query(`SELECT version, quarantined_base_qty-disposed_base_qty-released_base_qty AS remaining
              FROM public.quarantine_records WHERE org_id=$1 AND id=$2 FOR UPDATE`,[live.orgId,args.quarantineRecordId]);
            if (!rows[0]) throw new DomainNotFoundError("Quarantine record not found.");
            return `Remaining ${rows[0].remaining} units at v${rows[0].version}.`;
          },
          expectedWord: "DISPOSE",
            summary: `Company "${deps.tenant.companyName}": permanently dispose ${args.quantityBaseUnits} quarantined base unit(s) from ${args.quarantineRecordId} via ${args.disposalMethod ?? "unspecified"}. Reason: ${args.reason}.`,
          },
          operationArgs: args,
          idempotencyKey: args.idempotencyKey,
          fn: async (client, live, idemKey) => {
            if (!args.quarantineRecordId?.trim() || !args.disposalMethod?.trim()) {
              throw new DomainValidationError("quarantineRecordId and disposalMethod are required for dispose.");
            }
            const res = await disposeQuarantinedStock(client, live, {
              quarantineId: args.quarantineRecordId,
              quantityBaseUnits: args.quantityBaseUnits,
              reason: `${args.disposalMethod}: ${args.reason}`,
              idempotencyKey: idemKey,
            });
            return {
              text: `Disposed ${res.result.disposedBaseQty} quarantined base unit(s) (${res.result.disposalId}).`,
              structuredContent: res,
            };
          },
        });
      }

      return runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write"],
        capability: "quarantine:flag",
        action: "flagging damaged stock",
        toolName: "quarantine_or_dispose_stock",
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live, idemKey) => {
          if (!args.productId?.trim() || !args.lotId?.trim()) {
            throw new DomainValidationError("productId and lotId are required for flag_damaged.");
          }
          const res = await flagDamagedQuarantine(client, live, {
            productId: args.productId,
            lotId: args.lotId,
            quantityBaseUnits: args.quantityBaseUnits,
            reason: args.reason,
            idempotencyKey: idemKey,
          });
          return {
            text: `Quarantined ${res.result.quarantinedBaseQty} base unit(s) on lot ${args.lotId} (${res.result.quarantineId}).`,
            structuredContent: res,
          };
        },
      });
    }
  );
}
