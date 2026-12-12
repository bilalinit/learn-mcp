import { z } from "zod";
import { traceOriginSchema } from "../observability/trace";
import {
  COMPANY_ROLES,
  HYPERDRIVE_BINDING_NAMES,
  TENANT_TIERS,
  validateTenantSegment,
} from "../auth/tenant";

/** Every status a sales report run may hold in Neon. */
export const SALES_REPORT_STATUSES = [
  "queued",
  "running",
  "waiting_for_approval",
  "published",
  "refused",
  "failed",
  "timed_out",
  "cancelled",
] as const;
export type SalesReportStatus = (typeof SALES_REPORT_STATUSES)[number];

export const TERMINAL_SALES_REPORT_STATUSES = new Set<SalesReportStatus>([
  "published",
  "refused",
  "failed",
  "timed_out",
  "cancelled",
]);

/** Event type the approve_report tool sends to the waiting Workflow instance. */
export const SALES_REPORT_APPROVAL_EVENT = "sales-report-approval";
/** How long a report waits for a manager before it is marked timed_out. */
export const SALES_REPORT_APPROVAL_TIMEOUT = "2 days";

/** Event type a tasks/update answer sends to a Workflow waiting for confirmation. */
export const SALES_REPORT_CONFIRMATION_EVENT = "sales-report-confirmation";
/** How long a large report waits for the user's confirmation before it is marked timed_out. */
export const SALES_REPORT_CONFIRMATION_TIMEOUT = "30 minutes";
/** Key of the one elicitation a large report asks for. */
export const SALES_REPORT_CONFIRMATION_KEY = "confirm_large_report";
/** A calendar year is at most 366 days; anything longer needs confirmation. */
export const SALES_REPORT_LONG_WINDOW_DAYS = 366;

/** Durable `current_step` values shared by the Workflow, tools and task mapping. */
export const SALES_REPORT_STEPS = {
  queued: "queued",
  computeSummary: "compute_summary",
  awaitingConfirmation: "awaiting_confirmation",
  waitingForApproval: "waiting_for_approval",
  publishing: "publishing",
  published: "published",
  cancelled: "cancelled",
} as const;

export function salesReportPageStep(page: number): string {
  return `read_sales_page_${page}`;
}

const SALES_REPORT_PAGE_STEP_RE = /^read_sales_page_(\d+)$/;

/** Page number encoded in a `read_sales_page_N` step, or null. */
export function parseSalesReportPageStep(currentStep: string): number | null {
  const match = SALES_REPORT_PAGE_STEP_RE.exec(currentStep);
  if (!match) {
    return null;
  }
  const page = Number(match[1]);
  return Number.isInteger(page) && page > 0 ? page : null;
}

/** Real progress from the saved current step, never a timer. */
export function salesReportProgressPercent(currentStep: string): number {
  if (currentStep === SALES_REPORT_STEPS.queued) {
    return 0;
  }
  const page = parseSalesReportPageStep(currentStep);
  if (page !== null) {
    return Math.min(60, 10 + page * 5);
  }
  switch (currentStep) {
    case SALES_REPORT_STEPS.computeSummary:
      return 65;
    case SALES_REPORT_STEPS.awaitingConfirmation:
      return 10;
    case SALES_REPORT_STEPS.waitingForApproval:
      return 75;
    case "approval_received":
      return 80;
    case SALES_REPORT_STEPS.publishing:
      return 90;
    case SALES_REPORT_STEPS.published:
    case SALES_REPORT_STEPS.cancelled:
      return 100;
    default:
      return 5;
  }
}
/** Orders read per deterministic page while building the report. */
export const SALES_REPORT_PAGE_SIZE = 100;
/** Hard cap on pages, so one run can never read unbounded data. */
export const SALES_REPORT_MAX_PAGES = 50;
/** Workflow instance IDs double as run IDs and must stay URL/ID safe. */
export const SALES_REPORT_RUN_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const tenantSegmentSchema = (label: string) =>
  z
    .string()
    .min(1)
    .max(128)
    .refine(
      (value) => {
        try {
          validateTenantSegment(label, value);
          return true;
        } catch {
          return false;
        }
      },
      { message: `${label} contains disallowed delimiter or control characters.` }
    );

