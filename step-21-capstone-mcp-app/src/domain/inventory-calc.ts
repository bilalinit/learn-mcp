import {
  assertNonNegativeInt,
  assertPositiveInt,
  isLotExpired,
} from "./money-and-time";

export interface InventoryLotSnapshot {
  id: string;
  productId: string;
  supplierId: string | null;
  supplierBatchNo: string;
  expiryDate: string | null;
  receivedAt: string;
  physicalBaseQty: number;
  quarantinedBaseQty: number;
  version: number;
}

export interface StockSummary {
  physicalBaseQty: number;
  sellableBaseQty: number;
  quarantinedBaseQty: number;
  expiredBaseQty: number;
  reservedBaseQty: number;
  availableBaseQty: number;
  shortageBaseQty: number;
}

export interface FefoAllocation {
  lotId: string;
  allocatedBaseQty: number;
  expiryDate: string | null;
  supplierBatchNo: string;
  version: number;
}

export class InsufficientStockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InsufficientStockError";
  }
}

/**
 * Compute authoritative stock quantities from lot snapshots and active reservations.
 *
 * - Physical: total goods physically in the warehouse (`SUM(physical_base_qty)`).
 * - Quarantined: damaged/held units (`SUM(quarantined_base_qty)`).
 * - Expired: non-quarantined units past expiry (`expiry_date < businessDate`) so
 *   goods that are both expired and quarantined are never double-counted against sellable.
 * - Sellable: non-expired, non-quarantined units.
 * - Available-to-promise: `max(0, sellable - reserved)`.
 * - Shortage: `max(0, reserved - sellable)`.
 */
export function computeStockSummary(
  lots: readonly InventoryLotSnapshot[],
  openReservedBaseQty: number,
  currentBusinessDate: string
): StockSummary {
  assertNonNegativeInt(openReservedBaseQty, "openReservedBaseQty");

  let physicalBaseQty = 0;
  let quarantinedBaseQty = 0;
  let expiredBaseQty = 0;
  let sellableBaseQty = 0;

  for (const lot of lots) {
    assertNonNegativeInt(lot.physicalBaseQty, "lot.physicalBaseQty");
    assertNonNegativeInt(lot.quarantinedBaseQty, "lot.quarantinedBaseQty");
    if (lot.quarantinedBaseQty > lot.physicalBaseQty) {
      throw new RangeError(`Lot ${lot.id} quarantined quantity exceeds physical quantity.`);
    }

    physicalBaseQty += lot.physicalBaseQty;
    quarantinedBaseQty += lot.quarantinedBaseQty;
    const unquarantined = lot.physicalBaseQty - lot.quarantinedBaseQty;

    if (isLotExpired(lot.expiryDate, currentBusinessDate)) {
      expiredBaseQty += unquarantined;
    } else {
      sellableBaseQty += unquarantined;
    }
  }

  const availableBaseQty = Math.max(0, sellableBaseQty - openReservedBaseQty);
  const shortageBaseQty = Math.max(0, openReservedBaseQty - sellableBaseQty);

  return {
    physicalBaseQty,
    sellableBaseQty,
    quarantinedBaseQty,
    expiredBaseQty,
    reservedBaseQty: openReservedBaseQty,
    availableBaseQty,
    shortageBaseQty,
  };
}

/**
 * Deterministic FEFO lot allocation:
 * 1. Exclude expired and fully quarantined lots.
 * 2. Order by `expiryDate ASC NULLS LAST`, then `receivedAt ASC`, then `id ASC`.
 */
export function allocateFefoLots(
  lots: readonly InventoryLotSnapshot[],
  neededBaseQty: number,
  currentBusinessDate: string
): FefoAllocation[] {
  assertPositiveInt(neededBaseQty, "neededBaseQty");

  const eligible = lots
    .filter((lot) => !isLotExpired(lot.expiryDate, currentBusinessDate))
    .map((lot) => ({
      lot,
      sellable: lot.physicalBaseQty - lot.quarantinedBaseQty,
    }))
    .filter((entry) => entry.sellable > 0)
    .sort((a, b) => {
      const expA = a.lot.expiryDate;
      const expB = b.lot.expiryDate;
      if (expA !== expB) {
        if (expA === null) return 1;
        if (expB === null) return -1;
        return expA < expB ? -1 : 1;
      }
      if (a.lot.receivedAt !== b.lot.receivedAt) {
        return a.lot.receivedAt < b.lot.receivedAt ? -1 : 1;
      }
      return a.lot.id < b.lot.id ? -1 : a.lot.id > b.lot.id ? 1 : 0;
    });

  let remaining = neededBaseQty;
  const allocations: FefoAllocation[] = [];

  for (const { lot, sellable } of eligible) {
    if (remaining === 0) break;
    const take = Math.min(remaining, sellable);
    allocations.push({
      lotId: lot.id,
      allocatedBaseQty: take,
      expiryDate: lot.expiryDate,
      supplierBatchNo: lot.supplierBatchNo,
      version: lot.version,
    });
    remaining -= take;
  }

  if (remaining > 0) {
    throw new InsufficientStockError(
      `Insufficient non-expired sellable stock: short by ${remaining} base unit(s).`
    );
  }

  return allocations;
}

export interface ReorderRecommendation {
  recommendedBaseQty: number;
  recommendedPackQty: number;
  packMultiplier: number;
  netProjectedBaseQty: number;
  targetBufferBaseQty: number;
  explanation: string;
}

/**
 * Explainable, deterministic reorder suggestion without inventing demand forecasts
 * when historical consumption is absent.
 */
export function computeReorderRecommendation(input: {
  sellableBaseQty: number;
  reservedBaseQty: number;
  inboundBaseQty: number;
  reorderMinBaseQty: number;
  leadTimeDays: number;
  avgDailyDispatchBaseQty: number | null;
  packMultiplier: number;
}): ReorderRecommendation {
  assertPositiveInt(input.packMultiplier, "packMultiplier");
  const netProjectedBaseQty =
    input.sellableBaseQty + input.inboundBaseQty - input.reservedBaseQty;

  const leadTimeDemand =
    input.avgDailyDispatchBaseQty !== null && input.avgDailyDispatchBaseQty > 0
      ? Math.ceil(input.avgDailyDispatchBaseQty * Math.max(0, input.leadTimeDays))
      : 0;
  const targetBufferBaseQty = input.reorderMinBaseQty + leadTimeDemand;
  const rawShortfall = Math.max(0, targetBufferBaseQty - netProjectedBaseQty);
  const recommendedPackQty =
    rawShortfall === 0 ? 0 : Math.ceil(rawShortfall / input.packMultiplier);
  const recommendedBaseQty = recommendedPackQty * input.packMultiplier;

  const demandNote =
    input.avgDailyDispatchBaseQty !== null && input.avgDailyDispatchBaseQty > 0
      ? `lead-time buffer ${leadTimeDemand} (${Number(input.avgDailyDispatchBaseQty.toFixed(2))}/day * ${input.leadTimeDays}d)`
      : "insufficient dispatch history (using reorder minimum only)";

  return {
    recommendedBaseQty,
    recommendedPackQty,
    packMultiplier: input.packMultiplier,
    netProjectedBaseQty,
    targetBufferBaseQty,
    explanation: `Projected net ${netProjectedBaseQty} (sellable ${input.sellableBaseQty} + inbound ${input.inboundBaseQty} - reserved ${input.reservedBaseQty}) vs target ${targetBufferBaseQty} (min ${input.reorderMinBaseQty}; ${demandNote}); rounded up to ${recommendedPackQty} pack(s) of ${input.packMultiplier}.`,
  };
}
