import { useEffect, useMemo, useRef, useState } from "react";
import { isSalesSummaryPayload } from "../shared/payload";
import { SERVER_TOOL_TIMEOUT_MS, useMcpWidget } from "../shared/useMcpWidget";
import { KpiCards, WidgetForm, moneyLabel } from "../shared/DashboardParts";
import { extractToolResultData } from "../shared/payload";
import { z } from "zod";

type GroupBy = "month" | "product" | "customer";
type MetricMode = "revenue" | "units";

interface SalesRow {
  label: string;
  orderCount?: number;
  unitsSold?: number;
  revenue?: number;
  totalSpend?: number;
}

interface SalesSummaryPayload {
  companyId: string;
  companyName: string;
  groupBy: GroupBy;
  currency?: string;
  startDate?: string;
  endDate?: string;
  includeCancelled: boolean;
  limit: number;
  seeded: boolean;
  rowCount: number;
  totalGroupCount: number;
  truncated: boolean;
  fullPeriodRevenue: number;
  fullPeriodUnitsSold: number;
  rows: SalesRow[];
  summary: string;
}

interface SalesSummaryArgs {
  groupBy?: GroupBy;
  startDate?: string;
  endDate?: string;
  includeCancelled?: boolean;
  limit?: number;
}

function rowRevenue(row: SalesRow): number {
  if (typeof row.revenue === "number") return row.revenue;
  if (typeof row.totalSpend === "number") return row.totalSpend;
  return 0;
}

const summaryArgs = z.object({
  groupBy: z.enum(["month", "product", "customer"]).optional(),
  startDate: z.iso.date().optional(),
  endDate: z.iso.date().optional(),
  includeCancelled: z.boolean().optional(),
  limit: z.number().int().min(1).max(25).optional(),
});

function truncateLabel(label: string, maxLen = 22): string {
  return label.length > maxLen ? `${label.slice(0, maxLen - 1)}…` : label;
}