/**
 * Tenant envelope carried inside Workflow params. It is copied from the
 * verified Step 7 tenant context, never from tool input.
 */
export const salesReportTenantSchema = z.strictObject({
  orgId: tenantSegmentSchema("orgId"),
  userId: tenantSegmentSchema("userId"),
  requestId: tenantSegmentSchema("requestId"),
  traceOrigin: traceOriginSchema.optional(),
  role: z.enum(COMPANY_ROLES),
  tier: z.enum(TENANT_TIERS),
  dbBindingName: z.enum(HYPERDRIVE_BINDING_NAMES),
});
export type SalesReportTenant = z.infer<typeof salesReportTenantSchema>;

export const REPORT_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const salesReportParamsSchema = z.strictObject({
  tenant: salesReportTenantSchema,
  runId: z.string().regex(SALES_REPORT_RUN_ID_REGEX),
  reportYear: z.number().int().min(2000).max(2100),
  // Optional custom window [windowStart, windowEnd). Omitted for a plain year.
  windowStart: z.string().regex(REPORT_DATE_REGEX).optional(),
  windowEnd: z.string().regex(REPORT_DATE_REGEX).optional(),
});
export type SalesReportParams = z.infer<typeof salesReportParamsSchema>;

/** Validate Workflow params once at the top of run(); a bad payload fails fast. */
export function parseSalesReportParams(payload: unknown): SalesReportParams {
  const parsed = salesReportParamsSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      "Invalid sales report Workflow params: expected a verified tenant envelope, a runId, a reportYear between 2000 and 2100, and an optional start/end window."
    );
  }
  return parsed.data;
}

export const approvalEventPayloadSchema = z.strictObject({
  approverUserId: tenantSegmentSchema("approverUserId"),
  approvedAt: z.string().min(1).max(64),
  tenantEnvelope: z.strictObject({
    orgId: tenantSegmentSchema("orgId"),
    userId: tenantSegmentSchema("userId"),
    requestId: tenantSegmentSchema("requestId"),
    traceOrigin: traceOriginSchema.optional(),
  }),
});
export type ApprovalEventPayload = z.infer<typeof approvalEventPayloadSchema>;

export function parseApprovalEventPayload(payload: unknown): ApprovalEventPayload {
  const parsed = approvalEventPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      "Invalid approval event payload: expected the approving user id and approval time."
    );
  }
  return parsed.data;
}

export const CONFIRMATION_DECISIONS = ["confirm", "decline", "cancel"] as const;
export type ConfirmationDecision = (typeof CONFIRMATION_DECISIONS)[number];

/**
 * Payload a tasks/update answer sends to a Workflow waiting for confirmation.
 * The tenant envelope is minted from the verified caller, never from tool input.
 */
export const confirmationEventPayloadSchema = z.strictObject({
  decision: z.enum(CONFIRMATION_DECISIONS),
  userId: tenantSegmentSchema("userId"),
  respondedAt: z.string().min(1).max(64),
  tenantEnvelope: z.strictObject({
    orgId: tenantSegmentSchema("orgId"),
    userId: tenantSegmentSchema("userId"),
    requestId: tenantSegmentSchema("requestId"),
    traceOrigin: traceOriginSchema.optional(),
  }),
});
export type ConfirmationEventPayload = z.infer<
  typeof confirmationEventPayloadSchema
>;

export function parseConfirmationEventPayload(
  payload: unknown
): ConfirmationEventPayload {
  const parsed = confirmationEventPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      "Invalid confirmation event payload: expected a decision, the responding user and the tenant envelope."
    );
  }
  return parsed.data;
}

/**
 * A confirmation is honored only when it came from the company and the exact
 * user who started the report, in both the payload and its tenant envelope.
 */
export function confirmationMatchesRun(
  confirmation: ConfirmationEventPayload,
  tenant: { orgId: string; userId: string }
): boolean {
  return (
    confirmation.tenantEnvelope.orgId === tenant.orgId &&
    confirmation.tenantEnvelope.userId === tenant.userId &&
    confirmation.userId === tenant.userId
  );
}

