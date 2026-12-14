import type { CallToolResult } from "@modelcontextprotocol/client";

export type PayloadValidator<TData> = (raw: unknown) => raw is TData;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isListOrdersPayload(raw: unknown): raw is {
  companyId: string;
  companyName: string;
  seeded: boolean;
  returned: number;
  hasMore: boolean;
  nextCursor?: string;
  orders: Array<{
    orderId: string;
    orderDate: string;
    status: "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";
    customerId: string;
    customerName: string;
    lineCount: number;
    totalQuantity: number;
    orderTotal: number;
  }>;
  summary: string;
} {
  return (
    isRecord(raw) &&
    typeof raw.companyId === "string" &&
    typeof raw.companyName === "string" &&
    typeof raw.seeded === "boolean" &&
    typeof raw.hasMore === "boolean" &&
    Array.isArray(raw.orders) &&
    typeof raw.summary === "string"
  );
}

export function isSalesSummaryPayload(raw: unknown): raw is {
  companyId: string;
  companyName: string;
  groupBy: "month" | "product" | "customer";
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
  rows: Array<{
    label: string;
    orderCount?: number;
    unitsSold?: number;
    revenue?: number;
    totalSpend?: number;
  }>;
  summary: string;
} {
  return (
    isRecord(raw) &&
    typeof raw.companyId === "string" &&
    typeof raw.companyName === "string" &&
    (raw.groupBy === "month" || raw.groupBy === "product" || raw.groupBy === "customer") &&
    (raw.currency === undefined || (typeof raw.currency === "string" && /^[A-Z]{3}$/.test(raw.currency))) &&
    typeof raw.includeCancelled === "boolean" &&
    typeof raw.limit === "number" && Number.isInteger(raw.limit) && raw.limit >= 1 && raw.limit <= 25 &&
    typeof raw.rowCount === "number" && typeof raw.totalGroupCount === "number" &&
    typeof raw.truncated === "boolean" &&
    typeof raw.seeded === "boolean" &&
    typeof raw.fullPeriodRevenue === "number" &&
    typeof raw.fullPeriodUnitsSold === "number" &&
    Array.isArray(raw.rows) &&
    raw.rows.length <= 25 &&
    raw.rows.every((row: unknown) => isRecord(row) && typeof row.label === "string" &&
      [row.revenue, row.totalSpend, row.unitsSold, row.orderCount].every(
        (value) => value === undefined || (typeof value === "number" && Number.isFinite(value)))) &&
    typeof raw.summary === "string"
  );
}

export function isOrderFormOptionsPayload(raw: unknown): raw is {
  companyId: string;
  companyName: string;
  seeded: boolean;
  defaultOrderDate: string;
  defaultStatus: "pending" | "confirmed";
  preselectedCustomerId?: string;
  customers: Array<{ customerId: string; name: string; city: string }>;
  products: Array<{ productId: string; sku: string; name: string; catalogPrice: number }>;
  customersTruncated?: boolean;
  productsTruncated?: boolean;
  summary: string;
} {
  return (
    isRecord(raw) &&
    typeof raw.companyId === "string" &&
    typeof raw.companyName === "string" &&
    typeof raw.seeded === "boolean" &&
    typeof raw.defaultOrderDate === "string" &&
    Array.isArray(raw.customers) &&
    Array.isArray(raw.products) &&
    typeof raw.summary === "string"
  );
}

export function isCreateOrderPayload(raw: unknown): raw is {
  companyId: string;
  companyName: string;
  orderId: string;
  orderDate: string;
  status: "pending" | "confirmed";
  customerId: string;
  customerName: string;
  lineCount: number;
  totalQuantity: number;
  orderTotal: number;
  items: Array<{
    lineNumber: number;
    productId: string;
    sku: string;
    name: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }>;
  summary: string;
} {
  return (
    isRecord(raw) &&
    typeof raw.orderId === "string" &&
    typeof raw.customerName === "string" &&
    typeof raw.orderTotal === "number" &&
    Array.isArray(raw.items) &&
    typeof raw.summary === "string"
  );
}

/** The task handle generate_sales_report returns to the TaskStatus widget. */
export interface TaskHandlePayload {
  taskId: string;
  status?: string;
  statusMessage?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  ttlMs?: number | null;
  pollIntervalMs?: number;
}

/** The fallback start payload generate_sales_report returns without Tasks support. */
export interface StartSalesReportResultPayload {
  companyId?: string;
  companyName?: string;
  runId: string;
  reportYear?: number;
  status?: string;
  currentStep?: string;
  summary?: string;
  nextAction?: string;
}

