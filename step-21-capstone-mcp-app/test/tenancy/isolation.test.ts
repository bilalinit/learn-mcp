import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveVerifiedTestUrls } from "../../scripts/env";
import type { BusinessRole, TenantContext } from "../../src/auth/tenant";
import { forTenantOnClient } from "../../src/db/client";
import { IdempotencyConflictError } from "../../src/db/governance";
import { forSharedTenant, type TenantDatabaseBindings } from "../../src/db/router";
import { DomainAuthorizationError, DomainConflictError } from "../../src/services/authz";
import {
  cancelReservation,
  createReservation,
  flagDamagedQuarantine,
  getProductStockSummary,
  listCustomersForRole,
  reconcileProductStockMovements,
  recordDispatch,
  requestStockAdjustment,
  reviewStockAdjustment,
  upsertCategory,
  upsertCustomer,
  upsertProduct,
  upsertProductPack,
} from "../../src/services/inventory-service";
import { importOpeningInventoryCsv } from "../../src/services/opening-import-service";
import {
  approveEstablishedSupplier,
  createPurchaseOrderDraft,
  placePurchaseOrder,
  recordGoodsReceipt,
  reviewPurchaseOrder,
  upsertSupplier,
} from "../../src/services/purchasing-service";

const runTag = crypto.randomUUID().slice(0, 8);
const ORG_FAISAL = `org_2a_faisal_${runTag}`;
const ORG_DECOY = `org_2a_decoy_${runTag}`;