/** First and last day of the report year, as an inclusive/exclusive date window. */
export function salesReportWindow(reportYear: number): {
  startDate: string;
  endDate: string;
} {
  if (!Number.isInteger(reportYear) || reportYear < 2000 || reportYear > 2100) {
    throw new RangeError("reportYear must be an integer between 2000 and 2100.");
  }
  return {
    startDate: `${reportYear}-01-01`,
    endDate: `${reportYear + 1}-01-01`,
  };
}

const MS_PER_DAY = 86_400_000;

/** Parse a YYYY-MM-DD date as UTC midnight, or null when it is not a real date. */
export function parseReportDate(value: string): Date | null {
  if (!REPORT_DATE_REGEX.test(value)) {
    return null;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  if (parsed.toISOString().slice(0, 10) !== value) {
    return null;
  }
  return parsed;
}

/** Add whole days to a YYYY-MM-DD date (UTC). */
export function addReportDays(value: string, days: number): string {
  const parsed = parseReportDate(value);
  if (!parsed) {
    throw new RangeError(`Invalid report date "${value}".`);
  }
  return new Date(parsed.getTime() + days * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
}

/**
 * Resolve the inclusive/exclusive window a run reads. A plain year uses
 * salesReportWindow(); a custom range must be valid and non-empty.
 */
export function resolveSalesReportWindow(input: {
  reportYear: number;
  windowStart?: string;
  windowEnd?: string;
}): { startDate: string; endDate: string } {
  const hasStart = input.windowStart !== undefined;
  const hasEnd = input.windowEnd !== undefined;
  if (hasStart !== hasEnd) {
    throw new RangeError("windowStart and windowEnd must be provided together.");
  }
  if (!hasStart || !hasEnd) {
    return salesReportWindow(input.reportYear);
  }
  const start = parseReportDate(input.windowStart as string);
  const end = parseReportDate(input.windowEnd as string);
  if (!start || !end) {
    throw new RangeError("windowStart and windowEnd must be real YYYY-MM-DD dates.");
  }
  if (end.getTime() <= start.getTime()) {
    throw new RangeError("windowEnd must be after windowStart.");
  }
  return {
    startDate: input.windowStart as string,
    endDate: input.windowEnd as string,
  };
}

/** Whole days covered by an inclusive/exclusive window. */
export function windowSpanDays(startDate: string, endDate: string): number {
  const start = parseReportDate(startDate);
  const end = parseReportDate(endDate);
  if (!start || !end || end.getTime() <= start.getTime()) {
    throw new RangeError("A report window needs a valid start before its end.");
  }
  return Math.round((end.getTime() - start.getTime()) / MS_PER_DAY);
}

/**
 * True when a report covers more than a year, so the task asks the user to
 * confirm before reading the orders. A calendar year (365 or 366 days) is not
 * long; an 18-month window is.
 */
export function isLongReportWindow(startDate: string, endDate: string): boolean {
  return windowSpanDays(startDate, endDate) > SALES_REPORT_LONG_WINDOW_DAYS;
}

export interface LargeReportInputRequest {
  key: string;
  request: {
    method: "elicitation/create";
    params: {
      message: string;
      requestedSchema: {
        type: "object";
        properties: Record<string, unknown>;
        required?: string[];
      };
    };
  };
}

/**
 * The one elicitation a long report surfaces through `input_required`: it
 * states the window and its size and asks the user to confirm before reading.
 */
export function buildLargeReportInputRequest(input: {
  windowStart: string;
  windowEnd: string;
}): LargeReportInputRequest {
  const days = windowSpanDays(input.windowStart, input.windowEnd);
  return {
    key: SALES_REPORT_CONFIRMATION_KEY,
    request: {
      method: "elicitation/create",
      params: {
        message:
          `This sales report covers ${days} days of orders (${input.windowStart} to ${input.windowEnd}, exclusive). ` +
          "It may take a while to read everything. Do you want to run it?",
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "boolean",
              title: "Run this large report",
              description:
                "Confirm to read the orders, or decline to cancel this report.",
              default: false,
            },
          },
          required: ["confirm"],
        },
      },
    },
  };
}

export interface SalesPageCursor {
  orderDate: string;
  orderId: string;
}

/** A report failure whose message is already safe to show to the user. */
export class SalesReportFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SalesReportFailure";
  }
}

