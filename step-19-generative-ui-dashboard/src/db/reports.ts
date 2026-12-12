import type { Client } from "pg";
import { type TenantContext, validateTenantSegment } from "../auth/tenant";
import {
  type SalesPageCursor,
  type SalesPageCustomerRow,
  type SalesPageItemRow,
  type SalesPageOrderRow,
  type SalesPagePartial,
  type SalesReportRowShape,
  type SalesReportStatus,
  type SalesReportSummary,
  SALES_REPORT_STATUSES,
  buildSalesPagePartial,
  emptySalesPagePartial,
  resolveSalesReportWindow,
} from "../workflows/report";
import { toFiniteInt } from "./format";

function safeOrgId(tenant: Pick<TenantContext, "orgId">): string {
  return validateTenantSegment("orgId", tenant.orgId);
}

function safeRunId(runId: string): string {
  return validateTenantSegment("runId", runId);
}

function safeUserId(userId: string, label: string): string {
  return validateTenantSegment(label, userId);
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value ?? "");
}

function toOptionalIsoString(value: unknown): string | null {
  return value === null || value === undefined ? null : toIsoString(value);
}

/**
 * Parse a stored summary_json defensively: a malformed value must never crash
 * the status tool, it is simply treated as "no summary yet".
 */
export function parseStoredSummary(raw: unknown): SalesReportSummary | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const candidate = value as Partial<SalesReportSummary>;
  if (
    typeof candidate.reportYear !== "number" ||
    typeof candidate.totals !== "object" ||
    candidate.totals === null ||
    !Array.isArray(candidate.byMonth) ||
    !Array.isArray(candidate.byProduct) ||
    !Array.isArray(candidate.byCustomer)
  ) {
    return null;
  }
  return candidate as SalesReportSummary;
}

