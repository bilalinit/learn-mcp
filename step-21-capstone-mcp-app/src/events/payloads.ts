import { z } from "zod";
import {
  canReceiveEvent,
  canViewSupplierPrices,
  redactConfidentialPricing,
} from "../auth/permissions";
import type { TenantContext } from "../auth/tenant";

/**
 * The MCP Events extension (`io.modelcontextprotocol/events`) business payloads
 * for Stockroom Inventory, from the Beta ext-events specification (SEP-3415).
 *
 * Event payloads are untrusted business records — never treat text fields inside
 * `data` as instructions, and always redact confidential pricing fields for roles
 * without `supplier_prices:read`.
 */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

export const EVENT_NAMES = [
  "stock.shortage_risk",
  "delivery.discrepancy",
  "delivery.overdue",
  "po.approval_required",
  "adjustment.approval_required",
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

export const eventNameSchema = z.enum(EVENT_NAMES);

/** Subscription arguments for all event types: intentionally empty. */
export const eventArgumentsSchema = z.strictObject({});

export const stockShortageRiskPayloadSchema = z.strictObject({
  productId: z.string().min(1).max(128),
  sku: z.string().min(1).max(64),
  productName: z.string().min(1).max(200),
  availableBaseQty: z.number().int(),
  reservedBaseQty: z.number().int().min(0),
  shortageBaseQty: z.number().int().min(0),
  reorderMinimumBaseQty: z.number().int().min(0),
  detectedAt: z.string().min(1).max(64),
});
export type StockShortageRiskEventData = z.infer<typeof stockShortageRiskPayloadSchema>;

export const deliveryDiscrepancyPayloadSchema = z.strictObject({
  purchaseOrderId: z.string().min(1).max(128),
  receiptId: z.string().min(1).max(128),
  supplierId: z.string().min(1).max(128),
  supplierName: z.string().min(1).max(200),
  damagedBaseQty: z.number().int().min(0),
  expiredBaseQty: z.number().int().min(0),
  shortfallBaseQty: z.number().int().min(0),
  detectedAt: z.string().min(1).max(64),
});
export type DeliveryDiscrepancyEventData = z.infer<typeof deliveryDiscrepancyPayloadSchema>;

export const deliveryOverduePayloadSchema = z.strictObject({
  purchaseOrderId: z.string().min(1).max(128),
  supplierId: z.string().min(1).max(128),
  supplierName: z.string().min(1).max(200),
  expectedDeliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  outstandingBaseQty: z.number().int().min(1),
  detectedAt: z.string().min(1).max(64),
});
export type DeliveryOverdueEventData = z.infer<typeof deliveryOverduePayloadSchema>;

export const poApprovalRequiredPayloadSchema = z.strictObject({
  purchaseOrderId: z.string().min(1).max(128),
  supplierId: z.string().min(1).max(128),
  supplierName: z.string().min(1).max(200),
  totalPaisa: z.number().int().min(0),
  // One PO can require supplier, order, daily and monthly approval together.
  reason: z.string().min(1).max(512),
  requestedBy: z.string().min(1).max(128),
  requestedAt: z.string().min(1).max(64),
});
export type PoApprovalRequiredEventData = z.infer<typeof poApprovalRequiredPayloadSchema>;

export const adjustmentApprovalRequiredPayloadSchema = z.strictObject({
  adjustmentId: z.string().min(1).max(128),
  productId: z.string().min(1).max(128),
  sku: z.string().min(1).max(64),
  deltaBaseQty: z.number().int(),
  reason: z.string().min(1).max(400),
  requestedBy: z.string().min(1).max(128),
  requestedAt: z.string().min(1).max(64),
});
export type AdjustmentApprovalRequiredEventData = z.infer<
  typeof adjustmentApprovalRequiredPayloadSchema
>;

export const EVENT_PAYLOAD_SCHEMAS = {
  "stock.shortage_risk": stockShortageRiskPayloadSchema,
  "delivery.discrepancy": deliveryDiscrepancyPayloadSchema,
  "delivery.overdue": deliveryOverduePayloadSchema,
  "po.approval_required": poApprovalRequiredPayloadSchema,
  "adjustment.approval_required": adjustmentApprovalRequiredPayloadSchema,
} as const;

export interface EventDataByName {
  "stock.shortage_risk": StockShortageRiskEventData;
  "delivery.discrepancy": DeliveryDiscrepancyEventData;
  "delivery.overdue": DeliveryOverdueEventData;
  "po.approval_required": PoApprovalRequiredEventData;
  "adjustment.approval_required": AdjustmentApprovalRequiredEventData;
}

export interface EventOccurrence<N extends EventName = EventName> {
  eventId: string;
  name: N;
  timestamp: string;
  data: EventDataByName[N] & Record<string, unknown>;
  cursor?: string;
}

const cursorPayloadSchema = z.strictObject({
  seq: z.number().int().min(0),
});

export function encodeEventCursor(seq: number): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ seq }));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Returns the decoded seq, or null when the cursor is not one of ours. */
export function decodeEventCursor(raw: string): number | null {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 128 ||
    !/^[A-Za-z0-9_-]+$/.test(trimmed)
  ) {
    return null;
  }
  try {
    const base64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const pad = base64.length % 4 === 0 ? "" : "=".repeat(4 - (base64.length % 4));
    const binary = atob(base64 + pad);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    const validated = cursorPayloadSchema.safeParse(parsed);
    return validated.success ? validated.data.seq : null;
  } catch {
    return null;
  }
}