const TIMEOUT_ERROR_RE = /timeout|timed out/i;
const CONFIG_ERROR_RE = /configur|not configured|binding|missing/i;

/** True for the Workflow engine's timeout error (name first, message as fallback). */
export function isWorkflowTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "WorkflowTimeoutError" || TIMEOUT_ERROR_RE.test(error.message))
  );
}

/**
 * Map any thrown error to a plain, safe reason before storing it in Neon or
 * returning it through a tool. Raw SQL, table, constraint and internal constant
 * details stay in the server log (redacted), never in the report row.
 */
export function toSafeReportFailure(error: unknown): string {
  if (error instanceof SalesReportFailure) {
    return error.message;
  }
  if (isWorkflowTimeoutError(error)) {
    return "The report stopped because a database or Workflow operation timed out.";
  }
  if (error instanceof Error && CONFIG_ERROR_RE.test(error.message)) {
    return "The report stopped because the server is missing a required database or Workflow configuration.";
  }
  return "The report stopped because of an internal error.";
}

/** Keep only the top movers before persisting the summary (well under 1 MiB). */
export const SALES_REPORT_STORED_TOP_LISTS = 5;

export function trimSummaryForStorage(
  summary: SalesReportSummary
): SalesReportSummary {
  return {
    ...summary,
    byProduct: summary.byProduct.slice(0, SALES_REPORT_STORED_TOP_LISTS),
    byCustomer: summary.byCustomer.slice(0, SALES_REPORT_STORED_TOP_LISTS),
  };
}

export interface SalesPageOrderRow {
  order_id: string;
  order_date: string;
  customer_id: string;
}

export interface SalesPageItemRow {
  order_id: string;
  product_id: string;
  sku: string;
  product_name: string;
  quantity: number;
  unit_price: string;
}

export interface SalesPageCustomerRow {
  customer_id: string;
  name: string;
}

export interface SalesMonthTotal {
  orders: number;
  revenueCents: number;
}

export interface SalesProductTotal {
  sku: string;
  name: string;
  quantity: number;
  revenueCents: number;
}

export interface SalesCustomerTotal {
  customerId: string;
  name: string;
  orders: number;
  revenueCents: number;
}

/** Aggregated result of one deterministic page of orders. */
export interface SalesPagePartial {
  orderCount: number;
  lineItemCount: number;
  months: Record<string, SalesMonthTotal>;
  products: Record<string, SalesProductTotal>;
  customers: Record<string, SalesCustomerTotal>;
  lastOrderDate: string | null;
  lastOrderId: string | null;
}

export function emptySalesPagePartial(): SalesPagePartial {
  return {
    orderCount: 0,
    lineItemCount: 0,
    months: {},
    products: {},
    customers: {},
    lastOrderDate: null,
    lastOrderId: null,
  };
}

/**
 * Fold one page of orders, their line items and customers into the running
 * totals. Money is kept in integer cents so page order never changes the sum.
 */
export function buildSalesPagePartial(input: {
  orders: readonly SalesPageOrderRow[];
  items: readonly SalesPageItemRow[];
  customers: readonly SalesPageCustomerRow[];
}): SalesPagePartial {
  const partial = emptySalesPagePartial();
  const customerNames = new Map(
    input.customers.map((customer) => [customer.customer_id, customer.name])
  );
  const revenueByOrder = new Map<string, number>();

  for (const item of input.items) {
    const quantity = Number(item.quantity);
    const unitPrice = Number(item.unit_price);
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(unitPrice)) {
      throw new TypeError("Invalid order item while building the sales report.");
    }
    const lineCents = Math.round(quantity * unitPrice * 100);
    revenueByOrder.set(
      item.order_id,
      (revenueByOrder.get(item.order_id) ?? 0) + lineCents
    );
    const product = partial.products[item.product_id];
    if (product) {
      product.quantity += quantity;
      product.revenueCents += lineCents;
    } else {
      partial.products[item.product_id] = {
        sku: item.sku,
        name: item.product_name,
        quantity,
        revenueCents: lineCents,
      };
    }
  }
  partial.lineItemCount = input.items.length;

  for (const order of input.orders) {
    const revenueCents = revenueByOrder.get(order.order_id) ?? 0;
    const month = order.order_date.slice(0, 7);
    const monthTotal = partial.months[month];
    if (monthTotal) {
      monthTotal.orders += 1;
      monthTotal.revenueCents += revenueCents;
    } else {
      partial.months[month] = { orders: 1, revenueCents };
    }

    const customer = partial.customers[order.customer_id];
    if (customer) {
      customer.orders += 1;
      customer.revenueCents += revenueCents;
    } else {
      partial.customers[order.customer_id] = {
        customerId: order.customer_id,
        name: customerNames.get(order.customer_id) ?? order.customer_id,
        orders: 1,
        revenueCents,
      };
    }

    partial.orderCount += 1;
    partial.lastOrderDate = order.order_date;
    partial.lastOrderId = order.order_id;
  }

  return partial;
}

