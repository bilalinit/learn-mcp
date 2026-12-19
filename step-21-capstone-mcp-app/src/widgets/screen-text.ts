import type { Screen } from "./contracts";

export function pkr(value: number) {
  const digits = Math.abs(value).toString().padStart(3, "0");
  return "PKR " + (value < 0 ? "-" : "") + digits.slice(0,-2) + "." + digits.slice(-2);
}

function budget(month: string, b: NonNullable<Extract<Screen,{screen:"dashboard"}>["budget"]>) {
  return `Budget ${month}: limit ${pkr(b.budgetLimitPaisa)}, spent ${pkr(b.spentPaisa)}, committed ${pkr(b.committedPaisa)}, remaining ${pkr(b.remainingPaisa)}` +
    (b.remainingPaisa < 0 ? " (over budget)" : b.remainingPaisa === 0 ? " (exhausted)" : "");
}

function packs(q: number, size: number, name: string, unit: string) {
  return `${Math.floor(q/size)} × ${name} + ${q%size} ${unit}`;
}

// Keep text aligned with the validated widget page. A long page can be read in
// sections without advancing any database cursor or skipping records.
export function boundedText(lines: string[], start = 0) {
  // Business labels can contain newlines. Keep each record on one line and
  // allow even an unusually long field to be continued on the next call.
  const rows = lines.flatMap(line => {
    const value = line.replace(/[\r\n\u2028\u2029]/g, " ");
    return value.length <= 6000 ? [value] : value.match(/.{1,6000}/gu) ?? [];
  });
  let text = "";
  for (let i=start; i<rows.length; i++) {
    const line = rows[i];
    if (text && text.length + line.length > 12000)
      return text + `Text truncated. Repeat these arguments with textCursor=${i} before advancing other cursors.`;
    text += line + "\n";
  }
  return text.trimEnd() || "No further text on this page.";
}

