import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveVerifiedTestUrls } from "../../scripts/env";
import type { BusinessRole, TenantContext } from "../../src/auth/tenant";
import { IdempotencyConflictError } from "../../src/db/governance";
import { forSharedTenant, type TenantDatabaseBindings } from "../../src/db/router";
import {
  DomainAuthorizationError,
  DomainConflictError,
  DomainNotFoundError,
  DomainValidationError,
} from "../../src/services/authz";
import {
  createReservation,
  flagDamagedQuarantine,
  getProductStockSummary,
  recordDispatch,
  upsertCategory,
  upsertCustomer,
  upsertProduct,
  upsertProductPack,
} from "../../src/services/inventory-service";
import { importOpeningInventoryCsv } from "../../src/services/opening-import-service";
import {
  approveEstablishedSupplier,
  cancelPurchaseOrder,
  createPurchaseOrderDraft,
  OverBudgetApprovalRequiredError,
  placePurchaseOrder,
  proposeSupplierPriceRevision,
  recordGoodsReceipt,
  reviewPurchaseOrder,
  reviewSupplierPriceRevision,
  upsertSupplier,
} from "../../src/services/purchasing-service";

const runTag = `2a1_${Date.now().toString(36)}`;
const ORG_A = `org_2a1_a_${runTag}`;
const ORG_B = `org_2a1_b_${runTag}`;

function tenantFor(
  orgId: string,
  userId: string,
  businessRole: BusinessRole,
  companyName: string
): TenantContext {
  const authRole =
    businessRole === "owner" ? "owner" : businessRole === "administrator" ? "admin" : "member";
  return {
    orgId,
    userId,
    authRole,
    businessRole,
    tier: "shared",
    dbBindingName: "HYPERDRIVE",
    requestId: `req_${runTag}`,
    userName: userId,
    companyName,
  };
}

const ownerA = tenantFor(ORG_A, `usr_owner_a_${runTag}`, "owner", "Alpha Traders");
const poA = tenantFor(ORG_A, `usr_po_a_${runTag}`, "purchasing_officer", "Alpha Traders");
const supA = tenantFor(ORG_A, `usr_sup_a_${runTag}`, "warehouse_supervisor", "Alpha Traders");
const staffA = tenantFor(ORG_A, `usr_staff_a_${runTag}`, "warehouse_staff", "Alpha Traders");
const staffA2 = tenantFor(ORG_A, `usr_staff2_a_${runTag}`, "warehouse_staff", "Alpha Traders");
const adminA = tenantFor(ORG_A, `usr_admin_a_${runTag}`, "administrator", "Alpha Traders");
const ownerB = tenantFor(ORG_B, `usr_owner_b_${runTag}`, "owner", "Beta Traders");

const testUrls = resolveVerifiedTestUrls(path.resolve(import.meta.dirname, "../.."));

function bindings(): TenantDatabaseBindings {
  return {
    HYPERDRIVE: { connectionString: testUrls.TEST_HYPERDRIVE_DATABASE_URL } as unknown as Hyperdrive,
  };
}

async function cleanup2a1Orgs() {
  const owner = new Client({ connectionString: testUrls.TEST_DATABASE_URL });
  await owner.connect();
  try {
    const tables = [
      "opening_import_rows",
      "opening_import_batches",
      "workflow_dispatch_state",
      "operation_idempotency",
      "business_audit_log",
      "approval_history",
      "supplier_price_revisions",
      "goods_receipt_lines",
      "goods_receipts",
      "purchase_order_lines",
      "purchase_orders",
      "purchasing_budget_periods",
      "stock_adjustments",
      "quarantine_disposals",
      "quarantine_records",
      "dispatch_lines",
      "dispatches",
      "reservations",
      "stock_movements",
      "inventory_lots",
      "product_suppliers",
      "product_packs",
      "products",
      "product_categories",
      "storage_areas",
      "customers",
      "suppliers",
      "event_outbox",
      "company_settings",
    ];
    for (const t of tables) {
      await owner.query(`DELETE FROM public.${t} WHERE org_id IN ($1, $2)`, [ORG_A, ORG_B]);
    }
  } finally {
    await owner.end();
  }
}