export interface SalesReportSummary {
  reportYear: number;
  totals: {
    orders: number;
    lineItems: number;
    revenue: number;
    customers: number;
    products: number;
  };
  byMonth: Array<{ month: string; orders: number; revenue: number }>;
  byProduct: Array<{ sku: string; name: string; quantity: number; revenue: number }>;
  byCustomer: Array<{
    customerId: string;
    name: string;
    orders: number;
    revenue: number;
  }>;
}

const centsToUsd = (cents: number): number => Math.round(cents) / 100;

/**
 * Merge every page into the final summary. Merging is associative, so a replay
 * that reuses saved page results produces exactly the same totals.
 */
export function mergeSalesPageSummaries(
  pages: readonly SalesPagePartial[],
  reportYear: number
): SalesReportSummary {
  const months: Record<string, SalesMonthTotal> = {};
  const products: Record<string, SalesProductTotal> = {};
  const customers: Record<string, SalesCustomerTotal> = {};
  let orders = 0;
  let lineItems = 0;

  for (const page of pages) {
    orders += page.orderCount;
    lineItems += page.lineItemCount;
    for (const [month, total] of Object.entries(page.months)) {
      const existing = months[month];
      if (existing) {
        existing.orders += total.orders;
        existing.revenueCents += total.revenueCents;
      } else {
        months[month] = { ...total };
      }
    }
    for (const [productId, total] of Object.entries(page.products)) {
      const existing = products[productId];
      if (existing) {
        existing.quantity += total.quantity;
        existing.revenueCents += total.revenueCents;
      } else {
        products[productId] = { ...total };
      }
    }
    for (const [customerId, total] of Object.entries(page.customers)) {
      const existing = customers[customerId];
      if (existing) {
        existing.orders += total.orders;
        existing.revenueCents += total.revenueCents;
      } else {
        customers[customerId] = { ...total };
      }
    }
  }

  const byMonth = Object.entries(months)
    .map(([month, total]) => ({
      month,
      orders: total.orders,
      revenue: centsToUsd(total.revenueCents),
    }))
    .sort((a, b) => a.month.localeCompare(b.month));

  const byProduct = Object.values(products)
    .map((total) => ({
      sku: total.sku,
      name: total.name,
      quantity: total.quantity,
      revenue: centsToUsd(total.revenueCents),
    }))
    .sort((a, b) => b.revenue - a.revenue || a.sku.localeCompare(b.sku));

  const byCustomer = Object.values(customers)
    .map((total) => ({
      customerId: total.customerId,
      name: total.name,
      orders: total.orders,
      revenue: centsToUsd(total.revenueCents),
    }))
    .sort(
      (a, b) => b.revenue - a.revenue || a.customerId.localeCompare(b.customerId)
    );

  return {
    reportYear,
    totals: {
      orders,
      lineItems,
      revenue: centsToUsd(
        Object.values(months).reduce((sum, total) => sum + total.revenueCents, 0)
      ),
      customers: byCustomer.length,
      products: byProduct.length,
    },
    byMonth,
    byProduct,
    byCustomer,
  };
}

/** Compact summary returned by get_report_status: totals, months and top movers. */
export interface SalesReportStatusSummary {
  reportYear: number;
  totals: SalesReportSummary["totals"];
  byMonth: SalesReportSummary["byMonth"];
  topProducts: SalesReportSummary["byProduct"];
  topCustomers: SalesReportSummary["byCustomer"];
  productCount: number;
  customerCount: number;
}

