import { z } from "zod";

const str = z.string(),
  num = z.number().int(),
  qty = num.nonnegative(),
  flag = z.boolean();
const page = { totalCount: qty, nextCursor: str.nullable() };
const pack = z.object({ id: str, packName: str, baseUnitMultiplier: qty.positive() });
const lot = z.object({
  lotId: str,
  supplierBatchNo: str,
  expiryDate: str.nullable(),
  storageAreaId: str.nullable(),
  storageAreaName: str.nullable(),
  physicalBaseQty: qty,
  quarantinedBaseQty: qty,
});
const line = z.object({
  poLineId: str,
  productId: str,
  sku: str,
  productName: str,
  baseUnit: str,
  packId: str.nullable(),
  packName: str,
  packMultiplier: qty.positive(),
  orderedPackQty: qty,
  orderedBaseQty: qty,
  receivedAcceptedBaseQty: qty,
  receivedDamagedBaseQty: qty,
  cancelledBaseQty: qty,
  outstandingBaseQty: qty,
  unitPackCostPaisa: qty.optional(),
  lineTotalPaisa: qty.optional(),
});
const revision = z.object({
  revisionId: str,
  poLineId: str,
  receiptId: str.nullable(),
  receiptLineId: str.nullish(),
  scope: str,
  status: str,
  reason: str,
  originalUnitPackCostPaisa: qty,
  proposedUnitPackCostPaisa: qty,
  deltaPaisa: num,
});

export const widgetStateMetaSchema = z.object({
  companyName: str,
  contextKey: str,
  actions: z.array(str),
  filters: z.record(str, z.union([str, num, flag])),
  uiState: z.enum(["ready", "empty", "permission_denied", "error"]),
  role: z.enum([
    "owner",
    "warehouse_supervisor",
    "warehouse_staff",
    "administrator",
    "purchasing_officer",
  ]),
  redactedFinancials: z.boolean(),
});

// 1. Stock Table Screen (backed by `list_stock`)
export const stockTableContractSchema = z.object({
  businessDate: z.string(),
  categories: z.array(z.object({ id: str, name: str })),
  totalCount: z.number().int().min(0),
  nextCursor: z.string().nullable(),
  items: z.array(
    z.object({
      productId: z.string(),
      sku: z.string(),
      name: z.string(),
      categoryId: str.nullable(),
      lots: z.array(lot).optional(),
      nextMovementCursor: str.nullable().optional(),
      nextLotCursor: str.nullable().optional(),
      history: z.array(z.object({ type: str, delta: num, at: str })).optional(),
      categoryName: z.string().nullable(),
      baseUnit: z.string(),
      reorderMinBaseQty: z.number().int().min(0),
      reorderStatus: z.enum(["ok", "low", "shortage"]),
      physicalBaseQty: z.number().int().min(0),
      sellableBaseQty: z.number().int().min(0),
      reservedBaseQty: z.number().int().min(0),
      availableBaseQty: z.number().int(),
      quarantinedBaseQty: z.number().int().min(0),
      expiredBaseQty: z.number().int().min(0),
      shortageBaseQty: z.number().int().min(0),
      expiringSoon: z.boolean(),
      packs: z.array(
        z.object({
          id: z.string(),
          packName: z.string(),
          baseUnitMultiplier: z.number().int().min(1),
        }),
      ),
    }),
  ),
});

// 2. Reorder & Purchasing Workspace Screen (backed by `open_purchasing_workspace`)
export const purchasingWorkspaceContractSchema = z.object({
  businessDate: z.string(),
  ...page,
  nextSupplierCursor: str.nullable(),
  suppliers: z.array(
    z.object({
      supplierId: str,
      name: str,
      isEstablished: flag,
      defaultLeadTimeDays: qty,
      products: z.array(z.object({ productId: str, leadTimeDays: qty, lastUnitCostPaisa: qty })),
    }),
  ),
  periodMonth: z.string(),
  budget: z.object({
    budgetLimitPaisa: z.number().int().min(0),
    committedPaisa: z.number().int().min(0),
    spentPaisa: z.number().int().min(0),
    remainingPaisa: z.number().int(),
    routinePoLimitPaisa: z.number().int().min(0),
  }),
  pendingPurchaseApprovals: qty.optional(),
  supplyTerms: z.array(z.object({productId:str, supplierName:str, leadTimeDays:qty})).optional(),
  recommendations: z.array(
    z.object({
      productId: z.string(),
      sku: z.string(),
      name: z.string(),
      baseUnit: z.string(),
      availableBaseQty: z.number().int(),
      packs: z.array(pack),
      inboundBaseQty: z.number().int().min(0),
      reorderMinBaseQty: z.number().int().min(0),
      explanation: str.optional(),
      recommendedBaseQty: z.number().int().min(0),
    }),
  ),
});