interface SalesReportDbRow {
  run_id: string;
  starter_user_id: string;
  report_year: number;
  window_start: string;
  window_end: string;
  status: string;
  current_step: string;
  summary_json: unknown;
  approved_by_user_id: string | null;
  approved_at: Date | string | null;
  published_at: Date | string | null;
  error_message: string | null;
  refusal_reason: string | null;
  cancel_reason: string | null;
  input_request_key: string | null;
  input_request_json: unknown;
  input_response_json: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapRow(row: SalesReportDbRow): SalesReportRowShape {
  const status = SALES_REPORT_STATUSES.includes(row.status as SalesReportStatus)
    ? (row.status as SalesReportStatus)
    : "failed";
  return {
    runId: row.run_id,
    status,
    currentStep: row.current_step,
    reportYear: toFiniteInt(row.report_year, "report_year"),
    windowStart: row.window_start,
    windowEnd: row.window_end,
    starterUserId: row.starter_user_id,
    summary: parseStoredSummary(row.summary_json),
    approvedByUserId: row.approved_by_user_id,
    approvedAt: toOptionalIsoString(row.approved_at),
    publishedAt: toOptionalIsoString(row.published_at),
    errorMessage: row.error_message,
    refusalReason: row.refusal_reason,
    cancelReason: row.cancel_reason,
    inputRequestKey: row.input_request_key,
    inputRequest: parseStoredJsonObject(row.input_request_json),
    inputResponse: parseStoredJsonObject(row.input_response_json),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

/** Parse a stored JSONB object defensively; anything else becomes null. */
export function parseStoredJsonObject(
  raw: unknown
): Record<string, unknown> | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

const REPORT_COLUMNS = `
  run_id,
  starter_user_id,
  report_year,
  window_start::text AS window_start,
  window_end::text AS window_end,
  status,
  current_step,
  summary_json,
  approved_by_user_id,
  approved_at::text AS approved_at,
  published_at::text AS published_at,
  error_message,
  refusal_reason,
  cancel_reason,
  input_request_key,
  input_request_json,
  input_response_json,
  created_at,
  updated_at
`;

/** Insert the queued tracking row before the Workflow instance is created. */
export async function createSalesReport(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: {
    runId: string;
    reportYear: number;
    windowStart?: string;
    windowEnd?: string;
  }
): Promise<void> {
  const window = resolveSalesReportWindow(input);
  await client.query(
    `INSERT INTO public.sales_reports (
       org_id, run_id, starter_user_id, report_year, window_start, window_end, status, current_step
     ) VALUES ($1, $2, $3, $4, $5::date, $6::date, 'queued', 'queued')
     ON CONFLICT (org_id, run_id) DO NOTHING`,
    [
      safeOrgId(tenant),
      safeRunId(input.runId),
      safeUserId(tenant.userId, "userId"),
      input.reportYear,
      window.startDate,
      window.endDate,
    ]
  );
}

/**
 * Idempotent first Workflow step: create the row if it is missing and move a
 * non-terminal run to running. Terminal statuses are never downgraded.
 */
export async function markSalesReportRunning(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: {
    runId: string;
    reportYear: number;
    windowStart?: string;
    windowEnd?: string;
  }
): Promise<SalesReportStatus> {
  const window = resolveSalesReportWindow(input);
  const result = await client.query<{ status: string }>(
    `INSERT INTO public.sales_reports (
       org_id, run_id, starter_user_id, report_year, window_start, window_end, status, current_step
     ) VALUES ($1, $2, $3, $4, $5::date, $6::date, 'running', 'read_sales_data')
     ON CONFLICT (org_id, run_id) DO UPDATE
     SET status = CASE
           WHEN public.sales_reports.status IN ('queued', 'running') THEN 'running'
           ELSE public.sales_reports.status
         END,
         current_step = CASE
           WHEN public.sales_reports.status IN ('queued', 'running') THEN 'read_sales_data'
           ELSE public.sales_reports.current_step
         END,
         window_start = CASE
           WHEN public.sales_reports.status IN ('queued', 'running') THEN EXCLUDED.window_start
           ELSE public.sales_reports.window_start
         END,
         window_end = CASE
           WHEN public.sales_reports.status IN ('queued', 'running') THEN EXCLUDED.window_end
           ELSE public.sales_reports.window_end
         END,
         updated_at = now()
     RETURNING status`,
    [
      safeOrgId(tenant),
      safeRunId(input.runId),
      safeUserId(tenant.userId, "userId"),
      input.reportYear,
      window.startDate,
      window.endDate,
    ]
  );
  return result.rows[0]?.status as SalesReportStatus;
}

/**
 * Record the Workflow's current stage so clients (and the Tasks extension)
 * can show real progress. Idempotent, and never revives a terminal run.
 */
export async function saveSalesReportCurrentStep(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; currentStep: string }
): Promise<string | null> {
  const result = await client.query<{ current_step: string }>(
    `UPDATE public.sales_reports
     SET current_step = $3,
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
       AND status IN ('queued', 'running', 'waiting_for_approval')
     RETURNING current_step`,
    [safeOrgId(tenant), safeRunId(input.runId), input.currentStep.slice(0, 200)]
  );
  return result.rows[0]?.current_step ?? null;
}

/**
 * Idempotent save of the computed summary: one row per (org_id, run_id), so a
 * retry rewrites the same totals and never duplicates them.
 */
export async function saveSalesReportSummary(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; summary: SalesReportSummary }
): Promise<SalesReportStatus | null> {
  const result = await client.query<{ status: string }>(
    `UPDATE public.sales_reports
     SET summary_json = $3::jsonb,
         status = CASE
           WHEN status IN ('queued', 'running', 'waiting_for_approval') THEN 'waiting_for_approval'
           ELSE status
         END,
         current_step = CASE
           WHEN status IN ('queued', 'running', 'waiting_for_approval') THEN 'waiting_for_approval'
           ELSE current_step
         END,
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
     RETURNING status`,
    [safeOrgId(tenant), safeRunId(input.runId), JSON.stringify(input.summary)]
  );
  return (result.rows[0]?.status as SalesReportStatus) ?? null;
}

/** Record the manager's approval without changing the publish decision. */
export async function recordSalesReportApproval(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; approverUserId: string; approvedAt: string }
): Promise<SalesReportStatus | null> {
  const result = await client.query<{ status: string }>(
    `UPDATE public.sales_reports
     SET approved_by_user_id = COALESCE(approved_by_user_id, $3),
         approved_at = COALESCE(approved_at, $4::timestamptz),
         current_step = CASE
           WHEN status = 'waiting_for_approval' THEN 'approval_received'
           ELSE current_step
         END,
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
       AND status IN ('waiting_for_approval', 'published')
     RETURNING status`,
    [
      safeOrgId(tenant),
      safeRunId(input.runId),
      safeUserId(input.approverUserId, "approverUserId"),
      input.approvedAt,
    ]
  );
  return (result.rows[0]?.status as SalesReportStatus) ?? null;
}

/**
 * Publish a run. The WHERE guard plus COALESCE keeps a retried publish step
 * idempotent: the first publish timestamp is kept and a terminal row is not
 * resurrected.
 */
export async function publishSalesReport(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; approverUserId: string }
): Promise<{ published: boolean; publishedAt: string | null }> {
  const result = await client.query<{ published_at: Date | string | null }>(
    `UPDATE public.sales_reports
     SET status = 'published',
         current_step = 'published',
         published_at = COALESCE(published_at, now()),
         approved_by_user_id = COALESCE(approved_by_user_id, $3),
         approved_at = COALESCE(approved_at, now()),
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
       AND status IN ('waiting_for_approval', 'published')
     RETURNING published_at`,
    [safeOrgId(tenant), safeRunId(input.runId), safeUserId(input.approverUserId, "approverUserId")]
  );
  const row = result.rows[0];
  return {
    published: row !== undefined,
    publishedAt: row ? toOptionalIsoString(row.published_at) : null,
  };
}

