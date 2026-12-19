import { useState } from "react";
import type { View } from "../../src/widgets/contracts";
import { Budget, Pager, Icon, money, paisa, type Nav, type Order, type Write } from "./ui";
type Workspace = View<"buy">;
type Product = Workspace["recommendations"][number];
type Line = {
  poLineId?: string;
  id: string;
  name: string;
  unit: string;
  pack: string;
  packs: Product["packs"];
  quantity: string;
  price: string;
};

export function Purchasing({
  d,
  go,
  write,
  edit,
  dirty,
}: {
  d: Workspace;
  go: Nav;
  write: Write;
  edit?: Order;
  dirty: () => void;
}) {
  const [lines, set] = useState<Line[]>(
    () =>
      edit?.lines?.map((l) => ({
        poLineId: l.poLineId,
        id: l.productId,
        name: l.productName,
        unit: l.baseUnit,
        pack: l.packId || l.packName,
        packs: [
          { id: l.packId || l.packName, packName: l.packName, baseUnitMultiplier: l.packMultiplier },
        ],
        quantity: String(l.orderedPackQty),
        price: String(l.unitPackCostPaisa ?? 0).padStart(3,"0").replace(/(\d{2})$/, ".$1"),
      })) ?? [],
  );
  const [supplier, choose] = useState<Workspace["suppliers"][number] | undefined>(() =>
    d.suppliers.find((s) => s.supplierId === edit?.supplierId),
  );
  const [date, setDate] = useState(edit?.expectedDeliveryDate || "");
  const [error, warn] = useState("");
  const f = d.meta.filters;
  function change(next: Line[]) {
    dirty();
    set(next);
    warn("");
  }
  const total = lines.reduce((n, l) => n + Number(l.quantity) * paisa(l.price), 0);
  const can = d.meta.actions.includes("create");
  return (
    <>
      <div className="figures">
        <span>{f.search||f.catalog||f.productId?"Matching products":"Replenishment list"}<b>{d.totalCount}</b></span>
        <span>{d.budget.remainingPaisa<0?"Over budget":"Available"}<b>{money(d.budget.remainingPaisa)}</b></span>
        <span>Committed<b>{money(d.budget.committedPaisa)}</b></span>
        {d.pendingPurchaseApprovals!==undefined && <span>Pending approvals<b>{d.pendingPurchaseApprovals}</b></span>}
      </div>
      <form
        className="flex"
        onSubmit={(e) => {
          e.preventDefault();
          go("buy", {
            ...f,
            productId: undefined,
            cursor: "0",
            search: String(new FormData(e.currentTarget).get("search")),
          });
        }}
      >
        <input
          name="search"
          type="search"
          aria-label="Find product or SKU"
          defaultValue={String(f.search || "")}
          placeholder="Find product or SKU"
          maxLength={120}
        />
        <button>
          <Icon name="search" />
          Search
        </button>
        <button
          type="button"
          onClick={() =>
            go("buy", {
              ...f,
              search: undefined,
              productId: undefined,
              cursor: "0",
              catalog: !f.catalog,
            })
          }
        >
          {f.catalog ? "Low stock" : "All products"}
        </button>
      </form>
      <section>
        <header>
          <b>
            <Icon name="buy" />
            {f.catalog || f.search ? "Catalog" : "Replenishment"}
          </b>
          Base units
        </header>
        {!d.recommendations.length && <p>No matching products. Try the full catalog.</p>}
        {d.recommendations.map((i) => (
          <article key={i.productId} className="recommend">
            <span>
              <b>{i.name}</b><small>{i.sku} · {i.availableBaseQty} available · {i.inboundBaseQty} inbound</small>
              {d.supplyTerms?.filter(t=>t.productId===i.productId).map(t=><small key={t.productId}>{t.supplierName} · {t.leadTimeDays} days</small>)}
            </span>
            <span><strong>{i.recommendedBaseQty} {i.baseUnit}</strong>
              {i.packs[0] && <small>{Math.ceil(i.recommendedBaseQty/i.packs[0].baseUnitMultiplier)} × {i.packs[0].packName}</small>}
            </span>
            {can && (
              <button
                disabled={
                  !i.packs.length || lines.length >= 50 || lines.some((l) => l.id === i.productId)
                }
                onClick={() =>
                  change([
                    ...lines,
                    {
                      id: i.productId,
                      name: i.name,
                      unit: i.baseUnit,
                      packs: i.packs,
                      pack: i.packs[0].id,
                      quantity: String(
                        Math.max(1, Math.ceil(i.recommendedBaseQty / i.packs[0].baseUnitMultiplier)),
                      ),
                      price: "",
                    },
                  ])
                }
              >
                {!i.packs.length
                  ? "No packs"
                  : lines.some((l) => l.id === i.productId)
                    ? "Added"
                    : "+ Add"}
              </button>
            )}
            <details><summary>Why this quantity?</summary>
              <p>Minimum {i.reorderMinBaseQty} {i.baseUnit}. {i.explanation || "Calculation unavailable."}</p>
            </details>
          </article>
        ))}
      </section>
      <Pager d={d} go={go} />
      {can && (
        <section>
          <header>
            <b>{edit ? "Edit " + edit.purchaseOrderId : "Purchase draft"}</b>
            {edit && "Saving resets approval"}
          </header>
          <p>Draft only. Saving commits no funds. Place the order separately after review.</p>
          <form
            className="pad"
            noValidate
            onChange={dirty}
            onSubmit={(e) => {
              e.preventDefault();
              if (!supplier) return warn("Select a supplier.");
              if (!lines.length) return warn("Add at least one product.");
              if (
                !Number.isSafeInteger(total) ||
                lines.some(
                  (l) =>
                    !/^\d+$/.test(l.quantity) ||
                    Number(l.quantity) < 1 ||
                    !Number.isSafeInteger(
                      Number(l.quantity) * l.packs.find((p) => p.id === l.pack)!.baseUnitMultiplier,
                    ),
                )
              )
                return warn(
                  "Use positive whole packs and a nonnegative PKR cost with up to two decimal places.",
                );
              if (date && date < d.businessDate) return warn("Choose today or a later delivery date.");
              write(edit ? "edit_purchase_order" : "create_purchase_order", {
                ...(edit
                  ? { purchaseOrderId: edit.purchaseOrderId, expectedVersion: edit.version }
                  : {}),
                supplierId: supplier.supplierId,
                expectedDeliveryDate: date || undefined,
                lines: lines.map((l) => ({
                  ...(l.poLineId ? {poLineId:l.poLineId} : {}),
                  productId: l.id,
                  packIdOrName: l.pack,
                  orderedPackQty: Number(l.quantity),
                  unitPackCostPaisa: paisa(l.price),
                })),
              });
            }}
          >
            {f.supplierSearch && (
              <button
                type="button"
                onClick={() => go("buy", { ...f, supplierCursor: "0", supplierSearch: undefined })}
              >
                Show all suppliers
              </button>
            )}
            <div className="flex">
              <label>
                Supplier
                <select
                  value={supplier?.supplierId || ""}
                  onChange={(e) => choose(d.suppliers.find((s) => s.supplierId === e.target.value))}
                >
                  <option value="">Select supplier</option>
                  {supplier &&
                    !d.suppliers.includes(supplier) &&
                    !d.suppliers.some((s) => s.supplierId === supplier.supplierId) && (
                      <option value={supplier.supplierId}>{supplier.name}</option>
                    )}
                  {d.suppliers.map((s) => (
                    <option key={s.supplierId} value={s.supplierId}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Expected delivery
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              </label>
            </div>
            {!!Number(f.supplierCursor) && (
              <button
                type="button"
                onClick={() =>
                  go("buy", { ...f, supplierCursor: String(Math.max(0, Number(f.supplierCursor) - 20)) })
                }
              >
                Previous suppliers
              </button>
            )}
            {d.nextSupplierCursor && (
              <button
                type="button"
                onClick={() => go("buy", { ...f, supplierCursor: d.nextSupplierCursor! })}
              >
                More suppliers
              </button>
            )}
            {supplier && (
              <p>
                {supplier.isEstablished ? "Established" : "New supplier"} · Default lead time{" "}
                {supplier.defaultLeadTimeDays} days
              </p>
            )}
            {lines.map((l, n) => {
              const update = (patch: Partial<Line>) =>
                change(lines.map((x) => (x === l ? { ...x, ...patch } : x)));
              const pack = l.packs.find((p) => p.id === l.pack)!;
              const lead =
                d.suppliers
                  .find((s) => s.supplierId === supplier?.supplierId)
                  ?.products.find((p) => p.productId === l.id) ??
                supplier?.products.find((p) => p.productId === l.id);
              const cost = Number(l.quantity) * paisa(l.price);
              return (
                <div className="line" key={l.poLineId ?? l.id}>
                  <b>{l.name}</b>
                  {lead && " · " + lead.leadTimeDays + " days"}
                  {lead && lead.lastUnitCostPaisa > 0 && (
                    <small>Last unit cost {money(lead.lastUnitCostPaisa)} · verify the pack quote</small>
                  )}
                  <div className="flex">
                    <label>
                      Pack
                      <select value={l.pack} onChange={(e) => update({ pack: e.target.value })}>
                        {l.packs.map((p) => (
                          <option value={p.id} key={p.id}>
                            {p.packName} × {p.baseUnitMultiplier}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Packs
                      <input
                        inputMode="numeric"
                        value={l.quantity}
                        onChange={(e) => update({ quantity: e.target.value })}
                      />
                    </label>
                    <label>
                      PKR per pack
                      <input
                        inputMode="decimal"
                        value={l.price}
                        onChange={(e) => update({ price: e.target.value })}
                      />
                    </label>
                  </div>
                  <footer>
                    {Number(l.quantity) * pack.baseUnitMultiplier || 0} {l.unit} ·{" "}
                    {Number.isSafeInteger(cost) ? money(cost) : "Enter cost"}
                    {n >= (edit?.lines?.length || 0) && (
                      <button type="button" onClick={() => change(lines.filter((x) => x !== l))}>
                        Remove
                      </button>
                    )}
                  </footer>
                </div>
              );
            })}
            <p>
              {total>d.budget.remainingPaisa && lines.length>0 && <strong className="bad">Above available budget. Owner approval required.</strong>}
              Routine threshold {money(d.budget.routinePoLimitPaisa)}.{" "}
              {total > d.budget.routinePoLimitPaisa ? "Above threshold. " : ""}At placement the server
              checks daily purchases, supplier eligibility and budget. Exceptions go to the owner. Only
              placed orders commit funds.
            </p>
            {error && (
              <p className="bad" role="alert">
                {error}
              </p>
            )}
            <footer>
              <strong>Total {Number.isSafeInteger(total) ? money(total) : "—"}</strong>
              <button className="primary">{edit ? "Save changes" : "Create draft"}</button>
            </footer>
          </form>
        </section>
      )}
      <Budget b={d.budget} month={d.periodMonth} />
    </>
  );
}