export function SalesChartApp() {
  const {
    app,
    isConnected,
    connectionError,
    supportsServerTools,
    safeAreaStyle,
    data,
    toolArgs,
    isStreamingInput,
    isCancelled,
    toolError,
    noticeText,
    applyToolResult,
  } = useMcpWidget<SalesSummaryPayload, SalesSummaryArgs>(
    "StockroomSalesChart",
    isSalesSummaryPayload
  );

  const [metric, setMetric] = useState<MetricMode>("revenue");
  const [showTable, setShowTable] = useState(true);
  const [isLoadingTool, setIsLoadingTool] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const parsedArgs = summaryArgs.safeParse(toolArgs);
  const initialArgs = parsedArgs.data;
  const activeStart = data ? data.startDate : initialArgs?.startDate;
  const activeEnd = data ? data.endDate : initialArgs?.endDate;
  const formatMoney = (amount: number) => moneyLabel(amount, data?.currency);

  const rows = data?.rows ?? [];
  const activeGroupBy = data?.groupBy ?? initialArgs?.groupBy ?? "month";
  const includeCancelled = data?.includeCancelled ?? initialArgs?.includeCancelled ?? false;

  useEffect(() => {
    setStartDate(activeStart ?? "");
    setEndDate(activeEnd ?? "");
  }, [activeStart, activeEnd]);

  useEffect(() => {
    setShowTable(rows.length <= 6);
  }, [rows.length]);

  const chartItems = useMemo(() => {
    const mapped = rows.map((row) => ({
      label: row.label,
      revenue: rowRevenue(row),
      units: row.unitsSold ?? 0,
      orders: row.orderCount ?? 0,
    }));
    const maxVal = mapped.reduce((max, item) => {
      const val = metric === "revenue" ? item.revenue : item.units;
      return val > max ? val : max;
    }, 0);
    return { mapped, maxVal: maxVal > 0 ? maxVal : 1 };
  }, [rows, metric]);

  async function refreshSummary(next: {
    groupBy?: GroupBy;
    includeCancelled?: boolean;
    dates?: { start: string; end: string };
  }): Promise<void> {
    if (!app || !isConnected || !supportsServerTools) return;
    const reqId = ++requestSeqRef.current;
    setIsLoadingTool(true);
    setActionError(null);
    try {
      const groupBy = next.groupBy ?? activeGroupBy;
      const start = next.dates ? next.dates.start || undefined : activeStart;
      const end = next.dates ? next.dates.end || undefined : activeEnd;
      if ((start && !z.iso.date().safeParse(start).success) ||
          (end && !z.iso.date().safeParse(end).success) || (start && end && start > end)) {
        setActionError("Enter valid dates with the start on or before the end.");
        return;
      }
      const result = await app.callServerTool(
        {
          name: "get_sales_summary",
          arguments: {
            groupBy,
            includeCancelled: next.includeCancelled ?? includeCancelled,
            startDate: start,
            endDate: end,
            limit: data?.limit ?? initialArgs?.limit ?? 10,
          },
        },
        { timeout: SERVER_TOOL_TIMEOUT_MS }
      );
      if (reqId !== requestSeqRef.current) return;
      applyToolResult(result);
      const updated = extractToolResultData(result, isSalesSummaryPayload).data;
      if (updated) {
        void app.updateModelContext({ content: [{ type: "text",
          text: `Sales chart filters: ${updated.startDate ?? "no start bound"} to ${updated.endDate ?? "no end bound"} (inclusive), grouped by ${updated.groupBy}, showing ${metric}, cancelled orders ${updated.includeCancelled ? "included" : "excluded"}.`,
        }] }).catch(() => { /* Context updates are optional on the host. */ });
      }
    } catch (err) {
      if (reqId !== requestSeqRef.current) return;
      setActionError(err instanceof Error ? err.message : "Failed to update sales chart.");
    } finally {
      if (reqId === requestSeqRef.current) {
        setIsLoadingTool(false);
      }
    }
  }

  function changeMetric(next: MetricMode) {
    setMetric(next);
    if (!app || !isConnected || !data) return;
    void app.updateModelContext({ content: [{ type: "text",
      text: `Sales chart now shows ${next}, grouped by ${data.groupBy}, for ${activeStart ?? "all dates"} through ${activeEnd ?? "latest data"}.`,
    }] }).catch(() => { /* Context updates are optional on the host. */ });
  }

  const barRowHeight = 30;
  const labelWidth = 158;
  const chartAreaWidth = 260;
  const valueWidth = 86;
  const svgWidth = labelWidth + chartAreaWidth + valueWidth;
  const svgHeight = Math.max(40, chartItems.mapped.length * barRowHeight + 12);

  return (
    <div style={safeAreaStyle}>
      <section className="sr-shell" aria-label="Sales Summary Chart">
        <header className="sr-header">
          <div className="sr-title-group">
            <span className="sr-eyebrow">
              {data?.companyName ? `${data.companyName} · Analytics` : "Stockroom · Analytics"}
            </span>
            <h1 className="sr-title">Sales Summary ({activeGroupBy})</h1>
            <p className="sr-subtitle">
              {data
                ? data.summary
                : isStreamingInput
                  ? "Loading sales summary..."
                  : isCancelled
                    ? "Sales summary request was cancelled."
                    : "Waiting for sales summary..."}
            </p>
          </div>
          <div className="sr-toolbar">
            <div className="sr-pills" role="group" aria-label="Metric toggle">
              <button
                type="button"
                className="sr-pill"
                aria-pressed={metric === "revenue"}
                onClick={() => changeMetric("revenue")}
              >
                Revenue
              </button>
              <button
                type="button"
                className="sr-pill"
                aria-pressed={metric === "units"}
                onClick={() => changeMetric("units")}
              >
                Units
              </button>
            </div>
          </div>
        </header>

        {connectionError && (
          <div className="sr-banner sr-banner-error" role="alert">
            Widget connection error: {connectionError.message}
          </div>
        )}
        {(toolError || actionError) && (
          <div className="sr-banner sr-banner-error" role="alert">
            {actionError ?? toolError}
          </div>
        )}
        {noticeText && (
          <div className="sr-banner" role="status">
            {noticeText}
          </div>
        )}
        {isConnected && !supportsServerTools && (
          <div className="sr-banner">
            Interactive regrouping requires a host with serverTools support; Revenue/Units view switching remains active.
          </div>
        )}

        <div className="sr-toolbar">
          <div className="sr-pills" role="group" aria-label="Group sales by">
            {(["month", "product", "customer"] as const).map((group) => (
              <button
                key={group}
                type="button"
                className="sr-pill"
                disabled={!isConnected || !supportsServerTools || isLoadingTool}
                aria-pressed={activeGroupBy === group}
                onClick={() => void refreshSummary({ groupBy: group })}
              >
                By {group}
              </button>
            ))}
          </div>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px" }}>
            <input
              type="checkbox"
              checked={includeCancelled}
              disabled={!isConnected || !supportsServerTools || isLoadingTool}
              onChange={(e) => void refreshSummary({ includeCancelled: e.target.checked })}
            />
            Include cancelled
          </label>
        </div>

        {supportsServerTools && <WidgetForm label="Sales date filters" onSubmit={(event) => {
          event.preventDefault();
          void refreshSummary({ dates: { start: startDate, end: endDate } });
        }}>
          <div className="sr-toolbar">
            <label>Start <input type="date" className="sr-input" value={startDate} onChange={(event) => setStartDate(event.target.value)} /></label>
            <label>End <input type="date" className="sr-input" value={endDate} onChange={(event) => setEndDate(event.target.value)} /></label>
            <button className="sr-pill" type="submit" disabled={isLoadingTool || !isConnected}>Apply dates</button>
          </div>
        </WidgetForm>}
        {data && <KpiCards metrics={[
          { label: "Full period revenue", value: formatMoney(data.fullPeriodRevenue) },
          { label: "Full period units", value: data.fullPeriodUnitsSold.toLocaleString("en-US") },
          { label: "Groups shown", value: `${data.rowCount} / ${data.totalGroupCount}` },
        ]} />}

        {data && !data.seeded ? (
          <div className="sr-banner">
            No seeded sales data found for {data.companyName}. Seed your company workspace to view charts.
          </div>
        ) : chartItems.mapped.length === 0 ? (
          <div className="sr-banner">
            {data ? "No sales rows found for the selected filter." : "No summary data loaded yet."}
          </div>
        ) : (
          <>
            <div style={{ width: "100%", overflowX: "auto" }}>
              <svg
                viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                role="img"
                aria-label={`Sales chart grouped by ${activeGroupBy}`}
                style={{ width: "100%", minWidth: "460px", height: "auto", display: "block" }}
              >
                <title>Sales Summary grouped by {activeGroupBy}</title>
                <desc>
                  {data?.summary ?? `Sales breakdown by ${activeGroupBy}`}
                </desc>
                {chartItems.mapped.map((item, idx) => {
                  const val = Math.max(0, metric === "revenue" ? item.revenue : item.units);
                  const barW =
                    val === 0
                      ? 0
                      : Math.max(3, Math.round((val / chartItems.maxVal) * (chartAreaWidth - 12)));
                  const y = idx * barRowHeight + 6;
                  const valueLabel =
                    metric === "revenue" ? formatMoney(item.revenue) : `${item.units} u`;

                  return (
                    <g key={`${item.label}-${idx}`} transform={`translate(0, ${y})`}>
                      <title>
                        {item.label}: {formatMoney(item.revenue)}, {item.units} units, {item.orders} orders
                      </title>
                      <text
                        x={0}
                        y={16}
                        fill="var(--sr-ink)"
                        fontSize="11"
                        fontFamily="var(--sr-font)"
                      >
                        {truncateLabel(item.label)}
                      </text>
                      <rect
                        x={labelWidth}
                        y={4}
                        width={chartAreaWidth - 12}
                        height={18}
                        rx={4}
                        fill="var(--sr-bg-muted)"
                      />
                      <rect
                        x={labelWidth}
                        y={4}
                        width={barW}
                        height={18}
                        rx={4}
                        fill="var(--sr-accent)"
                      />
                      <text
                        x={svgWidth - 2}
                        y={16}
                        textAnchor="end"
                        fill="var(--sr-ink-muted)"
                        fontSize="11"
                        fontFamily="var(--sr-mono)"
                      >
                        {valueLabel}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>

            <div>
              <button
                type="button"
                className="sr-btn"
                aria-expanded={showTable}
                onClick={() => setShowTable((prev) => !prev)}
              >
                {showTable
                  ? `Hide breakdown table (${chartItems.mapped.length} rows)`
                  : `Show breakdown table (${chartItems.mapped.length} rows)`}
              </button>
            </div>

            {showTable && (
              <div className="sr-table-wrap">
                <table className="sr-table" aria-label="Sales breakdown table">
                  <thead>
                    <tr>
                      <th>{activeGroupBy}</th>
                      <th className="sr-num">Orders</th>
                      <th className="sr-num">Units</th>
                      <th className="sr-num">Revenue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {chartItems.mapped.map((item, idx) => (
                      <tr key={`${item.label}-${idx}`}>
                        <td>{item.label}</td>
                        <td className="sr-num">{item.orders}</td>
                        <td className="sr-num">{item.units}</td>
                        <td className="sr-num">{formatMoney(item.revenue)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        <footer className="sr-footer">
          <span>
            {includeCancelled ? "Including cancelled orders" : "Excluding cancelled orders"}
            {data?.truncated ? " · Top groups shown (truncated by limit)" : ""}
          </span>
          {isLoadingTool && <span>Updating chart...</span>}
        </footer>
      </section>
    </div>
  );
}