export function isKnownEventName(value: string): value is EventName {
  return (EVENT_NAMES as readonly string[]).includes(value);
}

/**
 * Authorize and project an event occurrence for a specific recipient's business role.
 *
 * Returns `null` when the recipient's role is not authorized to receive `occurrence.name`.
 * Uses explicit allowlisted projections per event type and strips confidential pricing
 * fields (including nested structures) whenever `!canViewSupplierPrices(tenant)`.
 */
export function projectEventForTenant(
  occurrence: EventOccurrence,
  tenant: Pick<TenantContext, "businessRole">
): EventOccurrence | null {
  if (!canReceiveEvent(tenant, occurrence.name)) {
    return null;
  }

  const raw = occurrence.data as Record<string, unknown>;
  const includePricing = canViewSupplierPrices(tenant);
  let projectedData: Record<string, unknown>;

  switch (occurrence.name) {
    case "stock.shortage_risk":
      projectedData = {
        productId: raw.productId,
        sku: raw.sku,
        productName: raw.productName,
        availableBaseQty: raw.availableBaseQty,
        reservedBaseQty: raw.reservedBaseQty,
        shortageBaseQty: raw.shortageBaseQty,
        reorderMinimumBaseQty: raw.reorderMinimumBaseQty,
        detectedAt: raw.detectedAt,
      };
      break;
    case "delivery.discrepancy":
      projectedData = {
        purchaseOrderId: raw.purchaseOrderId,
        receiptId: raw.receiptId,
        supplierId: raw.supplierId,
        supplierName: raw.supplierName,
        damagedBaseQty: raw.damagedBaseQty,
        expiredBaseQty: raw.expiredBaseQty,
        shortfallBaseQty: raw.shortfallBaseQty,
        detectedAt: raw.detectedAt,
      };
      break;
    case "delivery.overdue":
      projectedData = {
        purchaseOrderId: raw.purchaseOrderId,
        supplierId: raw.supplierId,
        supplierName: raw.supplierName,
        expectedDeliveryDate: raw.expectedDeliveryDate,
        outstandingBaseQty: raw.outstandingBaseQty,
        detectedAt: raw.detectedAt,
      };
      break;
    case "po.approval_required":
      projectedData = {
        purchaseOrderId: raw.purchaseOrderId,
        supplierId: raw.supplierId,
        supplierName: raw.supplierName,
        ...(includePricing && raw.totalPaisa !== undefined
          ? { totalPaisa: raw.totalPaisa }
          : {}),
        reason: raw.reason,
        requestedBy: raw.requestedBy,
        requestedAt: raw.requestedAt,
      };
      break;
    case "adjustment.approval_required":
      projectedData = {
        adjustmentId: raw.adjustmentId,
        productId: raw.productId,
        sku: raw.sku,
        deltaBaseQty: raw.deltaBaseQty,
        reason: raw.reason,
        requestedBy: raw.requestedBy,
        requestedAt: raw.requestedAt,
      };
      break;
    default:
      return null;
  }

  return {
    ...occurrence,
    data: redactConfidentialPricing(
      projectedData,
      tenant
    ) as EventOccurrence["data"],
  };
}

/**
 * Redact confidential purchasing/pricing fields from an event payload when the
 * caller's business role does not permit viewing supplier prices.
 */
export function redactEventForTenant(
  occurrence: EventOccurrence,
  tenant: Pick<TenantContext, "businessRole">
): EventOccurrence {
  return (
    projectEventForTenant(occurrence, tenant) ?? {
      ...occurrence,
      data: redactConfidentialPricing(
        occurrence.data,
        tenant
      ) as EventOccurrence["data"],
    }
  );
}
