import { useEffect, useMemo, useRef, useState } from "react";
import { isListOrdersPayload } from "../shared/payload";
import { SERVER_TOOL_TIMEOUT_MS, useMcpWidget } from "../shared/useMcpWidget";

type OrderStatus = "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";

interface OrderSummaryRow {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  lineCount: number;
  totalQuantity: number;
  orderTotal: number;
}

interface ListOrdersPayload {
  companyId: string;
  companyName: string;
  seeded: boolean;
  returned: number;
  hasMore: boolean;
  nextCursor?: string;
  orders: OrderSummaryRow[];
  summary: string;
}

interface ListOrdersArgs {
  startDate?: string;
  endDate?: string;
  customerId?: string;
  productId?: string;
  status?: OrderStatus;
  limit?: number;
  cursor?: string;
}

const STATUS_FILTERS: ReadonlyArray<"all" | OrderStatus> = [
  "all",
  "pending",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
];

function formatMoney(amount: number): string {
  return `$${amount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function OrdersTableApp() {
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
  } = useMcpWidget<ListOrdersPayload, ListOrdersArgs>(
    "StockroomOrdersTable",
    isListOrdersPayload
  );

  const [searchText, setSearchText] = useState("");
  const [localStatusFilter, setLocalStatusFilter] = useState<"all" | OrderStatus>("all");
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [onFirstPage, setOnFirstPage] = useState(true);
  const [isLoadingTool, setIsLoadingTool] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    setOnFirstPage(!toolArgs?.cursor);
  }, [toolArgs?.cursor]);

  const orders = data?.orders ?? [];
  const filteredOrders = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return orders.filter((row) => {
      if (localStatusFilter !== "all" && row.status !== localStatusFilter) {
        return false;
      }
      if (!q) return true;
      return (
        row.orderId.toLowerCase().includes(q) ||
        row.customerName.toLowerCase().includes(q) ||
        row.customerId.toLowerCase().includes(q) ||
        row.status.toLowerCase().includes(q)
      );
    });
  }, [orders, localStatusFilter, searchText]);

  const pageSubtotal = useMemo(
    () => filteredOrders.reduce((sum, row) => sum + row.orderTotal, 0),
    [filteredOrders]
  );

  function changeLocalStatus(status: "all" | OrderStatus) {
    setLocalStatusFilter(status);
    if (!app || !isConnected || !data) return;
    void app.updateModelContext({ content: [{
      type: "text",
      text: status === "all"
        ? "The orders widget removed its status filter on the loaded page. The original server-side query still applies."
        : `The orders widget now shows only ${status} rows on its loaded page. The original server-side query still applies.`,
    }] }).catch(() => { /* Context updates are optional on the host. */ });
  }

  async function callOrdersTool(nextArgs: ListOrdersArgs, targetFirstPage: boolean): Promise<void> {
    if (!app || !isConnected || !supportsServerTools) return;
    const reqId = ++requestSeqRef.current;
    setIsLoadingTool(true);
    setActionError(null);
    try {
      const result = await app.callServerTool(
        {
          name: "list_orders",
          arguments: nextArgs as Record<string, unknown>,
        },
        { timeout: SERVER_TOOL_TIMEOUT_MS }
      );
      if (reqId !== requestSeqRef.current) return;
      applyToolResult(result);
      if (!result.isError) {
        setOnFirstPage(targetFirstPage);
      }
    } catch (err) {
      if (reqId !== requestSeqRef.current) return;
      setActionError(err instanceof Error ? err.message : "Failed to refresh orders.");
    } finally {
      if (reqId === requestSeqRef.current) {
        setIsLoadingTool(false);
      }
    }
  }

  async function handleSelectOrder(order: OrderSummaryRow): Promise<void> {
    setSelectedOrderId(order.orderId);
    if (!app || !isConnected) return;
    try {
      await app.updateModelContext({
        content: [
          {
            type: "text",
            text: `Selected orderId=${order.orderId} (status=${order.status}, date=${order.orderDate}, customerId=${order.customerId}, total=${formatMoney(order.orderTotal)}).`,
          },
        ],
      });
    } catch {
      // Ignore context update failure on hosts that do not implement updateModelContext.
    }
  }

  async function handleAskAboutOrder(order: OrderSummaryRow): Promise<void> {
    if (!app || !isConnected) return;
    try {
      await app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: `Tell me more about order ${order.orderId} (${order.orderDate}, status: ${order.status}, total: ${formatMoney(order.orderTotal)}).`,
          },
        ],
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Unable to send chat message.");
    }
  }

  return (
    <div style={safeAreaStyle}>
      <section className="sr-shell" aria-label="Orders Table">
        <header className="sr-header">
          <div className="sr-title-group">
            <span className="sr-eyebrow">
              {data?.companyName ? `${data.companyName} · Orders` : "Stockroom · Orders"}
            </span>
            <h1 className="sr-title">Sales Orders</h1>
            <p className="sr-subtitle">
              {data
                ? data.summary
                : isStreamingInput
                  ? "Loading orders from server..."
                  : isCancelled
                    ? "Order lookup was cancelled."
                    : "Waiting for order results..."}
            </p>
          </div>
          <div className="sr-toolbar">
            {supportsServerTools && (
              <button
                type="button"
                className="sr-btn"
                disabled={!isConnected || isLoadingTool}
                onClick={() =>
                  void callOrdersTool({ ...(toolArgs ?? {}), cursor: undefined }, true)
                }
              >
                {isLoadingTool ? "Refreshing..." : "Refresh"}
              </button>
            )}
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
            Live refresh and pagination require a host with serverTools support; local page filtering remains active.
          </div>
        )}

        <div className="sr-toolbar">
          <input
            type="search"
            className="sr-input"
            aria-label="Filter loaded orders"
            placeholder="Filter by order ID or customer..."
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            style={{ flex: "1 1 180px" }}
          />
          <div className="sr-pills" role="group" aria-label="Status filter">
            {STATUS_FILTERS.map((status) => (
              <button
                key={status}
                type="button"
                className="sr-pill"
                aria-pressed={localStatusFilter === status}
                onClick={() => changeLocalStatus(status)}
              >
                {status}
              </button>
            ))}
          </div>
        </div>

        {data && !data.seeded ? (
          <div className="sr-banner">
            No seeded sales data found for {data.companyName}. Seed your company workspace to see orders.
          </div>
        ) : filteredOrders.length === 0 ? (
          <div className="sr-banner">
            {data ? "No orders match the current filter." : "No orders loaded yet."}
          </div>
        ) : (
          <div className="sr-table-wrap">
            <table className="sr-table" aria-label="Sales orders table">
              <thead>
                <tr>
                  <th>Order ID</th>
                  <th>Date</th>
                  <th>Customer</th>
                  <th>Status</th>
                  <th className="sr-num">Lines</th>
                  <th className="sr-num">Units</th>
                  <th className="sr-num">Total</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredOrders.map((order) => {
                  const isSelected = selectedOrderId === order.orderId;
                  return (
                    <tr
                      key={order.orderId}
                      className="sr-row-selectable"
                      tabIndex={0}
                      aria-selected={isSelected}
                      onClick={() => void handleSelectOrder(order)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void handleSelectOrder(order);
                        }
                      }}
                      style={{
                        cursor: "pointer",
                        background: isSelected ? "var(--sr-accent-bg)" : undefined,
                      }}
                    >
                      <td className="sr-mono">{order.orderId}</td>
                      <td>{order.orderDate}</td>
                      <td>{order.customerName}</td>
                      <td>
                        <span className={`sr-badge sr-badge-${order.status}`}>
                          {order.status}
                        </span>
                      </td>
                      <td className="sr-num">{order.lineCount}</td>
                      <td className="sr-num">{order.totalQuantity}</td>
                      <td className="sr-num">{formatMoney(order.orderTotal)}</td>
                      <td>
                        <button
                          type="button"
                          className="sr-btn"
                          disabled={!isConnected}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleAskAboutOrder(order);
                          }}
                        >
                          Ask
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <footer className="sr-footer">
          <span>
            Showing {filteredOrders.length} of {orders.length} loaded order(s) · Subtotal{" "}
            {formatMoney(pageSubtotal)}
          </span>
          <div className="sr-toolbar">
            {supportsServerTools && !onFirstPage && (
              <button
                type="button"
                className="sr-btn"
                disabled={!isConnected || isLoadingTool}
                onClick={() =>
                  void callOrdersTool(
                    {
                      ...(toolArgs ?? {}),
                      cursor: undefined,
                    },
                    true
                  )
                }
              >
                First Page
              </button>
            )}
            {supportsServerTools && data?.hasMore && data.nextCursor && (
              <button
                type="button"
                className="sr-btn sr-btn-primary"
                disabled={!isConnected || isLoadingTool}
                onClick={() =>
                  void callOrdersTool(
                    {
                      ...(toolArgs ?? {}),
                      cursor: data.nextCursor,
                    },
                    false
                  )
                }
              >
                {isLoadingTool ? "Loading..." : "Next Page"}
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  );
}