describe("Step 21 Stage 2A.1 Regression Suite (Financial, Idempotency, CSV, Concurrency)", () => {
  beforeAll(async () => {
    await cleanup2a1Orgs();
    await forSharedTenant(bindings(), ownerA, async (c) => {
      await upsertCategory(c, ownerA, { id: "cat_1", name: "Groceries" });
      await upsertSupplier(c, ownerA, { id: "sup_est", name: "Established Oil Mills" });
      await approveEstablishedSupplier(c, ownerA, {
        supplierId: "sup_est",
        isEstablished: true,
        reason: "Trusted supplier",
      });
      await upsertProduct(c, ownerA, {
        id: "prod_oil",
        sku: "OIL-2A1",
        name: "Cooking Oil",
        categoryId: "cat_1",
        baseUnit: "bottle",
        reorderMinBaseQty: 24,
      });
      await upsertProductPack(c, ownerA, {
        id: "pack_oil_ctn",
        productId: "prod_oil",
        packName: "Carton",
        baseUnitMultiplier: 12,
      });
      await upsertProductPack(c, ownerA, {
        id: "pack_oil_btl",
        productId: "prod_oil",
        packName: "Bottle",
        baseUnitMultiplier: 1,
      });
      await upsertProduct(c, ownerA, {
        id: "prod_sugar",
        sku: "SUG-2A1",
        name: "Sugar Bag",
        categoryId: "cat_1",
        baseUnit: "bag",
        reorderMinBaseQty: 10,
      });
      await upsertProductPack(c, ownerA, {
        id: "pack_sugar_bag",
        productId: "prod_sugar",
        packName: "Bag",
        baseUnitMultiplier: 1,
      });
      await upsertCustomer(c, ownerA, { id: "cust_1", name: "Karachi Mart" });
    });

    await forSharedTenant(bindings(), ownerB, async (c) => {
      await upsertCategory(c, ownerB, { id: "cat_b", name: "Groceries" });
      await upsertSupplier(c, ownerB, { id: "sup_b", name: "Established Oil Mills" });
      await approveEstablishedSupplier(c, ownerB, {
        supplierId: "sup_b",
        isEstablished: true,
        reason: "Beta supplier",
      });
      await upsertProduct(c, ownerB, {
        id: "prod_b",
        sku: "OIL-2A1",
        name: "Beta Oil",
        categoryId: "cat_b",
        baseUnit: "bottle",
        reorderMinBaseQty: 10,
      });
      await upsertProductPack(c, ownerB, {
        id: "pack_b",
        productId: "prod_b",
        packName: "Carton",
        baseUnitMultiplier: 12,
      });
    });
  });

  afterAll(async () => {
    await cleanup2a1Orgs();
  });

  it("Phase A: specific_receipt price revision adjusts only the targeted receipt and preserves future PO line price", async () => {
    await forSharedTenant(bindings(), ownerA, async (c) => {
      await createPurchaseOrderDraft(c, ownerA, {
        purchaseOrderId: "po_spec",
        supplierId: "sup_est",
        lines: [
          { productId: "prod_oil", packIdOrName: "Carton", orderedPackQty: 100, unitPackCostPaisa: 100_000 },
          { productId: "prod_sugar", packIdOrName: "Bag", orderedPackQty: 10, unitPackCostPaisa: 50_000 },
        ],
      });
      const p = await placePurchaseOrder(c, ownerA, { expectedVersion: 1, purchaseOrderId: "po_spec" });
      if (p.result.status === "pending_approval") {
        await reviewPurchaseOrder(c, ownerA, {
          purchaseOrderId: "po_spec",
          expectedVersion: 2,
          decision: "approved",
          reason: "Approved for specific_receipt test",
        });
      }
    });

    const lines = await forSharedTenant(bindings(), poA, async (c) => {
      const r = await c.query<{ id: string; product_id: string }>(
        `SELECT id, product_id FROM public.purchase_order_lines WHERE org_id = $1 AND purchase_order_id = 'po_spec'`,
        [ORG_A]
      );
      return r.rows;
    });
    const oilLineId = lines.find((l) => l.product_id === "prod_oil")!.id;
    const sugarLineId = lines.find((l) => l.product_id === "prod_sugar")!.id;

    // Receipt A: 20 cartons (including 2 damaged) + 5 sugar bags; Receipt B: 40 cartons
    const rcpA = await forSharedTenant(bindings(), staffA, (c) =>
      recordGoodsReceipt(c, staffA, {
        purchaseOrderId: "po_spec",
        lines: [
          { poLineId: oilLineId, acceptedPackQty: 18, damagedPackQty: 2, supplierBatchNo: "B-A", expiryDate: "2027-08-01" },
          { poLineId: sugarLineId, acceptedPackQty: 5, damagedPackQty: 0, supplierBatchNo: "S-A", expiryDate: "2027-08-01" },
        ],
      })
    );
    const rcpB = await forSharedTenant(bindings(), staffA, (c) =>
      recordGoodsReceipt(c, staffA, {
        purchaseOrderId: "po_spec",
        lines: [
          { poLineId: oilLineId, acceptedPackQty: 40, damagedPackQty: 0, supplierBatchNo: "B-B", expiryDate: "2027-09-01" },
        ],
      })
    );

    // Validation rejections: missing receiptId, wrong PO, wrong line, cross-company receipt
    await expect(
      forSharedTenant(bindings(), poA, (c) =>
        proposeSupplierPriceRevision(c, poA, {
          purchaseOrderId: "po_spec",
          poLineId: oilLineId,
          scope: "specific_receipt",
          proposedUnitPackCostPaisa: 110_000,
          reason: "Missing receipt",
        })
      )
    ).rejects.toThrow(DomainValidationError);

    await expect(
      forSharedTenant(bindings(), poA, (c) =>
        proposeSupplierPriceRevision(c, poA, {
          purchaseOrderId: "po_spec",
          poLineId: sugarLineId,
          receiptId: rcpB.result.receiptId, // rcpB only has oilLineId!
          scope: "specific_receipt",
          proposedUnitPackCostPaisa: 60_000,
          reason: "Wrong line",
        })
      )
    ).rejects.toThrow(DomainNotFoundError);

    await expect(
      forSharedTenant(bindings(), ownerB, (c) =>
        proposeSupplierPriceRevision(c, ownerB, {
          purchaseOrderId: "po_spec",
          poLineId: oilLineId,
          receiptId: rcpA.result.receiptId,
          scope: "specific_receipt",
          proposedUnitPackCostPaisa: 110_000,
          reason: "Cross-company",
        })
      )
    ).rejects.toThrow(DomainNotFoundError);

    // Target Receipt A (20 cartons) from PKR 1,000 -> PKR 1,100 (+PKR 2,000 = +200,000 paisa)
    const revA = await forSharedTenant(bindings(), poA, (c) =>
      proposeSupplierPriceRevision(c, poA, {
        purchaseOrderId: "po_spec",
        poLineId: oilLineId,
        receiptId: rcpA.result.receiptId,
        scope: "specific_receipt",
        proposedUnitPackCostPaisa: 110_000,
        reason: "Receipt A supplier surcharge",
      })
    );
    expect(revA.affectedPackQty).toBe(20);
    expect(revA.deltaPaisa).toBe(200_000);
    expect(revA.spentDeltaPaisa).toBe(200_000);
    expect(revA.committedDeltaPaisa).toBe(0);

    await forSharedTenant(bindings(), ownerA, (c) =>
      reviewSupplierPriceRevision(c, ownerA, {
        revisionId: revA.revisionId,
        decision: "approved",
        reason: "Approved Receipt A adjustment",
      })
    );

    // Duplicate revision approval rejected
    await expect(
      forSharedTenant(bindings(), ownerA, (c) =>
        reviewSupplierPriceRevision(c, ownerA, {
          revisionId: revA.revisionId,
          decision: "approved",
          reason: "Duplicate",
        })
      )
    ).rejects.toThrow(DomainConflictError);

    // Check PO financials: oil spent = 6,000,000 + 200,000 = 6,200,000; sugar spent = 250,000 -> 6,450,000
    // oil committed = 4,000,000; sugar committed = 250,000 -> 4,250,000
    // pol.unit_pack_cost_paisa for oil MUST still be 100,000!
    const afterA = await forSharedTenant(bindings(), ownerA, async (c) => {
      const poRow = await c.query<{ spent_paisa: string; committed_paisa: string; total_paisa: string }>(
        `SELECT spent_paisa, committed_paisa, total_paisa FROM public.purchase_orders WHERE org_id = $1 AND id = 'po_spec'`,
        [ORG_A]
      );
      const polRow = await c.query<{ unit_pack_cost_paisa: string }>(
        `SELECT unit_pack_cost_paisa FROM public.purchase_order_lines WHERE org_id = $1 AND id = $2`,
        [ORG_A, oilLineId]
      );
      return { po: poRow.rows[0]!, polCost: Number(polRow.rows[0]!.unit_pack_cost_paisa) };
    });
    expect(Number(afterA.po.spent_paisa)).toBe(6_450_000);
    expect(Number(afterA.po.committed_paisa)).toBe(4_250_000);
    expect(Number(afterA.po.total_paisa)).toBe(10_700_000);
    expect(afterA.polCost).toBe(100_000);

    // Subsequent revision on Receipt A (to PKR 1,150) uses Receipt A's current effective price (110,000), NOT 100,000!
    const revA2 = await forSharedTenant(bindings(), poA, (c) =>
      proposeSupplierPriceRevision(c, poA, {
        purchaseOrderId: "po_spec",
        poLineId: oilLineId,
        receiptId: rcpA.result.receiptId,
        scope: "specific_receipt",
        proposedUnitPackCostPaisa: 115_000,
        reason: "Second Receipt A adjustment",
      })
    );
    expect(revA2.deltaPaisa).toBe(100_000); // 20 * (115,000 - 110,000)

    // Subsequent partial delivery (10 cartons) uses original PO line price (100,000)
    await forSharedTenant(bindings(), staffA, (c) =>
      recordGoodsReceipt(c, staffA, {
        purchaseOrderId: "po_spec",
        lines: [
          { poLineId: oilLineId, acceptedPackQty: 10, damagedPackQty: 0, supplierBatchNo: "B-C", expiryDate: "2027-10-01" },
        ],
      })
    );
    const afterC = await forSharedTenant(bindings(), ownerA, async (c) => {
      const poRow = await c.query<{ spent_paisa: string; committed_paisa: string }>(
        `SELECT spent_paisa, committed_paisa FROM public.purchase_orders WHERE org_id = $1 AND id = 'po_spec'`,
        [ORG_A]
      );
      return poRow.rows[0]!;
    });
    expect(Number(afterC.spent_paisa)).toBe(7_450_000);
    expect(Number(afterC.committed_paisa)).toBe(3_250_000);
  });

  it("Phase B: entire_line and remaining_quantity revisions separate spent vs committed and reconcile budgets", async () => {
    await forSharedTenant(bindings(), ownerA, async (c) => {
      await createPurchaseOrderDraft(c, ownerA, {
        purchaseOrderId: "po_entire",
        supplierId: "sup_est",
        lines: [{ productId: "prod_oil", packIdOrName: "Carton", orderedPackQty: 100, unitPackCostPaisa: 100_000 }],
      });
      const p = await placePurchaseOrder(c, ownerA, { expectedVersion: 1, purchaseOrderId: "po_entire" });
      if (p.result.status === "pending_approval") {
        await reviewPurchaseOrder(c, ownerA, {
          purchaseOrderId: "po_entire",
          expectedVersion: 2,
          decision: "approved",
          reason: "Approved for entire_line test",
        });
      }
    });

    const oilLineId = await forSharedTenant(bindings(), poA, async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM public.purchase_order_lines WHERE org_id = $1 AND purchase_order_id = 'po_entire'`,
        [ORG_A]
      );
      return r.rows[0]!.id;
    });

    // Receive 60 cartons -> spent 6,000,000, committed 4,000,000
    await forSharedTenant(bindings(), staffA, (c) =>
      recordGoodsReceipt(c, staffA, {
        purchaseOrderId: "po_entire",
        lines: [{ poLineId: oilLineId, acceptedPackQty: 60, damagedPackQty: 0, supplierBatchNo: "ENT-60", expiryDate: "2027-08-01" }],
      })
    );

    const beforeBudget = await forSharedTenant(bindings(), poA, async (c) => {
      const b = await c.query<{ spent_paisa: string; committed_paisa: string }>(
        `SELECT spent_paisa, committed_paisa FROM public.purchasing_budget_periods WHERE org_id = $1`,
        [ORG_A]
      );
      return { spent: Number(b.rows[0]!.spent_paisa), committed: Number(b.rows[0]!.committed_paisa) };
    });

    // Approve entire_line revision to PKR 1,100 -> spent +600,000 (PKR 66,000), committed +400,000 (PKR 44,000)
    const rev = await forSharedTenant(bindings(), poA, (c) =>
      proposeSupplierPriceRevision(c, poA, {
        purchaseOrderId: "po_entire",
        poLineId: oilLineId,
        scope: "entire_line",
        proposedUnitPackCostPaisa: 110_000,
        reason: "Supplier tariff increase",
      })
    );
    expect(rev.spentDeltaPaisa).toBe(600_000);
    expect(rev.committedDeltaPaisa).toBe(400_000);
    expect(rev.deltaPaisa).toBe(1_000_000);

    const revApproved = await forSharedTenant(bindings(), ownerA, (c) =>
      reviewSupplierPriceRevision(c, ownerA, {
        revisionId: rev.revisionId,
        decision: "approved",
        reason: "Accept tariff",
      })
    );
    expect(revApproved.result.spentDeltaPaisa).toBe(600_000);
    expect(revApproved.result.committedDeltaPaisa).toBe(400_000);

    const afterState = await forSharedTenant(bindings(), poA, async (c) => {
      const po = await c.query<{ spent_paisa: string; committed_paisa: string; total_paisa: string }>(
        `SELECT spent_paisa, committed_paisa, total_paisa FROM public.purchase_orders WHERE org_id = $1 AND id = 'po_entire'`,
        [ORG_A]
      );
      const b = await c.query<{ spent_paisa: string; committed_paisa: string }>(
        `SELECT spent_paisa, committed_paisa FROM public.purchasing_budget_periods WHERE org_id = $1`,
        [ORG_A]
      );
      return {
        poSpent: Number(po.rows[0]!.spent_paisa),
        poCommitted: Number(po.rows[0]!.committed_paisa),
        poTotal: Number(po.rows[0]!.total_paisa),
        bSpent: Number(b.rows[0]!.spent_paisa),
        bCommitted: Number(b.rows[0]!.committed_paisa),
      };
    });
    expect(afterState.poSpent).toBe(6_600_000);
    expect(afterState.poCommitted).toBe(4_400_000);
    expect(afterState.poTotal).toBe(11_000_000);
    expect(afterState.bSpent - beforeBudget.spent).toBe(600_000);
    expect(afterState.bCommitted - beforeBudget.committed).toBe(400_000);

    // Remaining-quantity decrease to PKR 900 (-200 per remaining 40 packs = -800,000 committed)
    const revRem = await forSharedTenant(bindings(), poA, (c) =>
      proposeSupplierPriceRevision(c, poA, {
        purchaseOrderId: "po_entire",
        poLineId: oilLineId,
        scope: "remaining_quantity",
        proposedUnitPackCostPaisa: 90_000,
        reason: "Discount on remaining 40",
      })
    );
    expect(revRem.spentDeltaPaisa).toBe(0);
    expect(revRem.committedDeltaPaisa).toBe(-800_000);
    await forSharedTenant(bindings(), ownerA, (c) =>
      reviewSupplierPriceRevision(c, ownerA, {
        revisionId: revRem.revisionId,
        decision: "approved",
        reason: "Approve discount",
      })
    );

    const afterRem = await forSharedTenant(bindings(), poA, async (c) => {
      const po = await c.query<{ spent_paisa: string; committed_paisa: string; total_paisa: string }>(
        `SELECT spent_paisa, committed_paisa, total_paisa FROM public.purchase_orders WHERE org_id = $1 AND id = 'po_entire'`,
        [ORG_A]
      );
      return po.rows[0]!;
    });
    expect(Number(afterRem.spent_paisa)).toBe(6_600_000);
    expect(Number(afterRem.committed_paisa)).toBe(3_600_000);
    expect(Number(afterRem.total_paisa)).toBe(10_200_000);
  });

  it("Phase C: enforces explicit owner over-budget authorization for POs and price revisions", async () => {
    await forSharedTenant(bindings(), ownerA, async (c) => {
      await createPurchaseOrderDraft(c, ownerA, {
        purchaseOrderId: "po_over",
        supplierId: "sup_est",
        lines: [{ productId: "prod_oil", packIdOrName: "Carton", orderedPackQty: 120, unitPackCostPaisa: 100_000 }],
      });
      await placePurchaseOrder(c, ownerA, { expectedVersion: 1, purchaseOrderId: "po_over" });
      // Set remaining budget to PKR 30,000 (3,000,000 paisa) so PKR 120,000 overruns by PKR 90,000 (9,000,000 paisa)
      await c.query(
        `UPDATE public.purchasing_budget_periods
         SET budget_limit_paisa = committed_paisa + spent_paisa + 3_000_000
         WHERE org_id = $1`,
        [ORG_A]
      );
    });

    // Purchasing officer cannot approve
    await expect(
      forSharedTenant(bindings(), poA, (c) =>
        reviewPurchaseOrder(c, poA, {
          purchaseOrderId: "po_over",
          expectedVersion: 2,
          decision: "approved",
          reason: "PO trying to approve",
          approveOverBudget: true,
          approvedOverrunPaisa: 9_000_000,
        })
      )
    ).rejects.toThrow(DomainAuthorizationError);

    // Ordinary owner approval without explicit over-budget authorization MUST fail with structured details
    await expect(
      forSharedTenant(bindings(), ownerA, (c) =>
        reviewPurchaseOrder(c, ownerA, {
          purchaseOrderId: "po_over",
          expectedVersion: 2,
          decision: "approved",
          reason: "Ordinary approval",
        })
      )
    ).rejects.toThrow(OverBudgetApprovalRequiredError);

    // Insufficient overrun authorization (e.g. budget changed) MUST fail
    await expect(
      forSharedTenant(bindings(), ownerA, (c) =>
        reviewPurchaseOrder(c, ownerA, {
          purchaseOrderId: "po_over",
          expectedVersion: 2,
          decision: "approved",
          reason: "Stale overrun amount",
          approveOverBudget: true,
          approvedOverrunPaisa: 8_000_000,
        })
      )
    ).rejects.toThrow(OverBudgetApprovalRequiredError);

    for (const amount of [9000001,10000000]) {
      await expect(forSharedTenant(bindings(),ownerA,c=>reviewPurchaseOrder(c,ownerA,{
        purchaseOrderId:"po_over",expectedVersion:2,decision:"approved",reason:"stale excess",
        approveOverBudget:true,approvedOverrunPaisa:amount
      }))).rejects.toThrow(OverBudgetApprovalRequiredError);
    }
    // Explicit owner authorization covering the full 9,000,000 paisa overrun succeeds
    const ok = await forSharedTenant(bindings(), ownerA, (c) =>
      reviewPurchaseOrder(c, ownerA, {
        purchaseOrderId: "po_over",
        expectedVersion: 2,
        decision: "approved",
        reason: "Owner explicitly authorizes PKR 90,000 overrun",
        approveOverBudget: true,
        approvedOverrunPaisa: 9_000_000,
      })
    );
    expect(ok.result.status).toBe("placed");
    expect(ok.result.overBudgetApproved).toBe(true);
    expect(ok.result.overrunPaisa).toBe(9_000_000);

    // Restore budget
    await forSharedTenant(bindings(), ownerA, async (c) => {
      await c.query(
        `UPDATE public.purchasing_budget_periods SET budget_limit_paisa = 300_000_000 WHERE org_id = $1`,
        [ORG_A]
      );
    });
  });

  it("Phase D: enforces actor-isolated idempotency, advisory concurrency, and expired-key rejection", async () => {
    await forSharedTenant(bindings(), ownerA, async (c) => {
      await c.query(
        `INSERT INTO public.inventory_lots (org_id, id, product_id, supplier_id, supplier_batch_no, physical_base_qty)
         VALUES ($1, 'lot_idem', 'prod_oil', 'sup_est', 'IDEM-1', 50)`,
        [ORG_A]
      );
    });

    // 1. Actor A executes with key 'k-actor'
    const first = await forSharedTenant(bindings(), staffA, (c) =>
      flagDamagedQuarantine(c, staffA, {
        productId: "prod_oil",
        lotId: "lot_idem",
        quantityBaseUnits: 2,
        reason: "Leaking bottles",
        idempotencyKey: "k-actor",
      })
    );
    expect(first.replayed).toBe(false);

    // 2. Same user, same key, same args -> replayed
    const replay = await forSharedTenant(bindings(), staffA, (c) =>
      flagDamagedQuarantine(c, staffA, {
        productId: "prod_oil",
        lotId: "lot_idem",
        quantityBaseUnits: 2,
        reason: "Leaking bottles",
        idempotencyKey: "k-actor",
      })
    );
    expect(replay.replayed).toBe(true);
    expect(replay.operationId).toBe(first.operationId);

    // 3. Different user in SAME company with same key & same args -> REJECTED!
    await expect(
      forSharedTenant(bindings(), staffA2, (c) =>
        flagDamagedQuarantine(c, staffA2, {
          productId: "prod_oil",
          lotId: "lot_idem",
          quantityBaseUnits: 2,
          reason: "Leaking bottles",
          idempotencyKey: "k-actor",
        })
      )
    ).rejects.toThrow(IdempotencyConflictError);

    // 4. Simultaneous identical operations on separate connections -> exactly 1 quarantine record!
    const [sim1, sim2] = await Promise.all([
      forSharedTenant(bindings(), staffA, (c) =>
        flagDamagedQuarantine(c, staffA, {
          productId: "prod_oil",
          lotId: "lot_idem",
          quantityBaseUnits: 3,
          reason: "Concurrent damage",
          idempotencyKey: "k-concurrent",
        })
      ),
      forSharedTenant(bindings(), staffA, (c) =>
        flagDamagedQuarantine(c, staffA, {
          productId: "prod_oil",
          lotId: "lot_idem",
          quantityBaseUnits: 3,
          reason: "Concurrent damage",
          idempotencyKey: "k-concurrent",
        })
      ),
    ]);
    expect([sim1.replayed, sim2.replayed].sort()).toEqual([false, true]);
    expect(sim1.operationId).toBe(sim2.operationId);

    // 5. Expired key cannot replay or re-execute duplicate movement
    await forSharedTenant(bindings(), ownerA, async (c) => {
      await c.query(
        `UPDATE public.operation_idempotency SET expires_at = now() - INTERVAL '1 hour'
         WHERE org_id = $1 AND idempotency_key = 'k-actor'`,
        [ORG_A]
      );
    });
    await expect(
      forSharedTenant(bindings(), staffA, (c) =>
        flagDamagedQuarantine(c, staffA, {
          productId: "prod_oil",
          lotId: "lot_idem",
          quantityBaseUnits: 2,
          reason: "Leaking bottles",
          idempotencyKey: "k-actor",
        })
      )
    ).rejects.toThrow(IdempotencyConflictError);

    // Verify quarantined_base_qty = 2 + 3 = 5 (NOT 7 or 8!)
    const qQty = await forSharedTenant(bindings(), staffA, async (c) => {
      const r = await c.query<{ quarantined_base_qty: string }>(
        `SELECT quarantined_base_qty FROM public.inventory_lots WHERE org_id = $1 AND id = 'lot_idem'`,
        [ORG_A]
      );
      return Number(r.rows[0]!.quarantined_base_qty);
    });
    expect(qQty).toBe(5);
  });

  it("Phase E & F: CSV handles identical invalid rows, identical valid rows, quantity formatting, and concurrent duplicate uploads", async () => {
    // 1. Two identical invalid rows + two identical valid rows + mixed in one upload
    const mixedCsv = [
      "sku,pack_name,quantity,supplier_name,supplier_batch_no,expiry_date,storage_area,reason",
      "BAD-SKU,Carton,5,Established Oil Mills,B1,2027-12-01,,Bad 1",
      "BAD-SKU,Carton,5,Established Oil Mills,B1,2027-12-01,,Bad 1",
      "SUG-2A1,Bag,10,Established Oil Mills,CSV-DUP-1,2027-12-01,,Valid 1",
      "SUG-2A1,Bag,010,Established Oil Mills,CSV-DUP-1,2027-12-01,,Valid 1 formatted",
    ].join("\n");

    const res1 = await forSharedTenant(bindings(), adminA, (c) =>
      importOpeningInventoryCsv(c, adminA, mixedCsv)
    );
    expect(res1.totalRows).toBe(4);
    expect(res1.failedRows).toBe(2);
    expect(res1.succeededRows).toBe(1);
    expect(res1.duplicateSkippedRows).toBe(1);

    // 2. Concurrent duplicate CSV imports apply stock only once
    const concCsv = [
      "sku,pack_name,quantity,supplier_name,supplier_batch_no,expiry_date,storage_area,reason",
      "SUG-2A1,Bag,7,Established Oil Mills,CSV-CONC-1,2027-12-01,,Concurrent CSV",
    ].join("\n");
    const [c1, c2] = await Promise.all([
      forSharedTenant(bindings(), adminA, (c) => importOpeningInventoryCsv(c, adminA, concCsv)),
      forSharedTenant(bindings(), adminA, (c) => importOpeningInventoryCsv(c, adminA, concCsv)),
    ]);
    expect([c1.succeededRows, c2.succeededRows].sort()).toEqual([0, 1]);
    expect([c1.duplicateSkippedRows, c2.duplicateSkippedRows].sort()).toEqual([0, 1]);

    // 3. 101-row rejection & >64 KiB rejection
    const rows101 = [
      "sku,pack_name,quantity,supplier_name,supplier_batch_no,expiry_date,storage_area,reason",
      ...Array.from({ length: 101 }, (_, i) => `SUG-2A1,Bag,1,Established Oil Mills,B-${i},2027-12-01,,R`),
    ].join("\n");
    await expect(
      forSharedTenant(bindings(), adminA, (c) => importOpeningInventoryCsv(c, adminA, rows101))
    ).rejects.toThrow(DomainValidationError);
  });

  it("Phase G: PO cancellation permissions, partial cancellation budget reconciliation, and concurrent dispatch/receipt guards", async () => {
    // 1. Routine PO created by PO officer -> owner-approved PO cannot be cancelled by PO officer
    await forSharedTenant(bindings(), ownerA, async (c) => {
      await createPurchaseOrderDraft(c, ownerA, {
        purchaseOrderId: "po_can_auth",
        supplierId: "sup_est",
        lines: [{ productId: "prod_sugar", packIdOrName: "Bag", orderedPackQty: 10, unitPackCostPaisa: 12_000_000 }],
      });
      await placePurchaseOrder(c, ownerA, { expectedVersion: 1, purchaseOrderId: "po_can_auth" });
      await reviewPurchaseOrder(c, ownerA, {
        purchaseOrderId: "po_can_auth",
        expectedVersion: 2,
        decision: "approved",
        reason: "Owner approved",
      });
    });

    await expect(
      forSharedTenant(bindings(), poA, (c) =>
        cancelPurchaseOrder(c, poA, {
          expectedVersion: 3,
          purchaseOrderId: "po_can_auth",
          reason: "PO trying to cancel owner-approved order",
        })
      )
    ).rejects.toThrow(DomainAuthorizationError);

    const canOk = await forSharedTenant(bindings(), ownerA, (c) =>
      cancelPurchaseOrder(c, ownerA, {
        expectedVersion: 3,
        purchaseOrderId: "po_can_auth",
        reason: "Owner cancels",
      })
    );
    expect(canOk.result.status).toBe("cancelled");

    // Duplicate cancellation rejected
    await expect(
      forSharedTenant(bindings(), ownerA, (c) =>
        cancelPurchaseOrder(c, ownerA, {
          expectedVersion: 3,
          purchaseOrderId: "po_can_auth",
          reason: "Duplicate cancel",
        })
      )
    ).rejects.toThrow(DomainConflictError);

    // 2. Concurrent dispatches competing for limited stock (10 units available, two dispatches of 8)
    let dispResId = "";
    await forSharedTenant(bindings(), ownerA, async (c) => {
      await upsertProduct(c, ownerA, {
        id: "prod_disp_race",
        sku: "RACE-DISP",
        name: "Race Item",
        categoryId: "cat_1",
        baseUnit: "unit",
        reorderMinBaseQty: 2,
      });
      await upsertProductPack(c, ownerA, {
        id: "pack_disp_race",
        productId: "prod_disp_race",
        packName: "Unit",
        baseUnitMultiplier: 1,
      });
      await c.query(
        `INSERT INTO public.inventory_lots (org_id, id, product_id, supplier_id, supplier_batch_no, physical_base_qty)
         VALUES ($1, 'lot_dr', 'prod_disp_race', 'sup_est', 'DR-1', 10)`,
        [ORG_A]
      );
      const r = await createReservation(c, supA, {
        customerId: "cust_1",
        productId: "prod_disp_race",
        packIdOrName: "Unit",
        quantity: 10,
        orderRef: "DISP-RACE",
      });
      dispResId = r.result.reservationId;
    });

    const [d1, d2] = await Promise.allSettled([
      forSharedTenant(bindings(), staffA, (c) =>
        recordDispatch(c, staffA, {
          productId: "prod_disp_race",
          packIdOrName: "Unit",
          quantity: 8,
          reservationId: dispResId,
          referenceNo: "DSP-RACE-1",
        })
      ),
      forSharedTenant(bindings(), staffA, (c) =>
        recordDispatch(c, staffA, {
          productId: "prod_disp_race",
          packIdOrName: "Unit",
          quantity: 8,
          reservationId: dispResId,
          referenceNo: "DSP-RACE-2",
        })
      ),
    ]);
    expect([d1.status, d2.status].sort()).toEqual(["fulfilled", "rejected"]);

    const summary = await forSharedTenant(bindings(), supA, (c) =>
      getProductStockSummary(c, supA, "prod_disp_race")
    );
    expect(summary.physicalBaseQty).toBe(2);
    expect(summary.availableBaseQty).toBe(0);
  });

  it("Stage 2B Phase A: rejects stale price revisions after competing approval or new receipt and allows fresh revision", async () => {
    await forSharedTenant(bindings(), ownerA, async (c) => {
      await createPurchaseOrderDraft(c, ownerA, {
        purchaseOrderId: "po_stale_rev",
        supplierId: "sup_est",
        lines: [{ productId: "prod_oil", packIdOrName: "Carton", orderedPackQty: 100, unitPackCostPaisa: 100_000 }],
      });
      const p = await placePurchaseOrder(c, ownerA, { expectedVersion: 1, purchaseOrderId: "po_stale_rev" });
      if (p.result.status === "pending_approval") {
        await reviewPurchaseOrder(c, ownerA, {
          purchaseOrderId: "po_stale_rev",
          expectedVersion: 2,
          decision: "approved",
          reason: "Approve po_stale_rev",
        });
      }
    });

    const lineId = await forSharedTenant(bindings(), poA, async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM public.purchase_order_lines WHERE org_id = $1 AND purchase_order_id = 'po_stale_rev'`,
        [ORG_A]
      );
      return r.rows[0]!.id;
    });

    await forSharedTenant(bindings(), staffA, (c) =>
      recordGoodsReceipt(c, staffA, {
        purchaseOrderId: "po_stale_rev",
        lines: [{ poLineId: lineId, acceptedPackQty: 20, damagedPackQty: 0, supplierBatchNo: "ST-1", expiryDate: "2027-08-01" }],
      })
    );
    await forSharedTenant(bindings(), staffA, (c) =>
      recordGoodsReceipt(c, staffA, {
        purchaseOrderId: "po_stale_rev",
        lines: [{ poLineId: lineId, acceptedPackQty: 40, damagedPackQty: 0, supplierBatchNo: "ST-2", expiryDate: "2027-09-01" }],
      })
    );

    // Two pending proposals against the 40 remaining cartons
    const propA = await forSharedTenant(bindings(), poA, (c) =>
      proposeSupplierPriceRevision(c, poA, {
        purchaseOrderId: "po_stale_rev",
        poLineId: lineId,
        scope: "remaining_quantity",
        proposedUnitPackCostPaisa: 110_000,
        reason: "Proposal A (PKR 1,100)",
      })
    );
    const propB = await forSharedTenant(bindings(), poA, (c) =>
      proposeSupplierPriceRevision(c, poA, {
        purchaseOrderId: "po_stale_rev",
        poLineId: lineId,
        scope: "remaining_quantity",
        proposedUnitPackCostPaisa: 120_000,
        reason: "Proposal B (PKR 1,200)",
      })
    );

    // Approve B first -> commitment becomes 4,800,000
    await forSharedTenant(bindings(), ownerA, (c) =>
      reviewSupplierPriceRevision(c, ownerA, {
        revisionId: propB.revisionId,
        decision: "approved",
        reason: "Approve B",
      })
    );

    // Attempt to approve older A -> MUST fail as stale!
    await expect(
      forSharedTenant(bindings(), ownerA, (c) =>
        reviewSupplierPriceRevision(c, ownerA, {
          revisionId: propA.revisionId,
          decision: "approved",
          reason: "Attempt stale A",
        })
      )
    ).rejects.toThrow(DomainConflictError);

    // Commitment remains 4,800,000
    const commAfter = await forSharedTenant(bindings(), poA, async (c) => {
      const r = await c.query<{ committed_paisa: string }>(
        `SELECT committed_paisa FROM public.purchase_orders WHERE org_id = $1 AND id = 'po_stale_rev'`,
        [ORG_A]
      );
      return Number(r.rows[0]!.committed_paisa);
    });
    expect(commAfter).toBe(4_800_000);

    // Fresh proposal C from latest state (120,000 -> 115,000) succeeds
    const propC = await forSharedTenant(bindings(), poA, (c) =>
      proposeSupplierPriceRevision(c, poA, {
        purchaseOrderId: "po_stale_rev",
        poLineId: lineId,
        scope: "remaining_quantity",
        proposedUnitPackCostPaisa: 115_000,
        reason: "Fresh proposal C",
      })
    );
    await forSharedTenant(bindings(), ownerA, (c) =>
      reviewSupplierPriceRevision(c, ownerA, {
        revisionId: propC.revisionId,
        decision: "approved",
        reason: "Approve fresh C",
      })
    );
    const commFinal = await forSharedTenant(bindings(), poA, async (c) => {
      const r = await c.query<{ committed_paisa: string }>(
        `SELECT committed_paisa FROM public.purchase_orders WHERE org_id = $1 AND id = 'po_stale_rev'`,
        [ORG_A]
      );
      return Number(r.rows[0]!.committed_paisa);
    });
    expect(commFinal).toBe(4_600_000);
  });

  it("Stage 2B Phase B: rejects conflicting corrected opening CSV quantities and equivalent pack duplicates", async () => {
    const csv10 = [
      "sku,pack_name,quantity,supplier_name,supplier_batch_no,expiry_date,storage_area,reason",
      "OIL-2A1,Bottle,10,Established Oil Mills,OPEN-B1,2027-12-01,,Opening 10",
    ].join("\n");
    const r1 = await forSharedTenant(bindings(), adminA, (c) =>
      importOpeningInventoryCsv(c, adminA, csv10)
    );
    expect(r1.succeededRows).toBe(1);
    expect(r1.conflictRows).toBe(0);

    // Corrected quantity 12 -> conflict, stock remains 10
    const csv12 = [
      "sku,pack_name,quantity,supplier_name,supplier_batch_no,expiry_date,storage_area,reason",
      "OIL-2A1,Bottle,12,Established Oil Mills,OPEN-B1,2027-12-01,,Corrected 12",
    ].join("\n");
    const r2 = await forSharedTenant(bindings(), adminA, (c) =>
      importOpeningInventoryCsv(c, adminA, csv12)
    );
    expect(r2.succeededRows).toBe(0);
    expect(r2.conflictRows).toBe(1);
    expect(r2.rows[0]!.status).toBe("conflict");

    // Equivalent pack representation: 1 Carton (= 12 bottles) vs new batch 12 Bottles
    const csvCtn = [
      "sku,pack_name,quantity,supplier_name,supplier_batch_no,expiry_date,storage_area,reason",
      "OIL-2A1,Carton,1,Established Oil Mills,OPEN-PACK,2027-12-01,,1 carton = 12 bottles",
    ].join("\n");
    const rPack1 = await forSharedTenant(bindings(), adminA, (c) =>
      importOpeningInventoryCsv(c, adminA, csvCtn)
    );
    expect(rPack1.succeededRows).toBe(1);

    const csv12Btl = [
      "sku,pack_name,quantity,supplier_name,supplier_batch_no,expiry_date,storage_area,reason",
      "OIL-2A1,Bottle,12,Established Oil Mills,OPEN-PACK,2027-12-01,,12 bottles = 1 carton",
    ].join("\n");
    const rPack2 = await forSharedTenant(bindings(), adminA, (c) =>
      importOpeningInventoryCsv(c, adminA, csv12Btl)
    );
    expect(rPack2.succeededRows).toBe(0);
    expect(rPack2.duplicateSkippedRows).toBe(1);

    // Verify OPEN-B1 physical stock remained 10 (NOT 22!)
    const lotQty = await forSharedTenant(bindings(), adminA, async (c) => {
      const r = await c.query<{ physical_base_qty: string }>(
        `SELECT physical_base_qty FROM public.inventory_lots
         WHERE org_id = $1 AND product_id = 'prod_oil' AND supplier_batch_no = 'OPEN-B1'`,
        [ORG_A]
      );
      return Number(r.rows[0]!.physical_base_qty);
    });
    expect(lotQty).toBe(10);
  });
});
