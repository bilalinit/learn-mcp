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
    typeof raw.groupBy === "string" &&
    typeof raw.seeded === "boolean" &&
    typeof raw.fullPeriodRevenue === "number" &&
    typeof raw.fullPeriodUnitsSold === "number" &&
    Array.isArray(raw.rows) &&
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
