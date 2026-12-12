import { useState } from "react";
import { useMcpWidget } from "../shared/useMcpWidget";
import { DataTable, KpiCards, moneyLabel, ReportSection, RevenueBars } from "../shared/DashboardParts";
import { dashboardPayload, isDashboardPayload, type DashboardInput, type DashboardResult } from "./payload";

const titles = { insights: "Sales insights", import: "CSV import status", draft: "Your draft order", events: "Sales activity", policy: "Policy evidence" };
type ViewData<K extends DashboardResult["view"]> = Extract<DashboardResult, { view: K }>["data"];

function renderView(result: DashboardResult, filter: "product" | "customer", onFilter: (value: "product" | "customer") => void) {
  switch (result.view) {
    case "insights": return <InsightsView data={result.data} filter={filter} onFilter={onFilter} />;
    case "import": {
      const data = result.data;
      return <>
        <p>{data.summary}</p>
        <KpiCards metrics={[
          { label: "Processed", value: data.rowsDone }, { label: "Failed", value: data.rowsFailed },
          { label: "Remaining", value: data.rowsRemaining },
        ]} />
        {data.refusalReason && <p>{data.refusalReason}</p>}
        {data.failures.length > 0 && <ReportSection title="Failed rows">
          <DataTable label="Failed import rows" rows={data.failures} rowKey={(row) => row.rowNumber}
            columns={[{ label: "CSV row", cell: (row) => row.rowNumber }, { label: "Diagnostic", cell: (row) => row.reason }]} />
          {data.failuresTruncated && <p>Showing the first {data.failures.length} failures.</p>}
        </ReportSection>}
      </>;
    }
    case "draft": {
      const { draft, itemCount, totalQuantity } = result.data;
      if (!draft) return <p>You have no active draft order.</p>;
      return <>
        <KpiCards metrics={[{ label: "Lines", value: itemCount }, { label: "Units", value: totalQuantity }]} />
        <ReportSection title="Order details">
          <dl><dt>Customer</dt><dd>{draft.customerId ?? "Unset"}</dd>
            <dt>Order date</dt><dd>{draft.orderDate ?? "Unset"}</dd>
            <dt>Status</dt><dd>{draft.status}</dd><dt>Expires</dt><dd>{draft.expiresAt}</dd></dl>
          {draft.items.length > 0 && <DataTable label="Draft line items" rows={draft.items} rowKey={(row) => row.productId}
            columns={[{ label: "Product", cell: (row) => row.productId }, { label: "Units", cell: (row) => row.quantity }]} />}
        </ReportSection>
      </>;
    }
    case "events": {
      const data = result.data;
      const latestThreshold = data.events.find((event) => event.name === "sales.threshold_reached");
      return <>
        <p>{data.summary}</p>
        {latestThreshold && <KpiCards metrics={[
          { label: `Revenue at crossing (${latestThreshold.data.month})`, value: moneyLabel(latestThreshold.data.monthTotal, latestThreshold.data.currency) },
          { label: "Threshold", value: moneyLabel(latestThreshold.data.threshold, latestThreshold.data.currency) },
        ]} />}
        {data.events.length > 0 && <DataTable label="Sales events, most recent first" rows={data.events}
          rowKey={(row) => row.eventId} columns={[
            { label: "Time", cell: (row) => row.timestamp }, { label: "Event", cell: (row) => row.name === "sales.threshold_reached" ? "Target crossed" : "Order created" },
            { label: "Record", cell: (row) => row.name === "sales.threshold_reached" ? row.data.month : row.data.orderId },
          ]} />}
        {data.hasMore && <p>More events are available. Ask for the next page to see earlier activity.</p>}
      </>;
    }
    case "policy": return <ReportSection title="Cited rules">
      <p>{result.data.message}</p>
      {result.data.abstained ? <p>No sufficiently relevant rule was found.</p> : result.data.passages.map((passage) =>
        <div key={`${passage.documentId}:${passage.line}`} className="sr-evidence">
          <strong>{passage.documentTitle} ({passage.documentId}, line {passage.line})</strong><p>{passage.content}</p>
        </div>
      )}
      <p>Assess a possible exception only when the order, return timing, and any required approval are documented.</p>
    </ReportSection>;
  }
}

function InsightsView({ data, filter, onFilter }: {
  data: ViewData<"insights">; filter: "product" | "customer"; onFilter: (value: "product" | "customer") => void;
}) {
  const comparison = data.kind === "comparison";
  const changes = data.contributions.filter((row) => row.dimension === filter);
  const [previous, current] = data.periods;
  return <>
    <p>{data.summary}</p>
    {comparison && previous && current && <KpiCards metrics={[
      { label: previous.month, value: moneyLabel(previous.revenue, data.currency) },
      { label: current.month, value: moneyLabel(current.revenue, data.currency) },
      { label: "Revenue change", value: moneyLabel(current.revenue - previous.revenue, data.currency) },
    ]} />}
    {data.periods.length > 0 && <RevenueBars label={comparison ? "Recorded revenue" : "Recorded history and projections"}
      currency={data.currency}
      values={[
        ...data.periods.map((p) => ({ label: p.month, value: p.revenue })),
        ...data.projections.map((p) => ({ label: p.month, value: p.revenue, projected: true })),
      ]} />}
    {data.contributions.length > 0 && <ReportSection title="Largest recorded contributions">
      <label>Breakdown <select className="sr-select" value={filter}
        onChange={(event) => onFilter(event.target.value === "customer" ? "customer" : "product")}>
        <option value="product">Products</option><option value="customer">Customers</option>
      </select></label>
      <DataTable label="Revenue contributions" rows={changes} rowKey={(_row, index) => index} columns={[
        { label: filter === "product" ? "Product" : "Customer", cell: (row) => row.label },
        { label: "Baseline", cell: (row) => moneyLabel(row.previous, data.currency) },
        { label: "Current", cell: (row) => moneyLabel(row.current, data.currency) },
        { label: "Change", cell: (row) => moneyLabel(row.delta, data.currency) },
      ]} />
    </ReportSection>}
  </>;
}

export function DashboardApp() {
  const { app, isConnected, connectionError, data, isCancelled, toolError, noticeText, safeAreaStyle } =
    useMcpWidget<DashboardInput>("StockroomDashboard", isDashboardPayload);
  const [dimension, setDimension] = useState<"product" | "customer">("product");
  const parsed = data ? dashboardPayload.safeParse(data) : null;
  const result = parsed?.success ? parsed.data : null;

  function changeFilter(next: "product" | "customer") {
    setDimension(next);
    if (app && isConnected && result?.view === "insights") {
      const months = result.data.periods.map((period) => period.month).join(", ");
      void app.updateModelContext({ content: [{ type: "text",
        text: `Sales comparison view: ${months}; showing contributions by ${next}. Use these months and grouping for follow-up questions.`,
      }] }).catch(() => { /* Hosts can omit model-context support. */ });
    }
  }

  return <main className="sr-shell" style={safeAreaStyle}>
    <header className="sr-header"><h1 className="sr-title">{result ? titles[result.view] : "Stockroom dashboard"}</h1></header>
    {(connectionError || toolError) && <p className="sr-banner sr-banner-error" role="alert">{toolError ?? connectionError?.message}</p>}
    {noticeText && <p role="status">{noticeText}</p>}
    {!result && !noticeText && !toolError && !connectionError && <p role="status">{isCancelled ? "Request cancelled." : "Waiting for dashboard data…"}</p>}
    {result && !toolError && !noticeText && renderView(result, dimension, changeFilter)}
  </main>;
}
