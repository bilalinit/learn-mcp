import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  extractToolResultData,
  isCreateOrderPayload,
  isOrderFormOptionsPayload,
} from "../shared/payload";
import { SERVER_TOOL_TIMEOUT_MS, useMcpWidget } from "../shared/useMcpWidget";
import { WidgetForm } from "../shared/DashboardParts";

type CreatableStatus = "pending" | "confirmed";

interface CustomerOption {
  customerId: string;
  name: string;
  city: string;
}

interface ProductOption {
  productId: string;
  sku: string;
  name: string;
  catalogPrice: number;
}

interface OrderFormOptionsPayload {
  companyId: string;
  companyName: string;
  seeded: boolean;
  defaultOrderDate: string;
  defaultStatus: CreatableStatus;
  preselectedCustomerId?: string;
  customers: CustomerOption[];
  products: ProductOption[];
  customersTruncated?: boolean;
  productsTruncated?: boolean;
  summary: string;
}

interface OrderFormArgs {
  customerId?: string;
  orderDate?: string;
  status?: CreatableStatus;
}

interface CreatedOrderItem {
  lineNumber: number;
  productId: string;
  sku: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

interface CreateOrderPayload {
  companyId: string;
  companyName: string;
  orderId: string;
  orderDate: string;
  status: CreatableStatus;
  customerId: string;
  customerName: string;
  lineCount: number;
  totalQuantity: number;
  orderTotal: number;
  items: CreatedOrderItem[];
  summary: string;
}

interface LineDraft {
  rowKey: number;
  productId: string;
  quantity: number;
}

function getLocalIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatMoney(amount: number): string {
  return `$${amount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function OrderFormApp() {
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
  } = useMcpWidget<OrderFormOptionsPayload, OrderFormArgs>(
    "StockroomOrderForm",
    isOrderFormOptionsPayload
  );

  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(() => getLocalIsoDate());
  const [status, setStatus] = useState<CreatableStatus>("pending");
  const [lines, setLines] = useState<LineDraft[]>([{ rowKey: 1, productId: "", quantity: 1 }]);
  const [nextRowKey, setNextRowKey] = useState(2);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [ambiguousSubmitError, setAmbiguousSubmitError] = useState<string | null>(null);
  const [createdOrder, setCreatedOrder] = useState<CreateOrderPayload | null>(null);

  useEffect(() => {
    if (!data) return;
    if (toolArgs?.orderDate) {
      setOrderDate(data.defaultOrderDate);
    } else {
      setOrderDate((prev) => prev || getLocalIsoDate());
    }
    setStatus(data.defaultStatus ?? "pending");
    setCustomerId((prev) => {
      if (prev && data.customers.some((c) => c.customerId === prev)) return prev;
      if (
        data.preselectedCustomerId &&
        data.customers.some((c) => c.customerId === data.preselectedCustomerId)
      ) {
        return data.preselectedCustomerId;
      }
      return data.customers[0]?.customerId ?? "";
    });
    setLines((prev) => {
      if (prev.length === 1 && !prev[0]?.productId && data.products[0]) {
        return [{ rowKey: prev[0].rowKey, productId: data.products[0].productId, quantity: 1 }];
      }
      return prev;
    });
  }, [data, toolArgs?.orderDate]);

  const productsById = useMemo(() => {
    const map = new Map<string, ProductOption>();
    for (const p of data?.products ?? []) {
      map.set(p.productId, p);
    }
    return map;
  }, [data?.products]);

  const estimatedTotal = useMemo(() => {
    return lines.reduce((sum, line) => {
      const product = productsById.get(line.productId);
      const qty = Number.isFinite(line.quantity) && line.quantity > 0 ? line.quantity : 0;
      return sum + (product ? product.catalogPrice * qty : 0);
    }, 0);
  }, [lines, productsById]);

  function handleAddLine(): void {
    const usedIds = new Set(lines.map((l) => l.productId));
    const available =
      data?.products.find((p) => !usedIds.has(p.productId))?.productId ??
      data?.products[0]?.productId ??
      "";
    setLines((prev) => [...prev, { rowKey: nextRowKey, productId: available, quantity: 1 }]);
    setNextRowKey((k) => k + 1);
  }

  function handleRemoveLine(rowKey: number): void {
    setLines((prev) => (prev.length <= 1 ? prev : prev.filter((l) => l.rowKey !== rowKey)));
  }

  function handleResetForNewOrder(): void {
    setCreatedOrder(null);
    setSubmitError(null);
    setAmbiguousSubmitError(null);
    setOrderDate(toolArgs?.orderDate ? data?.defaultOrderDate ?? getLocalIsoDate() : getLocalIsoDate());
    setStatus(data?.defaultStatus ?? "pending");
    if (data?.products[0]) {
      setLines([{ rowKey: nextRowKey, productId: data.products[0].productId, quantity: 1 }]);
      setNextRowKey((k) => k + 1);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!app || !isConnected || isSubmitting || ambiguousSubmitError !== null) return;

    if (!customerId.trim()) {
      setSubmitError("Select a customer before submitting.");
      return;
    }

    const seen = new Set<string>();
    const normalizedItems: Array<{ productId: string; quantity: number }> = [];
    for (const line of lines) {
      if (!line.productId) {
        setSubmitError("Select a product for every line item.");
        return;
      }
      if (seen.has(line.productId)) {
        setSubmitError("Each product can appear only once; combine quantities onto one line.");
        return;
      }
      if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 10_000) {
        setSubmitError("Quantity must be a whole number between 1 and 10,000.");
        return;
      }
      seen.add(line.productId);
      normalizedItems.push({ productId: line.productId, quantity: line.quantity });
    }

    setIsSubmitting(true);
    setSubmitError(null);

    if (!supportsServerTools) {
      try {
        const itemsJson = JSON.stringify(normalizedItems);
        await app.sendMessage({
          role: "user",
          content: [
            {
              type: "text",
              text: `Please call create_order with customerId="${customerId}", orderDate="${orderDate || getLocalIsoDate()}", status="${status}", items=${itemsJson}.`,
            },
          ],
        });
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : "Unable to send order request to chat.");
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    try {
      const result = await app.callServerTool(
        {
          name: "create_order",
          arguments: {
            customerId,
            orderDate: orderDate || undefined,
            status,
            items: normalizedItems,
          },
        },
        { timeout: SERVER_TOOL_TIMEOUT_MS }
      );
      const extracted = extractToolResultData<CreateOrderPayload>(result, isCreateOrderPayload);
      if (extracted.errorText !== null) {
        setSubmitError(extracted.errorText);
        return;
      }
      if (extracted.data) {
        setCreatedOrder(extracted.data);
        try {
          await app.updateModelContext({
            content: [
              {
                type: "text",
                text: `Created orderId=${extracted.data.orderId} (status=${extracted.data.status}, date=${extracted.data.orderDate}, customerId=${extracted.data.customerId}, total=${formatMoney(extracted.data.orderTotal)}).`,
              },
            ],
          });
        } catch {
          // Optional host capability.
        }
      }
    } catch {
      setAmbiguousSubmitError(
        "Order submission timed out or lost connection before confirmation — outcome unknown. Check list_orders before trying again so you do not create a duplicate order."
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleShareReceipt(): Promise<void> {
    if (!app || !isConnected || !createdOrder) return;
    try {
      await app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: `Order ${createdOrder.orderId} (${createdOrder.status}, ${createdOrder.orderDate}) has been created for customerId ${createdOrder.customerId}, totaling ${formatMoney(createdOrder.orderTotal)}.`,
          },
        ],
      });
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Unable to share order in chat.");
    }
  }

  return (
    <div style={safeAreaStyle}>
      <section className="sr-shell" aria-label="Order Entry Form">
        <header className="sr-header">
          <div className="sr-title-group">
            <span className="sr-eyebrow">
              {data?.companyName ? `${data.companyName} · New Order` : "Stockroom · New Order"}
            </span>
            <h1 className="sr-title">Create Sales Order</h1>
            <p className="sr-subtitle">
              {data
                ? data.summary
                : isStreamingInput
                  ? "Loading customers and active catalog..."
                  : isCancelled
                    ? "Order form request was cancelled."
                    : "Waiting for customer and product catalog..."}
            </p>
          </div>
        </header>

        {connectionError && (
          <div className="sr-banner sr-banner-error" role="alert">
            Widget connection error: {connectionError.message}
          </div>
        )}
        {(toolError || submitError) && (
          <div className="sr-banner sr-banner-error" role="alert">
            {submitError ?? toolError}
          </div>
        )}
        {ambiguousSubmitError && (
          <div className="sr-banner sr-banner-warn" role="alert" style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <span>{ambiguousSubmitError}</span>
            <div>
              <button
                type="button"
                className="sr-btn"
                onClick={handleResetForNewOrder}
              >
                Reset &amp; Start New Order
              </button>
            </div>
          </div>
        )}
        {noticeText && (
          <div className="sr-banner" role="status">
            {noticeText}
          </div>
        )}
        {isConnected && !supportsServerTools && (
          <div className="sr-banner">
            This host does not advertise serverTools; submitting sends a structured order request to chat so the assistant can call create_order.
          </div>
        )}
        {data && (data.customersTruncated || data.productsTruncated) && (
          <div className="sr-banner sr-banner-warn">
            Showing the first 100 {data.customersTruncated && data.productsTruncated
              ? "customers and active products"
              : data.customersTruncated
                ? "customers"
                : "active products"}
            . Pass a specific customerId to open_order_form if your customer is not listed.
          </div>
        )}

        {createdOrder ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            <div className="sr-banner sr-banner-success" role="status">
              {createdOrder.summary}
            </div>
            <div className="sr-table-wrap">
              <table className="sr-table" aria-label="Created order items">
                <thead>
                  <tr>
                    <th>SKU</th>
                    <th>Product</th>
                    <th className="sr-num">Qty</th>
                    <th className="sr-num">Unit Price</th>
                    <th className="sr-num">Line Total</th>
                  </tr>
                </thead>
                <tbody>
                  {createdOrder.items.map((item) => (
                    <tr key={item.lineNumber}>
                      <td className="sr-mono">{item.sku}</td>
                      <td>{item.name}</td>
                      <td className="sr-num">{item.quantity}</td>
                      <td className="sr-num">{formatMoney(item.unitPrice)}</td>
                      <td className="sr-num">{formatMoney(item.lineTotal)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="sr-footer">
              <span>
                Order <strong className="sr-mono">{createdOrder.orderId}</strong> · Total{" "}
                <strong>{formatMoney(createdOrder.orderTotal)}</strong>
              </span>
              <div className="sr-toolbar">
                <button
                  type="button"
                  className="sr-btn"
                  disabled={!isConnected}
                  onClick={() => void handleShareReceipt()}
                >
                  Share in Chat
                </button>
                <button
                  type="button"
                  className="sr-btn sr-btn-primary"
                  onClick={handleResetForNewOrder}
                >
                  Create Another Order
                </button>
              </div>
            </div>
          </div>
        ) : data && (!data.seeded || data.customers.length === 0 || data.products.length === 0) ? (
          <div className="sr-banner">
            No customers or active catalog products are available for {data.companyName}. Seed the company catalog before creating orders.
          </div>
        ) : data ? (
          <WidgetForm label="New sales order" onSubmit={(e) => void handleSubmit(e)}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "10px" }}>
              <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
                <span>Customer</span>
                <select
                  className="sr-select"
                  value={customerId}
                  onChange={(e) => setCustomerId(e.target.value)}
                  required
                >
                  {data.customers.map((customer) => (
                    <option key={customer.customerId} value={customer.customerId}>
                      {customer.name} ({customer.city})
                    </option>
                  ))}
                </select>
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
                <span>Order Date</span>
                <input
                  type="date"
                  className="sr-input"
                  value={orderDate}
                  onChange={(e) => setOrderDate(e.target.value)}
                  required
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
                <span>Status</span>
                <select
                  className="sr-select"
                  value={status}
                  onChange={(e) => setStatus(e.target.value as CreatableStatus)}
                >
                  <option value="pending">pending</option>
                  <option value="confirmed">confirmed</option>
                </select>
              </label>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <div className="sr-header" style={{ alignItems: "center" }}>
                <span style={{ fontSize: "12px", fontWeight: 600 }}>Line Items</span>
                <button
                  type="button"
                  className="sr-btn"
                  disabled={lines.length >= Math.min(25, data.products.length)}
                  onClick={handleAddLine}
                >
                  + Add Line
                </button>
              </div>

              {lines.map((line, index) => {
                const product = productsById.get(line.productId);
                const lineEstimate = product ? product.catalogPrice * line.quantity : 0;
                return (
                  <div key={line.rowKey} className="sr-line-row">
                    <select
                      className="sr-select"
                      aria-label={`Line ${index + 1} product`}
                      value={line.productId}
                      onChange={(e) =>
                        setLines((prev) =>
                          prev.map((item) =>
                            item.rowKey === line.rowKey
                              ? { ...item, productId: e.target.value }
                              : item
                          )
                        )
                      }
                    >
                      {data.products.map((prod) => (
                        <option key={prod.productId} value={prod.productId}>
                          {prod.sku} · {prod.name} ({formatMoney(prod.catalogPrice)})
                        </option>
                      ))}
                    </select>

                    <input
                      type="number"
                      className="sr-input sr-num"
                      aria-label={`Line ${index + 1} quantity`}
                      min={1}
                      max={10000}
                      value={line.quantity}
                      onChange={(e) => {
                        const nextQty = Number.parseInt(e.target.value, 10);
                        setLines((prev) =>
                          prev.map((item) =>
                            item.rowKey === line.rowKey
                              ? { ...item, quantity: Number.isNaN(nextQty) ? 1 : nextQty }
                              : item
                          )
                        );
                      }}
                    />

                    <span className="sr-num" style={{ fontSize: "12px" }}>
                      {formatMoney(lineEstimate)}
                    </span>

                    <button
                      type="button"
                      className="sr-btn"
                      aria-label={`Remove line ${index + 1}`}
                      disabled={lines.length <= 1}
                      onClick={() => handleRemoveLine(line.rowKey)}
                    >
                      Remove
                    </button>
                  </div>
                );
              })}
            </div>

            <footer className="sr-footer">
              <span aria-live="polite">
                Estimated total: <strong>{formatMoney(estimatedTotal)}</strong> (server confirms catalog prices)
              </span>
              <button
                type="submit"
                className="sr-btn sr-btn-primary"
                disabled={!isConnected || isSubmitting || ambiguousSubmitError !== null}
              >
                {isSubmitting
                  ? "Creating Order..."
                  : supportsServerTools
                    ? "Submit Order"
                    : "Request Order in Chat"}
              </button>
            </footer>
          </WidgetForm>
        ) : (
          <div className="sr-banner">Loading order form...</div>
        )}
      </section>
    </div>
  );
}
