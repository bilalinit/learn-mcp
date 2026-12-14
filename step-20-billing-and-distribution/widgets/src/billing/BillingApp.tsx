import { Icon, UsagePanel } from "./UsagePanel";
import { handoff } from "./handoff";
import { useEffect, useState } from "react";
import { z } from "zod";
import { useMcpWidget } from "../shared/useMcpWidget";
const schema = z.object({
  checkoutOrigin: z.string().optional(),
  company: z.string(),
  plan: z.string().optional(),
  status: z.string().optional(),
  monthlyUSD: z.number().optional(),
  action: z.string(),
  change: z.string().optional(),
  reset: z.iso.datetime(),
  asOf: z.iso.datetime().optional(),
  periodStart: z.iso.datetime().nullish(),
  cancellation: z.iso.datetime().nullish(),
  renewal: z.iso.datetime().nullish(),
  options: z.array(z.enum(["pro", "business"])).optional(),
  meters: z.array(
    z.object({
      label: z.string(),
      used: z.int().nonnegative(),
      remaining: z.int().nonnegative(),
      total: z.number().positive(),
      reserved: z.int().nonnegative(),
    }),
  ),
});
export type Data = z.infer<typeof schema>;
export function BillingApp() {
  const { data, app, isConnected, supportsServerTools, safeAreaStyle, connectionError, toolError } =
    useMcpWidget<Data>("StockroomUsage", (v): v is Data => schema.safeParse(v).success);
  const [fresh, setFresh] = useState<Data>(),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  useEffect(() => {
    setFresh(undefined);
    setMessage("");
  }, [data]);
  const value = fresh ?? data;
  async function run(plan?: string) {
    if (!app || busy) return;
    setBusy(true);
    setMessage("");
    try {
      const r = await app.callServerTool({
        name: plan ? "upgrade_plan" : "get_my_plan",
        arguments: plan ? { plan } : {},
      });
      if (r.isError) throw Error();
      if (plan) {
        setMessage(await handoff(app, r, value?.checkoutOrigin));
      } else {
        setFresh(schema.parse(r.structuredContent));
        setMessage("Usage refreshed.");
      }
    } catch {
      setMessage("Request unavailable. Try again in chat.");
    } finally {
      setBusy(false);
    }
  }
  const failure = connectionError || toolError;
  const disconnected = !isConnected || !supportsServerTools;
  const disabled = busy || (!value && !failure) || disconnected;
  const options = value?.plan && value.plan !== "free" ? [] : value?.options ?? [];
  const padding = Object.fromEntries(
    Object.entries(safeAreaStyle ?? {}).map(([side, inset]) => [side, "calc(14px + " + inset + ")"]),
  );
  return (
    <main className="sr-shell billing" style={padding} aria-busy={busy || (!value && !failure)}>
      <header>
        <div className="pair">
          <div className="identity"><strong className="brand"><Icon name="mark"/>Stockroom</strong>
            <h2>{value?.company ?? "Company usage"}</h2></div>
          <button disabled={disabled} onClick={() => run()}><Icon name="refresh"/>{busy ? "Working…" : "Refresh"}</button>
        </div>
        {value?.plan && <div className="plan">
          <strong>{value.plan}</strong>
          <span className={value.status === "active" || value.status === "free" ? "healthy" : ""}>
            {value.cancellation ? "Cancellation scheduled" : value.status === "free" ? "Monthly usage" : value.status?.replaceAll("_", " ")}
          </span>
          <b>${value.monthlyUSD} <small>USD / month</small></b>
        </div>}
      </header>
      {value ? <UsagePanel value={value}/> : !failure && <p role="status">Loading company usage…</p>}
      {!options.length && value?.action && <p>{value.action}</p>}
      <div className="actions">
        {options.map(p => <button key={p} disabled={disabled} onClick={() => run(p)}>
          Review {p === "pro" ? "Pro" : "Business"} ↗
        </button>)}
      </div>
      <p role="status">{message || (disconnected && (failure || value) ? "To refresh usage, ask in chat for get_my_plan." : failure ? "Usage unavailable. Refresh or retry in chat." : "")}</p>
    </main>
  );
}