export function screenText(d: Screen) {
  const lines: string[] = [];
  if (d.screen === "dashboard") {
    if (d.pendingOrder) lines.push(`Pending order: ${d.pendingOrder.supplierName} · ${pkr(d.pendingOrder.totalPaisa)}`);
    if (d.budget) lines.push(budget(d.budget.periodMonth,d.budget));
    if (d.counts.pendingPurchaseApprovals !== undefined)
      lines.push("Pending purchase approvals: " + d.counts.pendingPurchaseApprovals);
    lines.push(`Quarantined products: ${d.counts.quarantinedProducts}, expired: ${d.counts.expiredProducts}. Low stock includes shortages.`);
    for (const i of d.urgentShortages) lines.push(`${i.sku} short ${i.shortageBaseQty} ${i.baseUnit}`);
    if (d.counts.shortageProducts > d.urgentShortages.length) lines.push("More shortages: list_stock shortageOnly=true.");
    for (const o of d.overdueDeliveries.slice(0,3)) lines.push(`${o.purchaseOrderId} due ${o.expectedDeliveryDate}`);
    if (d.counts.overdueDeliveries > 3) lines.push("More overdue orders: list_or_get_purchase_orders overdueOnly=true.");
    return lines.join("\n");
  }
  const count = d.screen==="buy" ? d.recommendations.length : d.items.length;
  const label = d.screen==="buy" ? (d.meta.filters.catalog || d.meta.filters.search || d.meta.filters.productId ? "Product calculations" : "Recommendations") :
    d.screen==="orders" ? "Purchase orders" : "Products";
  lines.push(`${label} (${d.businessDate}): returned ${count} of ${d.totalCount}. ` +
    (d.nextCursor ? `More results: cursor="${d.nextCursor}".` : "End of results."));
  if (d.screen==="stock") {
    if (d.items.some(i=>!i.lots)) lines.push("Use productId for packs, lots and movements.");
    for (const i of d.items) {
      lines.push(`${i.sku} (${i.name}) productId=${i.productId} [${i.baseUnit}] physical ${i.physicalBaseQty}, sellable ${i.sellableBaseQty}, reserved ${i.reservedBaseQty}, available ${i.availableBaseQty}, shortage ${i.shortageBaseQty}, quarantined ${i.quarantinedBaseQty}, expired ${i.expiredBaseQty}, minimum ${i.reorderMinBaseQty} [${i.reorderStatus}]`);
      if (!i.lots) continue;
      for (const p of i.packs) lines.push(`1 ${p.packName} = ${p.baseUnitMultiplier} ${i.baseUnit}. Available: ${packs(i.availableBaseQty,p.baseUnitMultiplier,p.packName,i.baseUnit)}`);
      if (!i.lots.length) lines.push("No stocked lots on this page.");
      for (const l of i.lots) lines.push(`Batch ${l.supplierBatchNo} (lot ${l.lotId}) at ${l.storageAreaName ?? l.storageAreaId ?? "unspecified"}: physical ${l.physicalBaseQty} ${i.baseUnit}, quarantined ${l.quarantinedBaseQty}, expiry ${l.expiryDate ?? "unspecified"}`);
      if (i.nextLotCursor) lines.push(`More lots: lotCursor="${i.nextLotCursor}".`);
      for (const m of i.history ?? []) lines.push(`${m.at} ${m.type}: ${m.delta} ${i.baseUnit}`);
      if (i.nextMovementCursor) lines.push(`More movements: movementCursor="${i.nextMovementCursor}".`);
    }
  } else if (d.screen==="buy") {
    lines.push(budget(d.periodMonth,{...d.budget,periodMonth:d.periodMonth}), "Routine limit " + pkr(d.budget.routinePoLimitPaisa) + ". Use search for SKU or productId for exact details.");
    if (d.pendingPurchaseApprovals !== undefined) lines.push("Pending purchase approvals: "+d.pendingPurchaseApprovals);
    for (const r of d.recommendations) {
      const terms = d.supplyTerms?.find(t=>t.productId===r.productId);
      lines.push(`${r.sku} (${r.name}) productId=${r.productId}: suggest ${r.recommendedBaseQty} ${r.baseUnit}. ${r.explanation ?? ""} Pack: ${r.packs[0]?.packName ?? r.baseUnit}. ` +
        (terms ? `${terms.supplierName}, lead time ${terms.leadTimeDays} days.` : "No supplier lead time available."));
      if (count===1) for (const s of d.suppliers) {
        const link = s.products.find(p=>p.productId===r.productId);
        if (link) lines.push(`${s.name} [${s.supplierId}] ${s.isEstablished?"established":"new"}, lead ${link.leadTimeDays} days, last unit cost ${pkr(link.lastUnitCostPaisa)}`);
      }
    }
    if (d.nextSupplierCursor) lines.push(`More suppliers: supplierCursor="${d.nextSupplierCursor}".`);
  } else {
    if (d.items.some(o=>!o.lines)) lines.push("Use purchaseOrderId for line and receipt details.");
    for (const o of d.items) {
      lines.push(`${o.purchaseOrderId} [${o.status}] ${o.supplierName} (v${o.version}), expected ${o.expectedDeliveryDate ?? "unspecified"}`);
      if (!o.lines) continue;
      lines.push("Owner approval required: " + (o.requiresOwnerApproval?"yes":"no"));
      if (o.approvalReason) lines.push("Approval reason (record): " + JSON.stringify(o.approvalReason));
      for (const key of ["total","committed","spent","cancelled"] as const) {
        const value = o[`${key}Paisa` as const];
        if (value!==undefined) lines.push(key+" "+pkr(value));
      }
      for (const l of o.lines) {
        lines.push(`${l.sku} ${l.productName} [${l.poLineId}] ordered ${l.orderedPackQty} × ${l.packName} of ${l.packMultiplier} = ${l.orderedBaseQty} ${l.baseUnit}` +
          (l.unitPackCostPaisa===undefined?"":`, ${pkr(l.unitPackCostPaisa)} per ${l.packName}`));
        for (const [name,q] of [["accepted",l.receivedAcceptedBaseQty],["damaged",l.receivedDamagedBaseQty],["cancelled",l.cancelledBaseQty],["outstanding",l.outstandingBaseQty]] as const)
          lines.push(`${name} ${q} ${l.baseUnit} (${packs(q,l.packMultiplier,l.packName,l.baseUnit)})`);
      }
      if (!o.receipts) lines.push("Receipt history unavailable.");
      else if (!o.receipts.length) lines.push(Number(d.meta.filters.historyCursor) > 0 ? "No receipts on this page." : "No receipts.");
      for (const r of o.receipts ?? []) {
        lines.push(`Receipt ${r.receiptId} on ${r.receivedAt}`);
        for (const b of r.batches ?? []) {
          const quantities = b.acceptedBaseQty === undefined || b.damagedBaseQty === undefined
            ? "" : `: accepted ${b.acceptedBaseQty}, damaged ${b.damagedBaseQty} base units`;
          lines.push(`Batch ${b.batch} for ${b.poLineId} [${b.receiptLineId}]${quantities}`);
        }
      }
      for (const a of o.approvals ?? []) lines.push(`Decision ${a.decision} on ${a.createdAt}${a.selfApproved?" (self-approved)":""}`);
      for (const v of o.priceRevisions ?? []) lines.push(`Revision ${v.revisionId} ${v.scope} ${v.status} for ${v.poLineId}, change ${pkr(v.deltaPaisa)}`);
      if (o.priceRevisions?.length===0 && !Number(d.meta.filters.historyCursor)) lines.push("No price revisions.");
      if (o.nextHistoryCursor) lines.push(`History truncated. More history: historyCursor="${o.nextHistoryCursor}".`);
    }
  }
  return boundedText(lines,Number(d.meta.filters.textCursor ?? 0));
}