function tenantFor(
  orgId: string,
  userId: string,
  businessRole: BusinessRole,
  companyName: string
): TenantContext {
  const authRole =
    businessRole === "owner"
      ? "owner"
      : businessRole === "administrator"
        ? "admin"
        : "member";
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

const faisalOwner = tenantFor(ORG_FAISAL, `usr_owner_${runTag}`, "owner", "Faisal Traders");
const faisalPo = tenantFor(ORG_FAISAL, `usr_po_${runTag}`, "purchasing_officer", "Faisal Traders");
const faisalSup = tenantFor(ORG_FAISAL, `usr_sup_${runTag}`, "warehouse_supervisor", "Faisal Traders");
const faisalStaff = tenantFor(ORG_FAISAL, `usr_staff_${runTag}`, "warehouse_staff", "Faisal Traders");
const faisalAdmin = tenantFor(ORG_FAISAL, `usr_admin_${runTag}`, "administrator", "Faisal Traders");
const decoyOwner = tenantFor(ORG_DECOY, `usr_decoy_${runTag}`, "owner", "Decoy Distributors");

const testUrls = resolveVerifiedTestUrls(path.resolve(import.meta.dirname, "../.."));

function bindings(): TenantDatabaseBindings {
  return {
    HYPERDRIVE: { connectionString: testUrls.TEST_HYPERDRIVE_DATABASE_URL } as unknown as Hyperdrive,
  };
}

function ownerUrl(): string {
  return testUrls.TEST_DATABASE_URL;
}

const scenarioIds = Array.from({length:6}, (_,i)=>ORG_FAISAL+"_case"+(i+1));

function scenarioActors(id:number) {
  const orgId = scenarioIds[id-1];
  return {
    faisalOwner: {...faisalOwner,orgId}, faisalPo: {...faisalPo,orgId},
    faisalStaff: {...faisalStaff,orgId}, faisalSup: {...faisalSup,orgId},
    faisalAdmin: {...faisalAdmin,orgId}
  };
}

// Each test pays for its own prerequisites under the ordinary test deadline.
async function prepareScenario(id:number) {
  const actors = scenarioActors(id);
  const {faisalOwner} = actors;
  await forSharedTenant(bindings(), faisalOwner, async (c) => {
      await upsertCategory(c, faisalOwner, { id: "cat_acc", name: "Acceptance" });
    if (id === 5) {
      // A new supplier exercises owner approval without earlier daily orders.
      await upsertSupplier(c,faisalOwner,{id:"sup_est",name:"Established Oil Mills"});
    } else {
      await upsertSupplier(c, faisalOwner, { id: "sup_est", name: "Established Oil Mills" });
      await approveEstablishedSupplier(c, faisalOwner, {
        supplierId: "sup_est",
        isEstablished: true,
        reason: "Verified 12-year supplier",
      });
    }
    if (id === 3) {
      await upsertSupplier(c, faisalOwner, { id: "sup_est_s3", name: "Established Grain Co" });
      await approveEstablishedSupplier(c, faisalOwner, {
        supplierId: "sup_est_s3",
        isEstablished: true,
        reason: "Verified 10-year supplier",
      });
    }
    if (id === 6) {
      await upsertSupplier(c, faisalOwner, { id: "sup_est_conc", name: "Established Race Supply" });
      await approveEstablishedSupplier(c, faisalOwner, {
        supplierId: "sup_est_conc",
        isEstablished: true,
        reason: "Verified concurrent test supplier",
      });
    }
    if (id <= 3) {
      await upsertProduct(c, faisalOwner, {
        id: "prod_s1",
        sku: "S1-OIL",
        name: "Oil Carton",
        categoryId: "cat_acc",
        baseUnit: "carton",
        reorderMinBaseQty: 5,
      });
      await upsertProductPack(c, faisalOwner, {
        id: "pack_s1",
        productId: "prod_s1",
        packName: "Carton",
        baseUnitMultiplier: 1,
      });
    }
    if (id === 1) {
      await c.query(
        `INSERT INTO public.inventory_lots (org_id, id, product_id, supplier_id, supplier_batch_no, expiry_date, physical_base_qty)
         VALUES ($1, 'lot_s1', 'prod_s1', 'sup_est', 'B-S1', '2027-06-01', 40)`,
        [faisalOwner.orgId]
      );
      await c.query(
        `INSERT INTO public.stock_movements (org_id, id, product_id, lot_id, pack_id, movement_type, base_qty_delta, entered_qty, pack_name_snapshot, pack_multiplier_snapshot, reference_type, reference_id, reason, actor_user_id, operation_id)
         VALUES ($1, 'mov_s1_init', 'prod_s1', 'lot_s1', 'pack_s1', 'opening_import', 40, 40, 'Carton', 1, 'seed', 'seed_s1', 'Initial', $2, 'op_s1_init')`,
        [faisalOwner.orgId, faisalOwner.userId]
      );
    }
    if (id === 1 || id === 6)
      await upsertCustomer(c, faisalOwner, { id: "cust_s1", name: "Scenario 1 Buyer" });
  });
  return actors;
}

async function cleanupTestOrgs() {
  const owner = new Client({ connectionString: ownerUrl() });
  await owner.connect();
  try {
    const tablesInDeleteOrder = [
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
      "storage_areas",
      "customers",
      "product_suppliers",
      "suppliers",
      "product_packs",
      "products",
      "product_categories",
      "event_outbox",
      "company_settings",
    ];
    for (const tbl of tablesInDeleteOrder) {
      await owner.query(`DELETE FROM public.${tbl} WHERE org_id = ANY($1::text[])`, [[ORG_FAISAL,ORG_DECOY,...scenarioIds]]);
    }
  } finally {
    await owner.end();
  }
}

describe("Step 21 Stage 2A Neon step-21-test RLS, RBAC, Acceptance & Concurrency", () => {
  beforeAll(async () => {
    await cleanupTestOrgs();
  });

  afterAll(async () => {
    await cleanupTestOrgs();
  });

  it("verifies forced RLS on tenant tables, runtime non-owner restrictions, and append-only protection", async () => {
    const owner = new Client({ connectionString: ownerUrl() });
    await owner.connect();
    try {
      const rlsRes = await owner.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(`
        SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relname <> 'schema_migrations'
        ORDER BY c.relname
      `);
      expect(rlsRes.rows.length).toBeGreaterThanOrEqual(23);
      for (const row of rlsRes.rows) {
        expect(row.relrowsecurity, `${row.relname} relrowsecurity`).toBe(true);
        expect(row.relforcerowsecurity, `${row.relname} relforcerowsecurity`).toBe(true);
      }
    } finally {
      await owner.end();
    }

    // Runtime connector cannot read schema_migrations or mutate append-only tables
    await expect(
      forSharedTenant(bindings(), faisalOwner, (client) =>
        client.query(`SELECT id FROM public.schema_migrations LIMIT 1`)
      )
    ).rejects.toThrow(/permission denied/i);

    await expect(
      forSharedTenant(bindings(), faisalOwner, (client) =>
        client.query(`DELETE FROM public.stock_movements WHERE org_id = $1`, [ORG_FAISAL])
      )
    ).rejects.toThrow(/permission denied/i);

    await expect(
      forSharedTenant(bindings(), faisalOwner, (client) =>
        client.query(`UPDATE public.approval_history SET decision = 'rejected' WHERE org_id = $1`, [ORG_FAISAL])
      )
    ).rejects.toThrow(/permission denied/i);

    // Missing app.tenant_id fails closed
    const hdUrl = bindings().HYPERDRIVE!.connectionString;
    const rawRt = new Client({ connectionString: hdUrl });
    await rawRt.connect();
    try {
      await rawRt.query("BEGIN");
      const empty = await rawRt.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.products`
      );
      expect(empty.rows[0]?.cnt).toBe(0);
      await expect(
        rawRt.query(`INSERT INTO public.product_categories (org_id, id, name) VALUES ($1, 'c_unauth', 'X')`, [ORG_FAISAL])
      ).rejects.toThrow(/row-level security/i);
      await rawRt.query("ROLLBACK");

      // Connection reuse without tenant leakage: Faisal -> Decoy
      await forTenantOnClient(rawRt, ORG_FAISAL, (c) =>
        upsertCategory(c, faisalOwner, { id: "cat_iso", name: "Oils" })
      );
      const decoyRead = await forTenantOnClient(rawRt, ORG_DECOY, (c) =>
        c.query(`SELECT id FROM public.product_categories WHERE id = 'cat_iso'`)
      );
      expect(decoyRead.rows).toHaveLength(0);
    } finally {
      await rawRt.end();
    }
  });

  it("enforces cross-company CRUD isolation, cross-company FK rejection, and role-based restrictions", async () => {
    await forSharedTenant(bindings(), faisalOwner, async (c) => {
      await upsertCategory(c, faisalOwner, { id: "cat_f", name: "Staples" });
      await upsertProduct(c, faisalOwner, {
        id: "prod_f",
        sku: "OIL-5L",
        name: "Cooking Oil 5L",
        categoryId: "cat_f",
        baseUnit: "bottle",
        reorderMinBaseQty: 10,
      });
      await upsertCustomer(c, faisalOwner, {
        id: "cust_f",
        name: "Lahore Mart",
        area: "Gulberg",
        phone: "0300-0000001",
      });
    });

    // Decoy cannot see, update, or delete Faisal records, nor FK-link to Faisal's product/customer
    await forSharedTenant(bindings(), decoyOwner, async (c) => {
      const seen = await c.query(`SELECT id FROM public.products WHERE id = 'prod_f'`);
      expect(seen.rows).toHaveLength(0);
      const upd = await c.query(`UPDATE public.products SET name = 'Hacked' WHERE id = 'prod_f'`);
      expect(upd.rowCount).toBe(0);
      const updCust = await c.query(`UPDATE public.customers SET name = 'Hacked' WHERE id = 'cust_f'`);
      expect(updCust.rowCount).toBe(0);
      // Runtime connector also has no DELETE privilege on master/business tables
      await c.query("SAVEPOINT denied_delete");
      await expect(c.query(`DELETE FROM public.customers WHERE id = 'cust_f'`)).rejects.toThrow(
        /permission denied/i
      );

      await c.query("ROLLBACK TO SAVEPOINT denied_delete");
      await expect(
        c.query(
          `INSERT INTO public.reservations (org_id, id, customer_id, product_id, order_ref, status, requested_base_qty, created_by)
           VALUES ($1, 'res_fk_evil', 'cust_f', 'prod_f', 'ORD-1', 'open', 1, 'u')`,
          [ORG_DECOY]
        )
      ).rejects.toMatchObject({code:"23503"});
      await c.query("ROLLBACK TO SAVEPOINT denied_delete");
    });

    // Role boundaries: warehouse_staff cannot view customers; administrator can read but cannot write customers
    await expect(
      forSharedTenant(bindings(), faisalStaff, (c) => listCustomersForRole(c, faisalStaff))
    ).rejects.toThrow(DomainAuthorizationError);

    const adminView = await forSharedTenant(bindings(), faisalAdmin, (c) =>
      listCustomersForRole(c, faisalAdmin)
    );
    expect(adminView[0]).toEqual({
      id: "cust_f",
      name: "Lahore Mart",
      area: "Gulberg",
      isActive: true,
    });
    expect((adminView[0] as { phone?: string }).phone).toBeUndefined();

    await expect(
      forSharedTenant(bindings(), faisalAdmin, (c) =>
        upsertCustomer(c, faisalAdmin, { name: "Blocked" })
      )
    ).rejects.toThrow(DomainAuthorizationError);
  });

  it("acceptance 1 — reserve, partially dispatch and cancel", async () => {
    const { faisalSup, faisalStaff } = await prepareScenario(1);
    // SCENARIO 1: 40 -> reserve 30 (avail 10) -> dispatch 20 (phys 20, res 10, avail 10) -> cancel remaining (avail 20)
    const r1 = await forSharedTenant(bindings(), faisalSup, (c) =>
      createReservation(c, faisalSup, {
        customerId: "cust_s1",
        productId: "prod_s1",
        packIdOrName: "Carton",
        quantity: 30,
        orderRef: "SO-1",
      })
    );
    expect(r1.result.availableAfterBaseQty).toBe(10);

    const d1 = await forSharedTenant(bindings(), faisalStaff, (c) =>
      recordDispatch(c, faisalStaff, {
        productId: "prod_s1",
        packIdOrName: "Carton",
        quantity: 20,
        reservationId: r1.result.reservationId,
        referenceNo: "DSP-1",
      })
    );
    expect(d1.result.stockAfter).toMatchObject({
      physicalBaseQty: 20,
      reservedBaseQty: 10,
      availableBaseQty: 10,
    });

    const c1 = await forSharedTenant(bindings(), faisalSup, (c) =>
      cancelReservation(c, faisalSup, {
        reservationId: r1.result.reservationId,
        reason: "Customer reduced order",
      })
    );
    expect(c1.result.status).toBe("partially_fulfilled_cancelled");

    const sum1 = await forSharedTenant(bindings(), faisalSup, (c) =>
      getProductStockSummary(c, faisalSup, "prod_s1")
    );
    expect(sum1).toMatchObject({
      physicalBaseQty: 20,
      reservedBaseQty: 0,
      availableBaseQty: 20,
    });
  });

  it("acceptance 2 — receive partial and damaged quantities", async () => {
    const { faisalOwner, faisalStaff, faisalPo } = await prepareScenario(2);
    // SCENARIO 2: PO 100 cartons -> receive 90 (5 damaged) -> 85 sellable, 5 quarantined, 10 outstanding
    await forSharedTenant(bindings(), faisalPo, async (c) => {
      await createPurchaseOrderDraft(c, faisalPo, {
        purchaseOrderId: "po_s2",
        supplierId: "sup_est",
        lines: [{ productId: "prod_s1", packIdOrName: "Carton", orderedPackQty: 100, unitPackCostPaisa: 100_000 }],
      });
      await placePurchaseOrder(c, faisalPo, { expectedVersion: 1, purchaseOrderId: "po_s2" });
    });
    const po2LineId = await forSharedTenant(bindings(), faisalPo, async (c) => {
      const res = await c.query<{ id: string }>(
        `SELECT id FROM public.purchase_order_lines WHERE org_id = $1 AND purchase_order_id = 'po_s2'`,
        [faisalOwner.orgId]
      );
      return res.rows[0]!.id;
    });
    const rcp2 = await forSharedTenant(bindings(), faisalStaff, (c) =>
      recordGoodsReceipt(c, faisalStaff, {
        purchaseOrderId: "po_s2",
        lines: [
          {
            poLineId: po2LineId,
            acceptedPackQty: 85,
            damagedPackQty: 5,
            supplierBatchNo: "BATCH-90",
            expiryDate: "2027-08-01",
          },
        ],
      })
    );
    expect(rcp2.result).toMatchObject({
      status: "partially_received",
      outstandingBaseQty: 10,
      damagedBaseQty: 5,
    });
  });

  it("acceptance 3 — enforce routine and monthly limits", async () => {
    const { faisalOwner, faisalPo } = await prepareScenario(3);
    // SCENARIO 3: PKR 120,000 PO requires owner approval; exact PKR 100,000 routine; over-budget requires owner approval
    const po120 = await forSharedTenant(bindings(), faisalPo, async (c) => {
      await createPurchaseOrderDraft(c, faisalPo, {
        purchaseOrderId: "po_120k",
        supplierId: "sup_est",
        lines: [{ productId: "prod_s1", packIdOrName: "Carton", orderedPackQty: 120, unitPackCostPaisa: 100_000 }],
      });
      return placePurchaseOrder(c, faisalPo, { expectedVersion: 1, purchaseOrderId: "po_120k" });
    });
    expect(po120.result.status).toBe("pending_approval");

    const po100 = await forSharedTenant(bindings(), faisalPo, async (c) => {
      await createPurchaseOrderDraft(c, faisalPo, {
        purchaseOrderId: "po_100k",
        supplierId: "sup_est_s3",
        lines: [{ productId: "prod_s1", packIdOrName: "Carton", orderedPackQty: 100, unitPackCostPaisa: 100_000 }],
      });
      return placePurchaseOrder(c, faisalPo, { expectedVersion: 1, purchaseOrderId: "po_100k" });
    });
    expect(po100.result.status).toBe("placed");

    // Smaller PO exceeding remaining monthly budget also requires owner approval
    await forSharedTenant(bindings(), faisalOwner, async (c) => {
      await c.query(
        `UPDATE public.purchasing_budget_periods
         SET budget_limit_paisa = committed_paisa + spent_paisa + 1_000_000
         WHERE org_id = $1`,
        [faisalOwner.orgId]
      );
    });
    const poOverSmall = await forSharedTenant(bindings(), faisalPo, async (c) => {
      await createPurchaseOrderDraft(c, faisalPo, {
        purchaseOrderId: "po_small_over",
        supplierId: "sup_est",
        lines: [{ productId: "prod_s1", packIdOrName: "Carton", orderedPackQty: 20, unitPackCostPaisa: 100_000 }],
      });
      return placePurchaseOrder(c, faisalPo, { expectedVersion: 1, purchaseOrderId: "po_small_over" });
    });
    expect(poOverSmall.result.status).toBe("pending_approval");
  });

  it("acceptance 4 — approve a physical adjustment once", async () => {
    const { faisalOwner, faisalSup } = await prepareScenario(4);
    // SCENARIO 4: Stock 50 -> request 47 (remains 50 until owner approves) -> becomes 47 -> duplicate approval rejected
    await forSharedTenant(bindings(), faisalOwner, async (c) => {
      await upsertProduct(c, faisalOwner, {
        id: "prod_s4",
        sku: "S4-RICE",
        name: "Rice Bag",
        categoryId: "cat_acc",
        baseUnit: "bag",
        reorderMinBaseQty: 10,
      });
      await c.query(
        `INSERT INTO public.inventory_lots (org_id, id, product_id, supplier_id, supplier_batch_no, physical_base_qty)
         VALUES ($1, 'lot_s4', 'prod_s4', 'sup_est', 'B-S4', 50)`,
        [faisalOwner.orgId]
      );
      await c.query(
        `INSERT INTO public.stock_movements (org_id, id, product_id, lot_id, pack_id, movement_type, base_qty_delta, entered_qty, pack_name_snapshot, pack_multiplier_snapshot, reference_type, reference_id, reason, actor_user_id, operation_id)
         VALUES ($1, 'mov_s4_init', 'prod_s4', 'lot_s4', NULL, 'opening_import', 50, 50, 'base_unit', 1, 'seed', 'seed_s4', 'Initial', $2, 'op_s4_init')`,
        [faisalOwner.orgId, faisalOwner.userId]
      );
    });

    const adjReq = await forSharedTenant(bindings(), faisalSup, (c) =>
      requestStockAdjustment(c, faisalSup, {
        productId: "prod_s4",
        lotId: "lot_s4",
        countedAfterBaseQty: 47,
        reason: "Physical count discrepancy",
      })
    );
    const beforeApprove = await forSharedTenant(bindings(), faisalSup, (c) =>
      getProductStockSummary(c, faisalSup, "prod_s4")
    );
    expect(beforeApprove.physicalBaseQty).toBe(50);

    const adjApprove = await forSharedTenant(bindings(), faisalOwner, (c) =>
      reviewStockAdjustment(c, faisalOwner, {
        adjustmentId: adjReq.result.adjustmentId,
        decision: "approved",
        decisionReason: "Verified physical count",
      })
    );
    expect(adjApprove.result.afterBaseQty).toBe(47);

    await expect(
      forSharedTenant(bindings(), faisalOwner, (c) =>
        reviewStockAdjustment(c, faisalOwner, {
          adjustmentId: adjReq.result.adjustmentId,
          decision: "approved",
          decisionReason: "Duplicate",
        })
      )
    ).rejects.toThrow(DomainConflictError);
  });

  it("acceptance 5 — dispatch by expiry and preserve pack history", async () => {
    const { faisalOwner, faisalStaff } = await prepareScenario(5);
    // SCENARIO 5: Receive 2 cartons x 12 bottles (24) with expiry -> dispatch 5 bottles -> 19 remaining;
    // changing pack multiplier to 24 afterwards preserves historical conversion snapshot (12).
    await forSharedTenant(bindings(), faisalOwner, async (c) => {
      await upsertProduct(c, faisalOwner, {
        id: "prod_s5",
        sku: "S5-BTL",
        name: "Vinegar Bottle",
        categoryId: "cat_acc",
        baseUnit: "bottle",
        reorderMinBaseQty: 6,
      });
      await upsertProductPack(c, faisalOwner, {
        id: "pack_s5_ctn",
        productId: "prod_s5",
        packName: "Carton",
        baseUnitMultiplier: 12,
      });
      await upsertProductPack(c, faisalOwner, {
        id: "pack_s5_btl",
        productId: "prod_s5",
        packName: "Bottle",
        baseUnitMultiplier: 1,
      });
      await createPurchaseOrderDraft(c, faisalOwner, {
        purchaseOrderId: "po_s5",
        supplierId: "sup_est",
        lines: [{ productId: "prod_s5", packIdOrName: "Carton", orderedPackQty: 2, unitPackCostPaisa: 120_000 }],
      });
      const placed5 = await placePurchaseOrder(c, faisalOwner, { expectedVersion: 1, purchaseOrderId: "po_s5" });
      expect(placed5.result.status).toBe("pending_approval");
      if (placed5.result.status === "pending_approval") {
        await reviewPurchaseOrder(c, faisalOwner, {
          purchaseOrderId: "po_s5",
          expectedVersion: 2,
          decision: "approved",
          reason: "Owner approved Scenario 5 PO",
        });
      }
    });
    const po5LineId = await forSharedTenant(bindings(), faisalOwner, async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM public.purchase_order_lines WHERE org_id = $1 AND purchase_order_id = 'po_s5'`,
        [faisalOwner.orgId]
      );
      return r.rows[0]!.id;
    });
    await forSharedTenant(bindings(), faisalStaff, (c) =>
      recordGoodsReceipt(c, faisalStaff, {
        purchaseOrderId: "po_s5",
        lines: [
          {
            poLineId: po5LineId,
            acceptedPackQty: 2,
            damagedPackQty: 0,
            supplierBatchNo: "VIN-24",
            expiryDate: "2027-09-30",
          },
        ],
      })
    );
    const dsp5 = await forSharedTenant(bindings(), faisalStaff, (c) =>
      recordDispatch(c, faisalStaff, {
        productId: "prod_s5",
        packIdOrName: "Bottle",
        quantity: 5,
        referenceNo: "DSP-S5",
        reason: "Counter sale",
      })
    );
    expect(dsp5.result.stockAfter.physicalBaseQty).toBe(19);

    // Update Carton multiplier to 24 -> historical movement still has pack_multiplier_snapshot = 12
    await forSharedTenant(bindings(), faisalOwner, async (c) => {
      await upsertProductPack(c, faisalOwner, {
        id: "pack_s5_ctn",
        productId: "prod_s5",
        packName: "Carton",
        baseUnitMultiplier: 24,
      });
      const hist = await c.query<{ pack_multiplier_snapshot: string | number }>(
        `SELECT pack_multiplier_snapshot FROM public.stock_movements
         WHERE org_id = $1 AND product_id = 'prod_s5' AND movement_type = 'receipt'`,
        [faisalOwner.orgId]
      );
      expect(Number(hist.rows[0]?.pack_multiplier_snapshot)).toBe(12);

      const rec = await reconcileProductStockMovements(c, faisalOwner, "prod_s5");
      expect(rec).toEqual({
        lotsPhysicalBaseQty: 19,
        movementsNetBaseQty: 19,
        balanced: true,
      });
    });
  });

  it("enforces database concurrency, 50->40->50 stale version protection, idempotency, and 100-row CSV benchmark", async () => {
    const {faisalOwner,faisalAdmin,faisalStaff,faisalSup,faisalPo} = await prepareScenario(6);
    await forSharedTenant(bindings(), faisalOwner, async (c) => {
      await upsertProduct(c, faisalOwner, {
        id: "prod_conc",
        sku: "CONC-1",
        name: "Concurrent Item",
        categoryId: "cat_acc",
        baseUnit: "unit",
        reorderMinBaseQty: 5,
      });
      await upsertProductPack(c, faisalOwner, {
        id: "pack_conc",
        productId: "prod_conc",
        packName: "Unit",
        baseUnitMultiplier: 1,
      });
      await c.query(
        `INSERT INTO public.inventory_lots (org_id, id, product_id, supplier_id, supplier_batch_no, physical_base_qty)
         VALUES ($1, 'lot_conc', 'prod_conc', 'sup_est', 'B-CONC', 50)`,
        [faisalOwner.orgId]
      );
      await c.query(
        `INSERT INTO public.stock_movements (org_id, id, product_id, lot_id, pack_id, movement_type, base_qty_delta, entered_qty, pack_name_snapshot, pack_multiplier_snapshot, reference_type, reference_id, reason, actor_user_id, operation_id)
         VALUES ($1, 'mov_conc_init', 'prod_conc', 'lot_conc', 'pack_conc', 'opening_import', 50, 50, 'Unit', 1, 'seed', 'seed_c', 'Init', $2, 'op_conc_init')`,
        [faisalOwner.orgId, faisalOwner.userId]
      );
    });

    // 1. 50 -> 40 -> 50 stale adjustment protection
    const staleReq = await forSharedTenant(bindings(), faisalSup, (c) =>
      requestStockAdjustment(c, faisalSup, {
        productId: "prod_conc",
        lotId: "lot_conc",
        countedAfterBaseQty: 45,
        reason: "Count before intervening moves",
      })
    );
    await forSharedTenant(bindings(), faisalStaff, (c) =>
      recordDispatch(c, faisalStaff, {
        productId: "prod_conc",
        packIdOrName: "Unit",
        quantity: 10,
        referenceNo: "DSP-INT",
        reason: "Intervening dispatch",
      })
    );
    // Restore lot_conc back to 50 via owner adjustment -> increments version!
    const restoreReq = await forSharedTenant(bindings(), faisalOwner, (c) =>
      requestStockAdjustment(c, faisalOwner, {
        productId: "prod_conc",
        lotId: "lot_conc",
        countedAfterBaseQty: 50,
        reason: "Intervening receipt/restore",
      })
    );
    await forSharedTenant(bindings(), faisalOwner, (c) =>
      reviewStockAdjustment(c, faisalOwner, {
        adjustmentId: restoreReq.result.adjustmentId,
        decision: "approved",
        decisionReason: "Restore to 50",
      })
    );
    // Numeric qty is 50 again, yet staleReq MUST fail because lot.version changed!
    await expect(
      forSharedTenant(bindings(), faisalOwner, (c) =>
        reviewStockAdjustment(c, faisalOwner, {
          adjustmentId: staleReq.result.adjustmentId,
          decision: "approved",
          decisionReason: "Stale attempt",
        })
      )
    ).rejects.toThrow(DomainConflictError);

    // 2. Concurrent reservations competing for 50 units (30 each -> 1 succeeds, 1 fails)
    const [resA, resB] = await Promise.allSettled([
      forSharedTenant(bindings(), faisalSup, (c) =>
        createReservation(c, faisalSup, {
          customerId: "cust_s1",
          productId: "prod_conc",
          packIdOrName: "Unit",
          quantity: 30,
          orderRef: "RACE-A",
        })
      ),
      forSharedTenant(bindings(), faisalSup, (c) =>
        createReservation(c, faisalSup, {
          customerId: "cust_s1",
          productId: "prod_conc",
          packIdOrName: "Unit",
          quantity: 30,
          orderRef: "RACE-B",
        })
      ),
    ]);
    expect([resA.status, resB.status].sort()).toEqual(["fulfilled", "rejected"]);

    // 3. Idempotency replay & argument conflict
    const idem1 = await forSharedTenant(bindings(), faisalStaff, (c) =>
      flagDamagedQuarantine(c, faisalStaff, {
        productId: "prod_conc",
        lotId: "lot_conc",
        quantityBaseUnits: 2,
        reason: "Leaking seal",
        idempotencyKey: "idem-q-1",
      })
    );
    const idemReplay = await forSharedTenant(bindings(), faisalStaff, (c) =>
      flagDamagedQuarantine(c, faisalStaff, {
        productId: "prod_conc",
        lotId: "lot_conc",
        quantityBaseUnits: 2,
        reason: "Leaking seal",
        idempotencyKey: "idem-q-1",
      })
    );
    expect(idemReplay.replayed).toBe(true);
    expect(idemReplay.operationId).toBe(idem1.operationId);

    await expect(
      forSharedTenant(bindings(), faisalStaff, (c) =>
        flagDamagedQuarantine(c, faisalStaff, {
          productId: "prod_conc",
          lotId: "lot_conc",
          quantityBaseUnits: 5,
          reason: "Different args",
          idempotencyKey: "idem-q-1",
        })
      )
    ).rejects.toThrow(IdempotencyConflictError);

    // 4. Simultaneous same-day routine POs exceeding daily supplier limit (60k + 60k > 100k)
    await forSharedTenant(bindings(), faisalPo, async (c) => {
      await createPurchaseOrderDraft(c, faisalPo, {
        purchaseOrderId: "po_day_1",
        supplierId: "sup_est_conc",
        lines: [{ productId: "prod_conc", packIdOrName: "Unit", orderedPackQty: 60, unitPackCostPaisa: 100_000 }],
      });
      await createPurchaseOrderDraft(c, faisalPo, {
        purchaseOrderId: "po_day_2",
        supplierId: "sup_est_conc",
        lines: [{ productId: "prod_conc", packIdOrName: "Unit", orderedPackQty: 60, unitPackCostPaisa: 100_000 }],
      });
    });
    const [pDay1, pDay2] = await Promise.all([
      forSharedTenant(bindings(), faisalPo, (c) =>
        placePurchaseOrder(c, faisalPo, { expectedVersion: 1, purchaseOrderId: "po_day_1" })
      ),
      forSharedTenant(bindings(), faisalPo, (c) =>
        placePurchaseOrder(c, faisalPo, { expectedVersion: 1, purchaseOrderId: "po_day_2" })
      ),
    ]);
    expect([pDay1.result.status, pDay2.result.status].sort()).toEqual([
      "pending_approval",
      "placed",
    ]);

    // 5. 100-row Opening Inventory CSV benchmark & retry deduplication
    const csvRows = [
      "sku,pack_name,quantity,supplier_name,supplier_batch_no,expiry_date,storage_area,reason",
      ...Array.from({ length: 100 }, (_, i) =>
        `CONC-1,Unit,${i + 1},Established Oil Mills,CSV-${i + 1},2027-12-01,,Opening CSV row ${i + 1}`
      ),
    ].join("\n");
    const csvBytes = Buffer.byteLength(csvRows, "utf8");
    const t0 = Date.now();
    const imp1 = await forSharedTenant(bindings(), faisalAdmin, (c) =>
      importOpeningInventoryCsv(c, faisalAdmin, csvRows)
    );
    const csvMs = Date.now() - t0;
    expect(imp1.totalRows).toBe(100);
    expect(imp1.succeededRows).toBe(100);
    expect(imp1.failedRows).toBe(0);
    console.log(
      `[CSV Benchmark] 100 rows (${csvBytes} bytes): ${imp1.succeededRows} applied, ${imp1.failedRows} failed, ` +
        `${imp1.sqlStatementCount} SQL statements, validation=${imp1.validationMs}ms, import=${imp1.durationMs}ms, total=${csvMs}ms.`
    );

    // Retry same file -> all 100 skipped as duplicates!
    const imp2 = await forSharedTenant(bindings(), faisalAdmin, (c) =>
      importOpeningInventoryCsv(c, faisalAdmin, csvRows)
    );
    expect(imp2.succeededRows).toBe(0);
    expect(imp2.duplicateSkippedRows).toBe(100);
  });
});
