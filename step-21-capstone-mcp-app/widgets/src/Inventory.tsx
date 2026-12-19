import { Fragment } from "react";
import type { View } from "../../src/widgets/contracts";
import { Icon, Pager, type Nav, type Args } from "./ui";

export function Inventory({ d, go, back }: { d: View<"stock">; go: Nav; back: () => void }) {
  const f = d.meta.filters;
  const filter = (changes: Args) => go("stock", { ...f, cursor: "0", ...changes });
  const options: [string, string, boolean | number][] = [
    ["lowStockOnly", "Low stock", true],
    ["shortageOnly", "Shortages", true],
    ["expiringWithinDays", "Expiring in " + (f.expiringWithinDays || 30) + " days", 30],
    ["expiredOnly", "Expired", true],
    ["quarantinedOnly", "Quarantine", true],
  ];
  return (
    <>
      {!f.productId && (
        <>
          <form
            className="flex"
            key={String(f.search)}
            onSubmit={(e) => {
              e.preventDefault();
              filter({ search: String(new FormData(e.currentTarget).get("q")).trim() || undefined });
            }}
          >
            <input
              type="search"
              name="q"
              aria-label="Search company inventory"
              placeholder="Product or SKU"
              maxLength={120}
              defaultValue={String(f.search || "")}
            />
            <button>
              <Icon name="search" />
              Search
            </button>
            <select
              aria-label="Category"
              value={String(f.categoryId || "")}
              onChange={(e) => filter({ categoryId: e.target.value || undefined })}
            >
              <option value="">All categories</option>
              {d.categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </form>
          <div className="flex filters">
            <Icon name="filter" />
            {options.map(([key, label, value]) => (
              <button
                key={key}
                aria-pressed={!!f[key]}
                onClick={() => filter({ [key]: f[key] ? undefined : value })}
              >
                {label}
              </button>
            ))}
            <button onClick={() => go("stock")}>Clear filters</button>
          </div>
        </>
      )}
      <section>
        <table>
          <caption>{d.totalCount} matching products · quantities in base units</caption>
          <thead>
            <tr>
              {["Product", "Physical", "Sellable", "Reserved", "Available", "Held", "Min"].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {d.items.map((i) => (
              <Fragment key={i.productId}>
                <tr className={i.lots ? "selected" : ""}>
                  <th scope="row">
                    <button
                      aria-expanded={!!i.lots}
                      onClick={() => (i.lots ? (f.productId ? back() : go("stock")) : go("stock", { productId: i.productId }))}
                    >
                      {i.lots ? "−" : "+"} {i.name}
                    </button>
                    <small>
                      {i.sku} · {i.baseUnit} · {i.categoryName}
                      {i.expiringSoon && <em>Expiring</em>}
                      {!!i.expiredBaseQty && <em className="bad">Expired</em>}
                      {!!i.quarantinedBaseQty && <em>Quarantine</em>}
                    </small>
                  </th>
                  {[
                    i.physicalBaseQty,
                    i.sellableBaseQty,
                    i.reservedBaseQty,
                    i.availableBaseQty,
                    i.quarantinedBaseQty,
                    i.reorderMinBaseQty,
                  ].map((n, j) => (
                    <td
                      key={j}
                      data-label={["Physical", "Sellable", "Reserved", "Available", "Held", "Min"][j]}
                    >
                      {j === 3 && i.reorderStatus !== "ok" ? (
                        <em className={i.shortageBaseQty ? "bad" : ""}>
                          {n} · {i.shortageBaseQty ? i.shortageBaseQty + " short" : "Low"}
                        </em>
                      ) : (
                        n
                      )}
                    </td>
                  ))}
                </tr>
                {i.lots && (
                  <tr>
                    <td colSpan={7} className="detail">
                      {i.shortageBaseQty > 0 && (
                        <p className="bad">
                          {i.sellableBaseQty} sellable against {i.reservedBaseQty} reserved.{" "}
                          {i.shortageBaseQty} {i.baseUnit} short. Hold new promises until replenishment.
                        </p>
                      )}
                      <details open>
                        <summary>Packs & availability</summary>
                        {i.packs.map(p=><p key={p.id}>1 {p.packName} = {p.baseUnitMultiplier} {i.baseUnit} · {Math.floor(i.availableBaseQty/p.baseUnitMultiplier)} complete + {i.availableBaseQty%p.baseUnitMultiplier} loose</p>)}
                        <p>{i.expiredBaseQty} expired · {i.quarantinedBaseQty} held in quarantine</p>
                      </details>
                      <details open><summary>Lots by expiry</summary>
                      {!i.lots.length && <p>No physical lots.</p>}
                      {i.lots.map((l) => (
                        <article key={l.lotId}>
                          <span>
                            {l.supplierBatchNo} · {l.storageAreaName || "Unassigned"}
                            <small>Expiry {l.expiryDate || "unspecified"}</small>
                          </span>
                          {l.physicalBaseQty} physical · {l.quarantinedBaseQty} held
                        </article>
                      ))}
                      {!!f.lotCursor && (
                        <button onClick={() => filter({ lotCursor: undefined })}>First lots</button>
                      )}
                      {i.nextLotCursor && (
                        <button onClick={() => filter({ lotCursor: i.nextLotCursor! })}>
                          Next lots
                        </button>
                      )}
                      </details><details open><summary>Recent movements</summary>
                      {i.history?.map((h, n) => (
                        <p key={n}>
                          {h.at} · {h.type} · {h.delta}
                        </p>
                      ))}
                      {!i.history?.length && "No movements recorded."}
                      {!!f.movementCursor && <button onClick={()=>filter({movementCursor:undefined})}>Latest movements</button>}
                      {i.nextMovementCursor && <button onClick={()=>filter({movementCursor:i.nextMovementCursor!})}>Older movements</button>}
                      </details>
                      {d.meta.actions.includes("create") && (
                        <button onClick={() => go("buy", { productId: i.productId })}>
                          Plan reorder
                        </button>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
        {!d.items.length && <p>No matching products. Try clearing filters.</p>}
      </section>
      {!f.productId && <Pager d={d} go={go} />}
    </>
  );
}
