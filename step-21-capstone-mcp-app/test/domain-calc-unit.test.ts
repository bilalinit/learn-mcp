import { describe, expect, it } from "vitest";
import {
  allocateFefoLots,
  computeReorderRecommendation,
  computeStockSummary,
  InsufficientStockError,
} from "../src/domain/inventory-calc";
import {
  businessDateInTimezone,
  isLotExpired,
  multiplyExactInt,
  periodMonthInTimezone,
} from "../src/domain/money-and-time";
import { parseOpeningInventoryCsv } from "../src/services/opening-import-service";

describe("Step 21 pure inventory & monetary domain calculations", () => {
  it("computes sellable, quarantined, expired (without double counting), available, and shortage", () => {
    const lots = [
      // Healthy lot: 30 physical, 5 quarantined -> 25 sellable
      {
        id: "lot_1",
        productId: "p1",
        supplierId: "s1",
        supplierBatchNo: "B1",
        expiryDate: "2027-01-10",
        receivedAt: "2026-12-01T00:00:00Z",
        physicalBaseQty: 30,
        quarantinedBaseQty: 5,
        version: 1,
      },
      // Expired AND partially quarantined lot: 20 physical, 4 quarantined -> 16 expired (non-quarantined)
      {
        id: "lot_2",
        productId: "p1",
        supplierId: "s1",
        supplierBatchNo: "B2",
        expiryDate: "2026-12-10",
        receivedAt: "2026-11-01T00:00:00Z",
        physicalBaseQty: 20,
        quarantinedBaseQty: 4,
        version: 1,
      },
    ];

    const summary = computeStockSummary(lots, 30, "2026-12-15");
    expect(summary).toEqual({
      physicalBaseQty: 50,
      sellableBaseQty: 25,
      quarantinedBaseQty: 9,
      expiredBaseQty: 16,
      reservedBaseQty: 30,
      availableBaseQty: 0,
      shortageBaseQty: 5,
    });
  });

  it("allocates FEFO deterministically with null expiry last and tie-breaking by receivedAt/id", () => {
    const lots = [
      {
        id: "lot_null",
        productId: "p1",
        supplierId: "s1",
        supplierBatchNo: "BN",
        expiryDate: null,
        receivedAt: "2026-11-01T00:00:00Z",
        physicalBaseQty: 10,
        quarantinedBaseQty: 0,
        version: 1,
      },
      {
        id: "lot_b",
        productId: "p1",
        supplierId: "s2",
        supplierBatchNo: "B1",
        expiryDate: "2027-01-01",
        receivedAt: "2026-12-02T00:00:00Z",
        physicalBaseQty: 10,
        quarantinedBaseQty: 0,
        version: 1,
      },
      {
        id: "lot_a",
        productId: "p1",
        supplierId: "s1",
        supplierBatchNo: "B1",
        expiryDate: "2027-01-01",
        receivedAt: "2026-12-01T00:00:00Z",
        physicalBaseQty: 8,
        quarantinedBaseQty: 2,
        version: 1,
      },
    ];

    const alloc = allocateFefoLots(lots, 14, "2026-12-15");
    expect(alloc).toEqual([
      { lotId: "lot_a", allocatedBaseQty: 6, expiryDate: "2027-01-01", supplierBatchNo: "B1", version: 1 },
      { lotId: "lot_b", allocatedBaseQty: 8, expiryDate: "2027-01-01", supplierBatchNo: "B1", version: 1 },
    ]);

    expect(() => allocateFefoLots(lots, 30, "2026-12-15")).toThrow(InsufficientStockError);
  });

  it("handles Asia/Karachi dates, expiry boundary, integer overflow, and reorder math", () => {
    // 2026-12-31 19:30 UTC is 2027-01-01 00:30 Asia/Karachi!
    const instant = new Date("2026-12-31T19:30:00Z");
    expect(businessDateInTimezone(instant, "Asia/Karachi")).toBe("2027-01-01");
    expect(periodMonthInTimezone(instant, "Asia/Karachi")).toBe("2027-01");

    expect(isLotExpired("2026-12-15", "2026-12-15")).toBe(false); // usable through printed date
    expect(isLotExpired("2026-12-14", "2026-12-15")).toBe(true);

    expect(() => multiplyExactInt(1_000_000_000, 1_000_000_000, "overflow")).toThrow(RangeError);

    const rec = computeReorderRecommendation({
      sellableBaseQty: 15,
      reservedBaseQty: 10,
      inboundBaseQty: 0,
      reorderMinBaseQty: 20,
      leadTimeDays: 5,
      avgDailyDispatchBaseQty: null,
      packMultiplier: 12,
    });
    expect(rec.recommendedPackQty).toBe(2); // shortfall 15 -> ceil(15/12) = 2 packs (24 base)
    expect(rec.recommendedBaseQty).toBe(24);
  });

  it("validates opening CSV headers, row bounds, and duplicate row identities", async () => {
    const csv = [
      "sku,pack_name,quantity,supplier_name,supplier_batch_no,expiry_date,storage_area,reason",
      "OIL-5L,Carton,10,Lahore Mills,B-1,2027-06-01,Aisle 1,Opening count",
      "OIL-5L,Carton,10,Lahore Mills,B-1,2027-06-01,Aisle 1,Opening count",
      "SUG-1KG,Bag,-5,Lahore Mills,B-2,,Aisle 2,Bad qty",
    ].join("\n");

    const parsed = await parseOpeningInventoryCsv(csv);
    expect(parsed.totalRows).toBe(3);
    expect(parsed.validRows).toHaveLength(2);
    expect(parsed.validRows[0]!.rowIdentity).toBe(parsed.validRows[1]!.rowIdentity);
    expect(parsed.invalidRows).toHaveLength(1);
    expect(parsed.invalidRows[0]!.status).toBe("failed");
  });
});
