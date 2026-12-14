import type { Data } from "./BillingApp";

const paths = {
  calls: "M8 6 2 12l6 6m8-12 6 6-6 6M14 3l-4 18",
  reports: "M3 3v18h18M8 16v-5m5 5V5m5 11V8",
  imports: "M12 16V3m-5 5 5-5 5 5M4 14v6h16v-6",
  refresh: "M20 10a8 8 0 1 0-1 7M20 4v6h-6",
  mark: "m12 2 10 5-10 5L2 7zM2 12l10 5 10-5M2 17l10 5 10-5",
  calendar: "M3 5h18v16H3zM7 3v4m10-4v4M3 10h18",
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}
const number = (n: number) => n.toLocaleString("en-US");
const date = (s: string, time = false) => new Date(s).toLocaleString("en-GB", {
  timeZone: "UTC", day: "numeric", month: "short", year: "numeric",
  ...(time ? {hour:"2-digit",minute:"2-digit",second:"2-digit"} : {}),
});

export function UsagePanel({ value }: { value: Data }) {
  const { meters, periodStart, asOf, reset, cancellation, renewal } = value;
  const days = asOf ? Math.ceil((Date.parse(reset) - Date.parse(asOf)) / 86400000) : 0;
  const pending = /awaiting|unverified|pending/.test(value.status ?? "");
  return <>
    <section aria-label="Company allowances" className="usage-grid">
      {meters.map((m,i) => {
        const kind = (["calls","reports","imports"] as const)[i] ?? "calls";
        const label = kind === "reports" ? "Sales reports" : m.label;
        const pct = m.used * 100 / m.total;
        const allocated = m.used + m.reserved;
        const warning = allocated > m.total ? "Over limit" : !m.remaining ? (m.reserved ? "Fully allocated" : "Limit reached")
          : m.remaining <= m.total / 10 ? "Near limit" : "";
        return <article key={label} className={kind + (warning ? m.remaining ? " near" : " full" : "")}>
          <h3><span><Icon name={kind}/></span>{label}</h3>
          <div className="metric"><b>{number(m.remaining)}</b> left</div>
          <div className="track" role="progressbar" aria-label={label + " used"} aria-valuemin={0}
            aria-valuemax={m.total} aria-valuenow={Math.min(allocated,m.total)}
            aria-valuetext={number(m.used)+" used, "+number(m.reserved)+" reserved, "+number(m.remaining)+" remaining of "+number(m.total)}>
            <i style={{width:Math.min(100,pct)+"%"}}/>
            <i className="held" style={{width:Math.min(Math.max(0,100-pct),m.reserved*100/m.total)+"%"}}/>
          </div>
          <div className="pair"><span>{number(m.used)} of {number(m.total)} used</span>
            <strong>{Number(pct.toFixed(2))}%</strong></div>
          {m.reserved > 0 && <small>{number(m.reserved)} reserved</small>}
          {warning && <strong role="status">{warning}</strong>}
        </article>;
      })}
    </section>
    <section className="cycle">
      <div className="pair"><h3><Icon name="calendar"/>Cycle · UTC</h3>
        {days > 0 && <span>{days} day{days === 1 ? "" : "s"} left</span>}</div>
      <dl>
        {periodStart && <div><dt>Current period</dt><dd>{date(periodStart)} – {date(reset)}</dd></div>}
        <div><dt>{cancellation ? "Cancellation" : renewal ? "Renewal & reset if paid" : "Next reset"}</dt>
          <dd>{date(cancellation ?? renewal ?? reset,true)}</dd></div>
      </dl>
      {cancellation && <p>Paid access ends then. Your remaining Free allowance resumes.</p>}
      {pending && <p>Payment verification is pending. Check again after processing.</p>}
      {value.status === "cancelled" && <p>Subscription ended. Free limits apply.</p>}
    </section>
  </>;
}