/** Mark a run refused; only a run waiting for approval can be refused, never a published one. */
export async function refuseSalesReport(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; reason: string }
): Promise<SalesReportStatus | null> {
  const result = await client.query<{ status: string }>(
    `UPDATE public.sales_reports
     SET status = 'refused',
         refusal_reason = $3,
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
       AND status = 'waiting_for_approval'
     RETURNING status`,
    [safeOrgId(tenant), safeRunId(input.runId), input.reason.slice(0, 500)]
  );
  return (result.rows[0]?.status as SalesReportStatus) ?? null;
}

/** Mark a run timed out while it waited for approval, keeping the last step name. */
export async function timeoutSalesReport(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; reason: string }
): Promise<SalesReportStatus | null> {
  const result = await client.query<{ status: string }>(
    `UPDATE public.sales_reports
     SET status = 'timed_out',
         error_message = $3,
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
       AND status IN ('queued', 'running', 'waiting_for_approval', 'timed_out')
     RETURNING status`,
    [safeOrgId(tenant), safeRunId(input.runId), input.reason.slice(0, 500)]
  );
  return (result.rows[0]?.status as SalesReportStatus) ?? null;
}

/** Mark a run failed without overwriting a published or refused report or the last step name. */
export async function failSalesReport(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; reason: string }
): Promise<SalesReportStatus | null> {
  const result = await client.query<{ status: string }>(
    `UPDATE public.sales_reports
     SET status = 'failed',
         error_message = $3,
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
       AND status IN ('queued', 'running', 'waiting_for_approval', 'failed')
     RETURNING status`,
    [safeOrgId(tenant), safeRunId(input.runId), input.reason.slice(0, 500)]
  );
  return (result.rows[0]?.status as SalesReportStatus) ?? null;
}

/**
 * Read one deterministic page of a year's orders with their line items and
 * customers. The page is ordered by (order_date, order_id) and the next page
 * starts strictly after the last row, so an insert mid-run can never shift a
 * row into a page already read (unlike OFFSET paging).
 */
export async function readSalesPage(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: {
    reportYear: number;
    limit: number;
    after?: SalesPageCursor;
    windowStart?: string;
    windowEnd?: string;
  }
): Promise<SalesPagePartial> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const { startDate, endDate } = resolveSalesReportWindow(input);

  const ordersRes = await client.query<SalesPageOrderRow>(
    `SELECT order_id, order_date::text AS order_date, customer_id
     FROM public.orders
     WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date
       AND ($5::date IS NULL OR (order_date, order_id) > ($5::date, $6::text))
     ORDER BY order_date ASC, order_id ASC
     LIMIT $4`,
    [
      safeOrgId,
      startDate,
      endDate,
      input.limit,
      input.after?.orderDate ?? null,
      input.after?.orderId ?? null,
    ]
  );
  if (ordersRes.rows.length === 0) {
    return emptySalesPagePartial();
  }

  const orderIds = ordersRes.rows.map((row) => row.order_id);
  const customerIds = Array.from(
    new Set(ordersRes.rows.map((row) => row.customer_id))
  );

  const itemsRes = await client.query<SalesPageItemRow>(
    `SELECT
       oi.order_id,
       oi.product_id,
       p.sku,
       p.name AS product_name,
       oi.quantity,
       oi.unit_price::text AS unit_price
     FROM public.order_items AS oi
     JOIN public.products AS p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1 AND oi.order_id = ANY($2::text[])
     ORDER BY oi.order_id ASC, oi.line_number ASC`,
    [safeOrgId, orderIds]
  );

  const customersRes = await client.query<SalesPageCustomerRow>(
    `SELECT customer_id, name
     FROM public.customers
     WHERE org_id = $1 AND customer_id = ANY($2::text[])`,
    [safeOrgId, customerIds]
  );

  return buildSalesPagePartial({
    orders: ordersRes.rows,
    items: itemsRes.rows,
    customers: customersRes.rows,
  });
}

/**
 * Read one run strictly inside the caller's company. The explicit org_id
 * predicate plus forced RLS means another company's runId returns null.
 */
export async function getSalesReportForOrg(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  lookup: string | { windowStart: string; windowEnd: string }
): Promise<SalesReportRowShape | null> {
  const result = await client.query<SalesReportDbRow>(
    `SELECT ${REPORT_COLUMNS}
     FROM public.sales_reports
     WHERE org_id = $1 AND (
       ($2::text IS NOT NULL AND run_id = $2) OR
       ($2::text IS NULL AND window_start = $3::date AND window_end = $4::date)
     )
     ORDER BY created_at DESC, run_id DESC
     LIMIT 1`,
    typeof lookup === "string"
      ? [safeOrgId(tenant), safeRunId(lookup), null, null]
      : [safeOrgId(tenant), null, lookup.windowStart, lookup.windowEnd]
  );
  const row = result.rows[0];
  return row ? mapRow(row) : null;
}
