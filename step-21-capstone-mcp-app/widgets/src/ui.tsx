import type { Screen, View } from "../../src/widgets/contracts";
export type Args = Record<string, string | number | boolean | undefined>;
export type Nav = (screen: Screen["screen"], args?: Args) => void;
export type Write = (tool: string, args: Record<string, unknown>) => void;
export type Order = View<"orders">["items"][number];
export const money = (p: number) =>
  "PKR " +
  Math.floor(Math.abs(p) / 100).toLocaleString("en-US") +
  "." +
  String(Math.abs(p) % 100).padStart(2, "0");
export function paisa(s: string) {
  if (!/^\d{1,13}(\.\d{1,2})?$/.test(s)) return NaN;
  const [r, f = ""] = s.split(".");
  return Number(r) * 100 + Number(f.padEnd(2, "0"));
}
const paths = {
  brand: "M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  calendar:"M4 5h16v16H4zM4 10h16M8 3v4M16 3v4",
  next:"M9 6l6 6-6 6",
  person:"M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0",
  layers:"M12 2l5 3v6l-5 3-5-3V5zM7 5l5 3 5-3M12 8v6M7 11l-5 3v6l5 2 5-2 5 2 5-2v-6l-5-3M2 14l5 3 5-3 5 3 5-3M7 17v5M12 14v6M17 17v5",
  refresh: "M20 10A8 8 0 1 0 19 16M20 4v6h-6",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6",
  filter: "M2 4h20l-8 9v6l-4 2v-8z",
  stock: "M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M8 5l9 5",
  buy: "M2 3h3l3 13h11l3-9H6M10 20a1 1 0 1 1-2 0 1 1 0 1 1 2 0M20 20a1 1 0 1 1-2 0 1 1 0 1 1 2 0",
  orders: "M5 2h14v20H5zM9 7h6M9 12h6M9 17h4",
  approve: "M5 2h9l5 5v15H5zM14 2v6h5M8 14l3 3 5-5",
  truck:
    "M2 17V5h12v12H8M14 9h4l4 5v3h-2M8 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0M20 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  dashboard: "M12 2L2 21h20zM12 9v5M12 17v.4",
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Pager({ d, go }: { d: Exclude<Screen, View<"dashboard">>; go: Nav }) {
  const f = d.meta.filters,
    start = Number(f.cursor || 0),
    size = Number(f.limit || 25);
  return (
    <footer>
      <span>
        {d.totalCount > start ? start + 1 + "–" + Math.min(start + size, d.totalCount) + " of " : ""}
        {d.totalCount} {d.totalCount === 1 ? "match" : "matches"}
      </span>
      {start > 0 && (
        <button onClick={() => go(d.screen, { ...f, cursor: String(Math.max(0, start - size)) })}>
          Previous
        </button>
      )}
      {d.nextCursor && (
        <button onClick={() => go(d.screen, { ...f, cursor: d.nextCursor! })}>Next →</button>
      )}
      {start > 0 && start >= d.totalCount && (
        <button onClick={() => go(d.screen, { ...f, cursor: "0" })}>Start again</button>
      )}
    </footer>
  );
}
const compactMoney = (p:number) => money(p).replace(/\.00$/, "");
export function Budget({
  b,
  month,
}: {
  b: Omit<NonNullable<View<"dashboard">["budget"]>, "periodMonth">;
  month: string;
}) {
  const total = Math.max(1, b.budgetLimitPaisa, b.spentPaisa + b.committedPaisa);
  return (
    <section className="budget">
      <header>
        <div><h2>Monthly budget</h2><small>{new Date(month+"-01T12:00Z").toLocaleDateString("en-GB",{month:"short",year:"numeric",timeZone:"UTC"})}</small></div>
        <strong className={b.remainingPaisa < 0 ? "bad" : ""}>
          {b.remainingPaisa < 0 ? money(b.remainingPaisa) : compactMoney(b.remainingPaisa)} {b.remainingPaisa < 0 ? "over" : b.remainingPaisa === 0 ? (b.budgetLimitPaisa ? "exhausted" : "allocated") : "left"}
        </strong>
      </header>
      <div className="bar" aria-hidden="true">
        <i style={{ width: (b.spentPaisa * 100) / total + "%" }} />
        <i style={{ width: (b.committedPaisa * 100) / total + "%" }} />
      </div>
      <footer>
        <span>Spent<b>{compactMoney(b.spentPaisa)}</b></span>
        <span>Committed<b>{compactMoney(b.committedPaisa)}</b></span>
        <span>Limit<b>{compactMoney(b.budgetLimitPaisa)}</b></span>
      </footer>
    </section>
  );
}
export function Dashboard({ d, go }: { d: View<"dashboard">; go: Nav }) {
  const c = d.counts;
  const metrics = [
    ["Shortages", c.shortageProducts, "dashboard", "critical", () => go("stock",{shortageOnly:true})],
    ["Low stock", c.lowStockProducts, "layers", "warning", () => go("stock",{lowStockOnly:true})],
    ["Overdue POs", c.overdueDeliveries, "buy", "warning", () => go("orders",{overdueOnly:true})],
    ["Pending approvals", c.pendingPurchaseApprovals, "person", "", () => go("orders",{status:"pending_approval"})],
  ] as const;
  return <>
    <div className="metrics">
      {metrics.map(([label,n,icon,tone,open])=>n!==undefined &&
        <button key={label} onClick={open} className={tone}>
          <Icon name={icon}/><span>{label}</span><strong>{n}</strong>
        </button>)}
    </div>
    <section className="attention">
      <header><h2>Needs attention</h2></header>
      {!c.shortageProducts && <p>No shortages today.</p>}
      {d.urgentShortages.map(i=>
        <button key={i.productId} className="row critical" onClick={()=>go("stock",{productId:i.productId})}>
          <Icon name="dashboard"/><span>{i.name}<small>{i.sku} · {i.availableBaseQty} available</small></span>
          <em className="bad">{i.shortageBaseQty} {i.baseUnit} short</em><Icon name="next"/>
        </button>)}
      {c.shortageProducts>d.urgentShortages.length && <button className="row" onClick={()=>go("stock",{shortageOnly:true})}>All {c.shortageProducts} shortages <Icon name="next"/></button>}
      {c.overdueDeliveries>0 ? <details>
        <summary className="row warning"><Icon name="truck"/><span>Overdue deliveries<small>{c.overdueDeliveries} purchase orders</small></span><strong>View orders</strong><Icon name="next"/></summary>
        {d.overdueDeliveries.map(o=><button className="row" key={o.purchaseOrderId} onClick={()=>go("orders",{purchaseOrderId:o.purchaseOrderId})}>
          <span>{o.supplierName}<small>{o.purchaseOrderId}</small></span>Due {o.expectedDeliveryDate}<Icon name="next"/>
        </button>)}
        <button className="row" onClick={()=>go("orders",{overdueOnly:true})}>All {c.overdueDeliveries} overdue orders <Icon name="next"/></button>
      </details> : <p>No overdue deliveries.</p>}
      {!!c.pendingPurchaseApprovals && <button className="row" onClick={()=>go("orders",{status:"pending_approval"})}>
        <Icon name="approve"/><span>Purchase approval<small>{d.pendingOrder ? d.pendingOrder.supplierName+" · "+compactMoney(d.pendingOrder.totalPaisa) : c.pendingPurchaseApprovals+" pending"}</small></span><strong>Review</strong><Icon name="next"/>
      </button>}
      {!!c.pendingAdjustments && <div className="row"><Icon name="stock"/><span>Stock adjustments<small>Ask for pending adjustments in chat</small></span><em>{c.pendingAdjustments} pending</em></div>}
    </section>
    {d.budget && <Budget b={d.budget} month={d.budget.periodMonth}/>}
    <details className="overview">
      <summary>{c.activeProducts} active products · {c.openReservations} open reservations</summary>
      <div className="flex">
        <button onClick={()=>go("stock",{quarantinedOnly:true})}>{c.quarantinedProducts} quarantined</button>
        <button onClick={()=>go("stock",{expiredOnly:true})}>{c.expiredProducts} expired</button>
        {c.pendingAdjustments!==undefined && <span>{c.pendingAdjustments} pending adjustments</span>}
      </div>
      <p>Low stock includes shortages.</p>
    </details>
    <footer>
      <button onClick={()=>go("stock")}><Icon name="stock"/>Inventory</button>
      <button onClick={()=>go("orders")}><Icon name="orders"/>Orders</button>
      {d.budget && <button className="primary" onClick={()=>go("buy")}><Icon name="buy"/>Plan purchases</button>}
    </footer>
  </>;
}