// 3. Purchase Order Details Card (backed by `list_or_get_purchase_orders`)
export const purchaseOrderDetailsContractSchema = z.object({
  ...page,
  businessDate: str,
  items: z.array(
    z.object({
      nextHistoryCursor: str.nullable().optional(),
      lines: z.array(line).optional(),
      priceRevisions: z.array(revision).optional(),
      approvals: z
        .array(z.object({ decision: str, reason: str.optional(), selfApproved: flag, createdAt: str }))
        .optional(),
      receipts: z.array(z.object({ receiptId: str, batches:z.array(z.object({receiptLineId:str,poLineId:str,batch:str,acceptedBaseQty:qty.optional(),damagedBaseQty:qty.optional()})).optional(), notes: str.optional(), receivedAt: str })).optional(),
      overBudgetAuthorizedPaisa: qty.optional(),
      overBudgetApproved: flag.optional(),
      purchaseOrderId: z.string(),
      supplierId: z.string(),
      supplierName: z.string(),
      status: z.string(),
      supplierEstablished: z.boolean(),
      expectedDeliveryDate: z.string().nullable(),
      requiresOwnerApproval: z.boolean(),
      approvalReason: z.string(),
      version: z.number().int().min(1),
      // Financial fields omitted for warehouse_supervisor, warehouse_staff, administrator
      totalPaisa: z.number().int().optional(),
      committedPaisa: z.number().int().optional(),
      spentPaisa: z.number().int().optional(),
      cancelledPaisa: z.number().int().optional(),
    }),
  ),
});

// 4. Morning KPI Dashboard Screen (backed by `get_dashboard_summary`)
export const morningDashboardContractSchema = z.object({
  role: z.string(),
  companyName: z.string(),
  businessDate: z.string(),
  budget: purchasingWorkspaceContractSchema.shape.budget
    .omit({ routinePoLimitPaisa: true })
    .extend({ periodMonth: str })
    .optional(),
  pendingOrder: z.object({supplierName:str,totalPaisa:qty}).optional(),
  urgentShortages: z.array(
    z.object({
      productId: str,
      sku: str,
      name: str,
      baseUnit: str,
      shortageBaseQty: qty,
      availableBaseQty: qty,
    }),
  ),
  overdueDeliveries: z.array(
    z.object({ purchaseOrderId: str, supplierName: str, expectedDeliveryDate: str }),
  ),
  recentImports: z
    .array(
      z.object({ batchId: str, totalRows: qty, succeededRows: qty, failedRows: qty, createdAt: str }),
    )
    .optional(),
  counts: z.object({
    activeProducts: z.number().int().min(0),
    shortageProducts: z.number().int().min(0),
    lowStockProducts: z.number().int().min(0),
    quarantinedProducts: z.number().int().min(0),
    expiredProducts: z.number().int().min(0),
    openReservations: z.number().int().min(0),
    pendingAdjustments: qty.optional(),
    overdueDeliveries: z.number().int().min(0),
    pendingPurchaseApprovals: z.number().int().min(0).optional(),
  }),
});

export const STAGE_3_WIDGET_CONTRACTS = {
  stock_table: { tool: "list_stock", schema: stockTableContractSchema },
  purchasing_workspace: { tool: "open_purchasing_workspace", schema: purchasingWorkspaceContractSchema },
  purchase_order_details: {
    tool: "list_or_get_purchase_orders",
    schema: purchaseOrderDetailsContractSchema,
  },
  morning_dashboard: { tool: "get_dashboard_summary", schema: morningDashboardContractSchema },
} as const;

export const screenSchema = z
  .discriminatedUnion("screen", [
    stockTableContractSchema.extend({ screen: z.literal("stock"), meta: widgetStateMetaSchema }),
    morningDashboardContractSchema.extend({
      screen: z.literal("dashboard"),
      meta: widgetStateMetaSchema,
    }),
    purchasingWorkspaceContractSchema.extend({ screen: z.literal("buy"), meta: widgetStateMetaSchema }),
    purchaseOrderDetailsContractSchema.extend({
      screen: z.literal("orders"),
      meta: widgetStateMetaSchema,
    }),
  ])
  .superRefine((d, ctx) => {
    // Reject inconsistent presentations on both sides of the MCP bridge.
    const restricted = d.meta.role !== "owner" && d.meta.role !== "purchasing_officer";
    if (
      restricted !== d.meta.redactedFinancials ||
      (d.screen === "dashboard" && (d.role !== d.meta.role || d.companyName !== d.meta.companyName)) ||
      (restricted &&
        (d.screen === "buy" ||
          (d.screen === "dashboard" &&
            (d.pendingOrder !== undefined || d.budget !== undefined || d.counts.pendingPurchaseApprovals !== undefined)) ||
          (d.screen === "orders" &&
            d.items.some(
              (o) =>
                o.totalPaisa !== undefined ||
                o.committedPaisa !== undefined ||
                o.spentPaisa !== undefined ||
                o.cancelledPaisa !== undefined ||
                o.overBudgetAuthorizedPaisa !== undefined ||
                o.overBudgetApproved !== undefined ||
                o.priceRevisions !== undefined ||
                o.approvalReason ||
                o.approvals?.some((a) => a.reason) ||
                o.receipts?.some((r) => r.notes || r.batches) ||
                o.lines?.some(
                  (l) => l.unitPackCostPaisa !== undefined || l.lineTotalPaisa !== undefined,
                ),
            ))))
    ) {
      ctx.addIssue({ code: "custom", message: "Inconsistent role projection" });
    }
  });
export type Screen = z.infer<typeof screenSchema>;
export type View<K extends Screen["screen"]> = Extract<Screen, { screen: K }>;
export const toolsByScreen = {
  stock: "list_stock",
  dashboard: "get_dashboard_summary",
  orders: "list_or_get_purchase_orders",
  buy: "open_purchasing_workspace",
};