/** Any initial payload accepted by the TaskStatus widget (task handle or fallback). */
export type TaskStatusPayload =
  | (TaskHandlePayload & { runId?: string })
  | (StartSalesReportResultPayload & { taskId?: string })
  | (ReportStatusPayload & { taskId?: string });

export function isTaskStatusPayload(raw: unknown): raw is TaskStatusPayload {
  return (
    isRecord(raw) &&
    ((typeof raw.taskId === "string" && raw.taskId.length > 0) ||
      (typeof raw.runId === "string" && raw.runId.length > 0))
  );
}

/** The compact status view get_report_status returns while a task runs. */
export interface ReportStatusPayload {
  runId: string;
  currency?: string;
  status: string;
  currentStep: string;
  progress: number;
  windowStart: string;
  windowEnd: string;
  reportYear: number;
  nextAction?: string;
  errorMessage?: string;
  refusalReason?: string;
  cancelReason?: string;
  inputRequestKey?: string;
  summary?: {
    reportYear: number;
    totals: {
      orders: number;
      lineItems: number;
      revenue: number;
      customers: number;
      products: number;
    };
    byMonth: Array<{ month: string; orders: number; revenue: number }>;
    topProducts: Array<{
      sku: string;
      name: string;
      quantity: number;
      revenue: number;
    }>;
    topCustomers: Array<{
      customerId: string;
      name: string;
      orders: number;
      revenue: number;
    }>;
  };
}

export function isReportStatusPayload(
  raw: unknown
): raw is ReportStatusPayload {
  return (
    isRecord(raw) &&
    typeof raw.runId === "string" &&
    typeof raw.status === "string" &&
    typeof raw.currentStep === "string" &&
    typeof raw.progress === "number" &&
    typeof raw.windowStart === "string" &&
    typeof raw.windowEnd === "string" &&
    (raw.currency === undefined || (typeof raw.currency === "string" && /^[A-Z]{3}$/.test(raw.currency))) &&
    (raw.summary === undefined || isReportSummary(raw.summary))
  );
}

function isReportSummary(value: unknown): boolean {
  const finite = (amount: unknown) => typeof amount === "number" && Number.isFinite(amount);
  return isRecord(value) && finite(value.reportYear) && isRecord(value.totals) &&
    [value.totals.orders, value.totals.revenue, value.totals.lineItems, value.totals.customers, value.totals.products].every(finite) &&
    Array.isArray(value.byMonth) && value.byMonth.length <= 121 &&
    value.byMonth.every((row: unknown) => isRecord(row) && typeof row.month === "string" && finite(row.orders) && finite(row.revenue)) &&
    Array.isArray(value.topProducts) && value.topProducts.length <= 5 &&
    value.topProducts.every((row: unknown) => isRecord(row) && typeof row.sku === "string" && typeof row.name === "string" && finite(row.quantity) && finite(row.revenue)) &&
    Array.isArray(value.topCustomers) && value.topCustomers.length <= 5 &&
    value.topCustomers.every((row: unknown) => isRecord(row) && typeof row.customerId === "string" && typeof row.name === "string" && finite(row.orders) && finite(row.revenue));
}

/**
 * Extract typed structured payload from an MCP CallToolResult (`structuredContent`
 * first, falling back to JSON in `content[0].text` or neutral `noticeText` for plain text).
 */
export function extractToolResultData<TData>(
  result: CallToolResult,
  validate?: PayloadValidator<TData>
): {
  data: TData | null;
  errorText: string | null;
  noticeText: string | null;
} {
  const textParts = (result.content ?? [])
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text);
  const combinedText = textParts.join("\n").trim();

  if (result.isError) {
    return {
      data: null,
      errorText: combinedText || "The server reported an error for this request.",
      noticeText: null,
    };
  }

  if (result.structuredContent !== undefined) {
    if (isRecord(result.structuredContent) && (!validate || validate(result.structuredContent))) {
      return {
        data: result.structuredContent as TData,
        errorText: null,
        noticeText: null,
      };
    }
    return {
      data: null,
      errorText: "Received an unexpected structured payload from the server.",
      noticeText: null,
    };
  }

  if (combinedText.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(combinedText);
      if (!validate || validate(parsed)) {
        return {
          data: parsed as TData,
          errorText: null,
          noticeText: null,
        };
      }
      return {
        data: null,
        errorText: "Received an unexpected JSON payload shape from the server.",
        noticeText: null,
      };
    } catch {
      return {
        data: null,
        errorText: null,
        noticeText: combinedText,
      };
    }
  }

  if (combinedText.length > 0) {
    return {
      data: null,
      errorText: null,
      noticeText: combinedText,
    };
  }

  return { data: null, errorText: null, noticeText: null };
}
