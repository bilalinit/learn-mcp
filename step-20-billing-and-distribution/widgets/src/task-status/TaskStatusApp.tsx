import { useEffect, useRef, useState } from "react";
import {
  isReportStatusPayload,
  isTaskStatusPayload,
  type ReportStatusPayload,
  type TaskStatusPayload,
} from "../shared/payload";
import { useMcpWidget } from "../shared/useMcpWidget";
import { DataTable, KpiCards, moneyLabel, ReportSection, RevenueBars } from "../shared/DashboardParts";

const TERMINAL_REPORT_STATUSES = new Set(["published", "refused", "failed", "timed_out", "cancelled"]);

function statusTone(status: string): string {
  if (status === "published") return "sr-badge sr-badge-delivered";
  if (status === "cancelled" || status === "failed" || status === "refused") {
    return "sr-badge sr-badge-cancelled";
  }
  if (status === "timed_out" || status === "waiting_for_approval") {
    return "sr-badge sr-badge-pending";
  }
  return "sr-badge sr-badge-confirmed";
}

export function TaskStatusApp() {
  const {
    app,
    isConnected,
    connectionError,
    supportsServerTools,
    safeAreaStyle,
    data,
    isCancelled,
    toolError,
    noticeText,
  } = useMcpWidget<TaskStatusPayload>("StockroomTaskStatus", isTaskStatusPayload);

  const pollingId = data?.taskId ?? data?.runId;
  const initialReport = isReportStatusPayload(data) ? data : null;

  const [report, setReport] = useState<ReportStatusPayload | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  useEffect(() => {
    setReport(null);
    setPollError(null);
    setLoading(false);
    return () => {
      request.current++;
    };
  }, [pollingId]);

  async function refresh() {
    if (!app || !isConnected || !supportsServerTools || !pollingId || loading) return;
    const id = ++request.current;
    setLoading(true);
    try {
      const result = await app.callServerTool({
        name: "get_report_status",
        arguments: { runId: pollingId },
      });
      if (request.current !== id) return;
      const text = (result.content ?? [])
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      if (result.isError) {
        setPollError(text || "Could not read the report status.");
        return;
      }
      if (result.structuredContent !== undefined && isReportStatusPayload(result.structuredContent)) {
        setReport(result.structuredContent);
        setPollError(null);
      }
    } catch {
      if (request.current === id) setPollError("Could not refresh the report status.");
    } finally {
      if (request.current === id) setLoading(false);
    }
  }

  const activeReport = report ?? initialReport;
  const initialStatus = data && typeof data.status === "string" ? data.status : undefined;
  const initialStatusMessage =
    data && "statusMessage" in data && typeof data.statusMessage === "string"
      ? data.statusMessage
      : undefined;
  const initialCurrentStep =
    data && "currentStep" in data && typeof data.currentStep === "string" ? data.currentStep : undefined;
  const initialSummaryText =
    data && "summary" in data && typeof data.summary === "string" ? data.summary : undefined;

  const status = activeReport?.status ?? initialStatus ?? "working";
  const progress = typeof activeReport?.progress === "number" ? activeReport.progress : null;
  const currentStep = activeReport?.currentStep ?? initialCurrentStep;
  const summary = activeReport?.status === "published" ? activeReport.summary : undefined;

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <header className="sr-header">
        <div className="sr-title-group">
          <span className="sr-eyebrow">Stockroom · sales report task</span>
          <h2 className="sr-title">
            {activeReport
              ? `Report ${activeReport.runId}`
              : data?.runId
                ? `Report ${data.runId}`
                : `Task ${data?.taskId ?? ""}`}
          </h2>
          <p className="sr-subtitle">
            {activeReport
              ? `${activeReport.windowStart} to ${activeReport.windowEnd} (end exclusive)`
              : (initialStatusMessage ?? initialSummaryText ?? "Starting the durable report…")}
          </p>
        </div>
        <span className={statusTone(status)}>{status.replace(/_/g, " ")}</span>
      </header>

      {progress !== null ? (
        <div>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
            aria-label="Report progress"
            style={{
              height: 8,
              borderRadius: 999,
              background: "var(--sr-bg-subtle)",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                width: `${progress}%`,
                height: "100%",
                background: "var(--sr-primary-bg)",
                transition: "width 300ms ease",
              }}
            />
          </div>
          <p className="sr-subtitle" style={{ marginTop: 6 }}>
            {progress}% · {currentStep?.replace(/_/g, " ") ?? "queued"}
          </p>
        </div>
      ) : (
        <p className="sr-subtitle">
          {currentStep
            ? `Step: ${currentStep.replace(/_/g, " ")} · Waiting for the first progress update…`
            : "Waiting for the first status update…"}
        </p>
      )}

      {summary && (
        <ReportSection title="Published sales report">
          <KpiCards
            metrics={[
              { label: "Revenue", value: moneyLabel(summary.totals.revenue, activeReport?.currency) },
              { label: "Orders", value: summary.totals.orders },
              { label: "Customers", value: summary.totals.customers },
              { label: "Products", value: summary.totals.products },
            ]}
          />
          {summary.byMonth.length > 0 && (
            <RevenueBars
              label="Revenue by month"
              currency={activeReport?.currency}
              values={summary.byMonth.map((month) => ({ label: month.month, value: month.revenue }))}
            />
          )}
          {summary.topProducts.length > 0 && (
            <DataTable
              label="Top products"
              rows={summary.topProducts}
              rowKey={(row) => row.sku}
              columns={[
                { label: "Product", cell: (row) => row.name },
                { label: "Units", cell: (row) => row.quantity },
                { label: "Revenue", cell: (row) => moneyLabel(row.revenue, activeReport?.currency) },
              ]}
            />
          )}
          {summary.topCustomers.length > 0 && (
            <DataTable
              label="Top customers"
              rows={summary.topCustomers}
              rowKey={(row) => row.customerId}
              columns={[
                { label: "Customer", cell: (row) => row.name },
                { label: "Orders", cell: (row) => row.orders },
                { label: "Revenue", cell: (row) => moneyLabel(row.revenue, activeReport?.currency) },
              ]}
            />
          )}
        </ReportSection>
      )}

      {activeReport?.cancelReason ? (
        <div className="sr-banner sr-banner-warn">{activeReport.cancelReason}</div>
      ) : null}
      {activeReport?.refusalReason ? (
        <div className="sr-banner sr-banner-warn">{activeReport.refusalReason}</div>
      ) : null}
      {activeReport?.errorMessage ? (
        <div className="sr-banner sr-banner-error">{activeReport.errorMessage}</div>
      ) : null}
      {toolError ? <div className="sr-banner sr-banner-error">{toolError}</div> : null}
      {noticeText ? <div className="sr-banner">{noticeText}</div> : null}
      {pollError ? <div className="sr-banner sr-banner-error">{pollError}</div> : null}
      {connectionError ? (
        <div className="sr-banner sr-banner-error">
          Could not connect to the host: {connectionError.message}
        </div>
      ) : null}
      {isCancelled ? <div className="sr-banner sr-banner-warn">The request was cancelled.</div> : null}

      <footer className="sr-footer">
        {!TERMINAL_REPORT_STATUSES.has(status) &&
          (supportsServerTools ? (
            <button type="button" disabled={loading || !pollingId || !isConnected} onClick={refresh}>
              {loading ? "Refreshing…" : "Refresh status (1 tool call)"}
            </button>
          ) : (
            "Ask for the report status in chat."
          ))}
      </footer>
    </div>
  );
}