export function shapeSummaryForStatus(
  summary: SalesReportSummary,
  top = 5
): SalesReportStatusSummary {
  return {
    reportYear: summary.reportYear,
    totals: summary.totals,
    byMonth: summary.byMonth,
    topProducts: summary.byProduct.slice(0, top),
    topCustomers: summary.byCustomer.slice(0, top),
    productCount: summary.totals.products,
    customerCount: summary.totals.customers,
  };
}

export interface SalesReportRowShape {
  runId: string;
  status: SalesReportStatus;
  currentStep: string;
  reportYear: number;
  windowStart: string;
  windowEnd: string;
  starterUserId: string;
  summary: SalesReportSummary | null;
  approvedByUserId: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  errorMessage: string | null;
  refusalReason: string | null;
  cancelReason: string | null;
  inputRequestKey: string | null;
  inputRequest: Record<string, unknown> | null;
  inputResponse: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface SalesReportStatusView {
  runId: string;
  status: SalesReportStatus;
  currentStep: string;
  workflowStatus?: string;
  reportYear: number;
  windowStart: string;
  windowEnd: string;
  progress: number;
  nextAction: string;
  errorMessage?: string;
  refusalReason?: string;
  cancelReason?: string;
  inputRequestKey?: string;
  approvedByUserId?: string;
  approvedAt?: string;
  publishedAt?: string;
  createdAt: string;
  updatedAt: string;
  summary?: SalesReportStatusSummary;
}

/** Plain-language next step for the model, never a stack trace. */
export function buildNextAction(row: {
  status: SalesReportStatus;
  currentStep: string;
  errorMessage?: string | null;
  refusalReason?: string | null;
}): string {
  switch (row.status) {
    case "queued":
      return "The report is queued. Call get_report_status again in a minute.";
    case "running":
      return `The report is still running (step: ${row.currentStep}). Call get_report_status again in a minute.`;
    case "waiting_for_approval":
      return "The report is ready and waiting for a manager. A company admin must call approve_report with this runId to publish it.";
    case "published":
      return "The report is published. No further action is needed.";
    case "refused":
      return `The report was refused: ${row.refusalReason ?? "no reason was recorded."} Start a new report with start_sales_report if you still need it.`;
    case "failed":
      return `The report failed: ${row.errorMessage ?? "no error was recorded."} Start a new report with start_sales_report to retry.`;
    case "timed_out":
      return "Approval timed out before a manager approved the report. Start a new report with start_sales_report and approve it before the timeout.";
    case "cancelled":
      return "The report was cancelled, so it will not publish. Start a new report if you still need it.";
    default:
      return "Call get_report_status again to check the report.";
  }
}

/**
 * Shape a stored report row (plus the Workflow engine's own status) for the
 * status tool: no raw sales rows, just the state, reason and next action.
 */
export function shapeReportStatus(input: {
  row: SalesReportRowShape;
  workflowStatus?: string;
}): SalesReportStatusView {
  const { row } = input;
  return {
    runId: row.runId,
    status: row.status,
    currentStep: row.currentStep,
    ...(input.workflowStatus ? { workflowStatus: input.workflowStatus } : {}),
    reportYear: row.reportYear,
    windowStart: row.windowStart,
    windowEnd: row.windowEnd,
    progress: salesReportProgressPercent(row.currentStep),
    nextAction: buildNextAction(row),
    ...(row.errorMessage ? { errorMessage: row.errorMessage } : {}),
    ...(row.refusalReason ? { refusalReason: row.refusalReason } : {}),
    ...(row.cancelReason ? { cancelReason: row.cancelReason } : {}),
    ...(row.inputRequestKey ? { inputRequestKey: row.inputRequestKey } : {}),
    ...(row.approvedByUserId ? { approvedByUserId: row.approvedByUserId } : {}),
    ...(row.approvedAt ? { approvedAt: row.approvedAt } : {}),
    ...(row.publishedAt ? { publishedAt: row.publishedAt } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.summary &&
    (row.status === "waiting_for_approval" || row.status === "published")
      ? { summary: shapeSummaryForStatus(row.summary) }
      : {}),
  };
}
