import type { Client } from "pg";
import { type TenantContext, validateTenantSegment } from "../auth/tenant";
import { validateImportRowInput } from "../queues/csv";
import {
  MAX_IMPORT_FAILURES_SUMMARY,
  ORDER_IMPORT_BATCH_SIZE,
  type OrderImportCsvRow,
  type OrderImportStatus,
  TERMINAL_IMPORT_STATUSES,
  buildOrderIdForImportRow,
  sanitizeImportReason,
} from "../queues/types";
import { thresholdMonthOf } from "../events/payloads";
import { ClientSafeDatabaseError } from "./client";
import {
  appendEventsForCreatedOrders,
  type CreatedOrderEventInput,
  getMonthlySalesTotal,
  monthStartOf,
} from "./events";
import { roundMoney, toFiniteInt } from "./format";

export interface OrderImportFailureItem {
  rowNumber: number;
  reason: string;
}

export interface OrderImportStatusResult {
  companyId: string;
  companyName: string;
  importId: string;
  status: OrderImportStatus;
  finished: boolean;
  rowsTotal: number;
  rowsDone: number;
  rowsFailed: number;
  rowsRemaining: number;
  refusalReason?: string;
  failures: OrderImportFailureItem[];
  failuresTruncated: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  summary: string;
}

export type GetOrderImportStatusOutcome =
  | { ok: true; data: OrderImportStatusResult }
  | { ok: false; message: string };

export type ProcessImportBatchOutcome =
  | {
      kind: "processed";
      status: OrderImportStatus;
      rowsDone: number;
      rowsFailed: number;
      totalRows: number;
      batchInserted: number;
      batchFailed: number;
      batchDeduplicated: number;
      /** Outbox seqs inserted for newly created orders (Step 19 events). */
      eventSeqs: number[];
    }
  | { kind: "missing_import" }
  | { kind: "user_mismatch" }
  | { kind: "already_terminal"; status: OrderImportStatus }
  | { kind: "invalid_batch_bounds" };

function areRowNumbersValidForBatch(
  rowNumbers: readonly number[],
  totalRows: number,
  batchIndex?: number,
  totalBatches?: number
): boolean {
  if (rowNumbers.length === 0) {
    return false;
  }
  const seen = new Set<number>();
  let minAllowed = 1;
  let maxAllowed = totalRows;
  if (batchIndex !== undefined && totalBatches !== undefined) {
    if (
      !Number.isInteger(batchIndex) ||
      !Number.isInteger(totalBatches) ||
      batchIndex < 0 ||
      totalBatches < 1 ||
      batchIndex >= totalBatches
    ) {
      return false;
    }
    minAllowed = batchIndex * ORDER_IMPORT_BATCH_SIZE + 1;
    maxAllowed = Math.min(totalRows, (batchIndex + 1) * ORDER_IMPORT_BATCH_SIZE);
  }
  for (const n of rowNumbers) {
    if (
      !Number.isInteger(n) ||
      n < minAllowed ||
      n > maxAllowed ||
      seen.has(n)
    ) {
      return false;
    }
    seen.add(n);
  }
  return true;
}

/**
 * Create the initial `public.order_imports` tracking row inside the caller's
 * `forTenant` transaction before dispatching queue batches.
 */
export async function createOrderImportRecord(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: { importId: string; totalRows: number; defaultOrderDate: string }
): Promise<void> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeUserId = validateTenantSegment("userId", tenant.userId);
  const safeImportId = validateTenantSegment("importId", input.importId);

  await client.query(
    `INSERT INTO public.order_imports (
       org_id, import_id, user_id, status, total_rows, default_order_date
     ) VALUES ($1, $2, $3, 'queued', $4, $5::date)`,
    [safeOrgId, safeImportId, safeUserId, input.totalRows, input.defaultOrderDate]
  );
}

/**
 * Mark a newly created `queued` import as `failed` if `queue.sendBatch` fails
 * during `bulk_import_orders`. Never overwrites an import that has already
 * entered `processing` or any sticky terminal state.
 */
export async function markOrderImportDispatchFailed(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  importId: string,
  reason: string
): Promise<{ updated: boolean; status?: OrderImportStatus }> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeUserId = validateTenantSegment("userId", tenant.userId);
  const safeImportId = validateTenantSegment("importId", importId);

  const lockRes = await client.query<{ status: string }>(
    `SELECT status
     FROM public.order_imports
     WHERE org_id = $1 AND user_id = $2 AND import_id = $3
     FOR UPDATE`,
    [safeOrgId, safeUserId, safeImportId]
  );
  const existing = lockRes.rows[0];
  if (!existing) {
    return { updated: false };
  }

  const currentStatus = existing.status as OrderImportStatus;
  if (TERMINAL_IMPORT_STATUSES.has(currentStatus) || currentStatus !== "queued") {
    return { updated: false, status: currentStatus };
  }

  await client.query(
    `UPDATE public.order_imports
     SET status = 'failed',
         refusal_reason = $4,
         updated_at = now(),
         completed_at = COALESCE(completed_at, now())
     WHERE org_id = $1 AND user_id = $2 AND import_id = $3 AND status = 'queued'`,
    [safeOrgId, safeUserId, safeImportId, sanitizeImportReason(reason)]
  );
  return { updated: true, status: "failed" };
}

async function syncImportTotalsAndStatus(
  client: Client,
  safeOrgId: string,
  safeImportId: string,
  totalRows: number,
  currentStatus: OrderImportStatus
): Promise<{ status: OrderImportStatus; rowsDone: number; rowsFailed: number }> {
  const countsRes = await client.query<{
    rows_done: number;
    rows_failed: number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE outcome = 'done')::int AS rows_done,
       COUNT(*) FILTER (WHERE outcome = 'failed')::int AS rows_failed
     FROM public.order_import_rows
     WHERE org_id = $1 AND import_id = $2`,
    [safeOrgId, safeImportId]
  );

  const rowsDone = toFiniteInt(countsRes.rows[0]?.rows_done ?? 0, "rows_done");
  const rowsFailed = toFiniteInt(
    countsRes.rows[0]?.rows_failed ?? 0,
    "rows_failed"
  );

  // Sticky terminal statuses (`completed`, `completed_with_errors`, `refused`, `failed`)
  // must never revert back to `processing` if a late or duplicate batch arrives.
  let nextStatus: OrderImportStatus;
  if (TERMINAL_IMPORT_STATUSES.has(currentStatus)) {
    nextStatus = currentStatus;
  } else if (rowsDone + rowsFailed >= totalRows) {
    nextStatus = rowsFailed === 0 ? "completed" : "completed_with_errors";
  } else {
    nextStatus = "processing";
  }

  await client.query(
    `UPDATE public.order_imports
     SET rows_done = $3,
         rows_failed = $4,
         status = $5,
         updated_at = now(),
         completed_at = CASE
           WHEN $5 IN ('completed', 'completed_with_errors', 'refused', 'failed')
             THEN COALESCE(completed_at, now())
           ELSE NULL
         END
     WHERE org_id = $1 AND import_id = $2`,
    [safeOrgId, safeImportId, rowsDone, rowsFailed, nextStatus]
  );

  return { status: nextStatus, rowsDone, rowsFailed };
}

/**
 * Mark an import as `refused` when the initiating user was removed or demoted
 * mid-import, without overwriting any sticky terminal status.
 */
export async function markOrderImportRefusedInDb(
  client: Client,
  input: { orgId: string; userId: string; importId: string; reason: string }
): Promise<{ found: boolean; updated: boolean; status?: OrderImportStatus }> {
  const safeOrgId = validateTenantSegment("orgId", input.orgId);
  const safeUserId = validateTenantSegment("userId", input.userId);
  const safeImportId = validateTenantSegment("importId", input.importId);

  const lockRes = await client.query<{ user_id: string; status: string }>(
    `SELECT user_id, status
     FROM public.order_imports
     WHERE org_id = $1 AND import_id = $2
     FOR UPDATE`,
    [safeOrgId, safeImportId]
  );

  const existing = lockRes.rows[0];
  if (!existing || existing.user_id !== safeUserId) {
    return { found: false, updated: false };
  }

  const currentStatus = existing.status as OrderImportStatus;
  if (TERMINAL_IMPORT_STATUSES.has(currentStatus)) {
    return { found: true, updated: false, status: currentStatus };
  }

  await client.query(
    `UPDATE public.order_imports
     SET status = 'refused',
         refusal_reason = $3,
         updated_at = now(),
         completed_at = COALESCE(completed_at, now())
     WHERE org_id = $1 AND import_id = $2`,
    [safeOrgId, safeImportId, sanitizeImportReason(input.reason)]
  );

  return { found: true, updated: true, status: "refused" };
}

/**
 * Process one queued import batch inside `forTenant`: verify import ownership,
 * check batch/row bounds, enforce idempotency via `order_import_rows` +
 * deterministic `order_id`, validate customers/products, insert valid orders +
 * line items atomically, and record per-row failures.
 */
export async function processOrderImportBatchInDb(
  client: Client,
  input: {
    orgId: string;
    userId: string;
    importId: string;
    rows: readonly OrderImportCsvRow[];
    defaultOrderDate: string;
    batchIndex?: number;
    totalBatches?: number;
  }
): Promise<ProcessImportBatchOutcome> {
  const safeOrgId = validateTenantSegment("orgId", input.orgId);
  const safeUserId = validateTenantSegment("userId", input.userId);
  const safeImportId = validateTenantSegment("importId", input.importId);

  const lockRes = await client.query<{
    user_id: string;
    status: string;
    total_rows: number;
    default_order_date: string;
  }>(
    `SELECT user_id, status, total_rows, default_order_date::text AS default_order_date
     FROM public.order_imports
     WHERE org_id = $1 AND import_id = $2
     FOR UPDATE`,
    [safeOrgId, safeImportId]
  );

  const importRow = lockRes.rows[0];
  if (!importRow) {
    return { kind: "missing_import" };
  }
  if (importRow.user_id !== safeUserId) {
    return { kind: "user_mismatch" };
  }

  const totalRows = toFiniteInt(importRow.total_rows, "total_rows");
  const rowNumbers = input.rows.map((r) => r.rowNumber);
  if (
    !areRowNumbersValidForBatch(
      rowNumbers,
      totalRows,
      input.batchIndex,
      input.totalBatches
    )
  ) {
    return { kind: "invalid_batch_bounds" };
  }

  const currentStatus = importRow.status as OrderImportStatus;
  if (currentStatus === "refused" || currentStatus === "failed") {
    return { kind: "already_terminal", status: currentStatus };
  }

  const effectiveDefaultDate =
    importRow.default_order_date?.trim() || input.defaultOrderDate;

  const alreadyRecordedRes = await client.query<{ row_number: number }>(
    `SELECT row_number
     FROM public.order_import_rows
     WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])`,
    [safeOrgId, safeImportId, rowNumbers]
  );
  const recordedRows = new Set(
    alreadyRecordedRes.rows.map((r) => toFiniteInt(r.row_number, "row_number"))
  );

  const pendingRows = input.rows.filter((r) => !recordedRows.has(r.rowNumber));
  let batchInserted = 0;
  let batchFailed = 0;
  let batchEventSeqs: number[] = [];
  const batchDeduplicated = input.rows.length - pendingRows.length;

  if (pendingRows.length > 0) {
    const validatedRows = pendingRows.map((row) =>
      validateImportRowInput(row, effectiveDefaultDate)
    );

    const candidateCustomers = Array.from(
      new Set(
        validatedRows
          .filter((v): v is Extract<typeof v, { ok: true }> => v.ok)
          .map((v) => v.customerId)
      )
    );
    const candidateProducts = Array.from(
      new Set(
        validatedRows
          .filter((v): v is Extract<typeof v, { ok: true }> => v.ok)
          .map((v) => v.productId)
      )
    );

    const validCustomers = new Set<string>();
    const customerNameById = new Map<string, string>();
    if (candidateCustomers.length > 0) {
      const custRes = await client.query<{ customer_id: string; name: string }>(
        `SELECT customer_id, name
         FROM public.customers
         WHERE org_id = $1 AND customer_id = ANY($2::text[])`,
        [safeOrgId, candidateCustomers]
      );
      for (const row of custRes.rows) {
        validCustomers.add(row.customer_id);
        customerNameById.set(row.customer_id, row.name);
      }
    }

    const validProducts = new Set<string>();
    if (candidateProducts.length > 0) {
      const prodRes = await client.query<{ product_id: string }>(
        `SELECT product_id
         FROM public.products
         WHERE org_id = $1 AND product_id = ANY($2::text[]) AND is_active = true`,
        [safeOrgId, candidateProducts]
      );
      for (const row of prodRes.rows) {
        validProducts.add(row.product_id);
      }
    }

    const failedItems: Array<{ rowNumber: number; reason: string }> = [];
    const validItems: Array<{
      rowNumber: number;
      orderId: string;
      customerId: string;
      productId: string;
      quantity: number;
      orderDate: string;
      status: string;
    }> = [];

    for (const row of validatedRows) {
      if (!row.ok) {
        failedItems.push({
          rowNumber: row.rowNumber,
          reason: sanitizeImportReason(row.reason),
        });
        continue;
      }

      if (!validCustomers.has(row.customerId)) {
        failedItems.push({
          rowNumber: row.rowNumber,
          reason: sanitizeImportReason(
            `Customer "${row.customerId}" was not found for your company.`
          ),
        });
        continue;
      }

      if (!validProducts.has(row.productId)) {
        failedItems.push({
          rowNumber: row.rowNumber,
          reason: sanitizeImportReason(
            `Product "${row.productId}" was not found or is inactive for your company.`
          ),
        });
        continue;
      }

      validItems.push({
        rowNumber: row.rowNumber,
        orderId: buildOrderIdForImportRow(safeImportId, row.rowNumber),
        customerId: row.customerId,
        productId: row.productId,
        quantity: row.quantity,
        orderDate: row.orderDate,
        status: row.status,
      });
    }

    if (failedItems.length > 0) {
      await client.query(
        `INSERT INTO public.order_import_rows (
           org_id, import_id, row_number, outcome, error_reason
         )
         SELECT $1, $2, t.row_number, 'failed', t.error_reason
         FROM UNNEST($3::int[], $4::text[]) AS t(row_number, error_reason)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [
          safeOrgId,
          safeImportId,
          failedItems.map((f) => f.rowNumber),
          failedItems.map((f) => f.reason),
        ]
      );
      batchFailed += failedItems.length;
    }

    if (validItems.length > 0) {
      // Events (Step 19): month totals BEFORE inserting, for the threshold
      // crossing check that runs after the items below are in place.
      const monthTotalsBefore = new Map<string, number>();
      for (const month of new Set(validItems.map((v) => thresholdMonthOf(v.orderDate)))) {
        monthTotalsBefore.set(
          month,
          await getMonthlySalesTotal(client, safeOrgId, monthStartOf(month))
        );
      }

      const insertedOrdersRes = await client.query<{ order_id: string }>(
        `INSERT INTO public.orders (
           org_id, order_id, customer_id, order_date, status, import_id, import_row_number
         )
         SELECT $1, t.order_id, t.customer_id, t.order_date::date, t.status, $2, t.row_number
         FROM UNNEST($3::text[], $4::text[], $5::text[], $6::text[], $7::int[])
           AS t(order_id, customer_id, order_date, status, row_number)
         ON CONFLICT DO NOTHING
         RETURNING order_id`,
        [
          safeOrgId,
          safeImportId,
          validItems.map((v) => v.orderId),
          validItems.map((v) => v.customerId),
          validItems.map((v) => v.orderDate),
          validItems.map((v) => v.status),
          validItems.map((v) => v.rowNumber),
        ]
      );

      const newlyInsertedIds = new Set(
        insertedOrdersRes.rows.map((r) => r.order_id)
      );
      const itemsToInsert = validItems.filter((v) =>
        newlyInsertedIds.has(v.orderId)
      );

      if (itemsToInsert.length > 0) {
        const insertedItemsRes = await client.query<{
          order_id: string;
          quantity: number;
          unit_price: string;
        }>(
          `INSERT INTO public.order_items (
             org_id, order_id, line_number, product_id, quantity, unit_price
           )
           SELECT $1, t.order_id, 1, p.product_id, t.quantity, p.catalog_price
           FROM UNNEST($2::text[], $3::text[], $4::int[])
             AS t(order_id, product_id, quantity)
           JOIN public.products AS p
             ON p.org_id = $1 AND p.product_id = t.product_id AND p.is_active = true
           WHERE p.org_id = $1
           ON CONFLICT (org_id, order_id, line_number) DO NOTHING
           RETURNING order_id, quantity, unit_price::text AS unit_price`,
          [
            safeOrgId,
            itemsToInsert.map((v) => v.orderId),
            itemsToInsert.map((v) => v.productId),
            itemsToInsert.map((v) => v.quantity),
          ]
        );
        if (insertedItemsRes.rows.length !== itemsToInsert.length) {
          throw new ClientSafeDatabaseError(
            "One or more products became inactive or missing during bulk order insertion."
          );
        }
        batchInserted += itemsToInsert.length;

        // Transactional outbox: same transaction as the inserts above.
        const totalByOrderId = new Map<string, number>();
        for (const row of insertedItemsRes.rows) {
          totalByOrderId.set(
            row.order_id,
            roundMoney(
              toFiniteInt(row.quantity, "quantity") *
                Number(row.unit_price),
              "order_total"
            )
          );
        }
        batchEventSeqs = await appendEventsForCreatedOrders(
          client,
          safeOrgId,
          itemsToInsert.map((v) => ({
            orderId: v.orderId,
            customerId: v.customerId,
            customerName: customerNameById.get(v.customerId) ?? v.customerId,
            orderDate: v.orderDate,
            status: v.status as CreatedOrderEventInput["status"],
            orderTotal: totalByOrderId.get(v.orderId) ?? 0,
            lineCount: 1,
            countsTowardMonthlyTotal: v.status !== "cancelled",
          })),
          monthTotalsBefore
        );
      }

      await client.query(
        `INSERT INTO public.order_import_rows (
           org_id, import_id, row_number, outcome, order_id
         )
         SELECT $1, $2, t.row_number, 'done', t.order_id
         FROM UNNEST($3::int[], $4::text[]) AS t(row_number, order_id)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [
          safeOrgId,
          safeImportId,
          validItems.map((v) => v.rowNumber),
          validItems.map((v) => v.orderId),
        ]
      );
    }
  }

  const synced = await syncImportTotalsAndStatus(
    client,
    safeOrgId,
    safeImportId,
    totalRows,
    currentStatus
  );

  return {
    kind: "processed",
    status: synced.status,
    rowsDone: synced.rowsDone,
    rowsFailed: synced.rowsFailed,
    totalRows,
    batchInserted,
    batchFailed,
    batchDeduplicated,
    eventSeqs: batchEventSeqs,
  };
}

/**
 * Mark unrecorded rows from a failed or dead-lettered queue message as `failed`
 * and update the import's completion status so an import never waits forever.
 */
export async function recordFailedImportBatchRowsInDb(
  client: Client,
  input: {
    orgId: string;
    userId: string;
    importId: string;
    rowNumbers: readonly number[];
    reason: string;
    batchIndex?: number;
    totalBatches?: number;
  }
): Promise<{
  found: boolean;
  status?: OrderImportStatus;
  rowsDone?: number;
  rowsFailed?: number;
}> {
  const safeOrgId = validateTenantSegment("orgId", input.orgId);
  const safeUserId = validateTenantSegment("userId", input.userId);
  const safeImportId = validateTenantSegment("importId", input.importId);

  const lockRes = await client.query<{
    user_id: string;
    status: string;
    total_rows: number;
  }>(
    `SELECT user_id, status, total_rows
     FROM public.order_imports
     WHERE org_id = $1 AND import_id = $2
     FOR UPDATE`,
    [safeOrgId, safeImportId]
  );

  const importRow = lockRes.rows[0];
  if (!importRow || importRow.user_id !== safeUserId) {
    return { found: false };
  }

  const totalRows = toFiniteInt(importRow.total_rows, "total_rows");
  if (
    !areRowNumbersValidForBatch(
      input.rowNumbers,
      totalRows,
      input.batchIndex,
      input.totalBatches
    )
  ) {
    return { found: false };
  }

  const currentStatus = importRow.status as OrderImportStatus;
  if (currentStatus === "refused" || currentStatus === "failed") {
    return { found: true, status: currentStatus };
  }

  const safeReason = sanitizeImportReason(input.reason);
  const uniqueRows = Array.from(new Set(input.rowNumbers));

  await client.query(
    `INSERT INTO public.order_import_rows (
       org_id, import_id, row_number, outcome, error_reason
     )
     SELECT $1, $2, t.row_number, 'failed', $4
     FROM UNNEST($3::int[]) AS t(row_number)
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [safeOrgId, safeImportId, uniqueRows, safeReason]
  );

  const synced = await syncImportTotalsAndStatus(
    client,
    safeOrgId,
    safeImportId,
    totalRows,
    currentStatus
  );

  return {
    found: true,
    status: synced.status,
    rowsDone: synced.rowsDone,
    rowsFailed: synced.rowsFailed,
  };
}

/**
 * Alias retained for callers recording dead-lettered import batches.
 */
export const recordDeadLetteredImportRowsInDb = recordFailedImportBatchRowsInDb;

/**
 * Read import progress and capped per-row failure reasons strictly for the
 * signed-in user's own import inside their verified company.
 */
export async function getOrderImportStatusForUser(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId" | "companyName">,
  importId?: string,
  pendingOnly = false
): Promise<GetOrderImportStatusOutcome> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeUserId = validateTenantSegment("userId", tenant.userId);
  const safeImportId = importId === undefined ? null : validateTenantSegment("importId", importId);

  const importRes = await client.query<{
    import_id: string;
    status: string;
    total_rows: number;
    rows_done: number;
    rows_failed: number;
    refusal_reason: string | null;
    created_at: string;
    updated_at: string;
    completed_at: string | null;
  }>(
    `SELECT
       import_id,
       status,
       total_rows,
       rows_done,
       rows_failed,
       refusal_reason,
       created_at::text AS created_at,
       updated_at::text AS updated_at,
       completed_at::text AS completed_at
     FROM public.order_imports
     WHERE org_id = $1 AND user_id = $2 AND ($3::text IS NULL OR import_id = $3)
       AND (NOT $4::boolean OR status IN ('queued', 'processing'))
     ORDER BY created_at DESC, import_id DESC
     LIMIT 1`,
    [safeOrgId, safeUserId, safeImportId, pendingOnly]
  );

  const row = importRes.rows[0];
  if (!row) {
    return {
      ok: false,
      message: safeImportId
        ? `Import "${safeImportId}" was not found for your account with the requested filters.`
        : pendingOnly ? "You have no pending imports in this company." : "You have no imports in this company.",
    };
  }

  const failuresRes = await client.query<{
    row_number: number;
    error_reason: string;
  }>(
    `SELECT row_number, error_reason
     FROM public.order_import_rows
     WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed'
     ORDER BY row_number ASC
     LIMIT $3`,
    [safeOrgId, row.import_id, MAX_IMPORT_FAILURES_SUMMARY + 1]
  );

  const failuresTruncated =
    failuresRes.rows.length > MAX_IMPORT_FAILURES_SUMMARY;
  const failures: OrderImportFailureItem[] = (
    failuresTruncated
      ? failuresRes.rows.slice(0, MAX_IMPORT_FAILURES_SUMMARY)
      : failuresRes.rows
  ).map((f) => ({
    rowNumber: toFiniteInt(f.row_number, "row_number"),
    reason: String(f.error_reason),
  }));

  const status = row.status as OrderImportStatus;
  const rowsTotal = toFiniteInt(row.total_rows, "total_rows");
  const rowsDone = toFiniteInt(row.rows_done, "rows_done");
  const rowsFailed = toFiniteInt(row.rows_failed, "rows_failed");
  const finished = TERMINAL_IMPORT_STATUSES.has(status);
  const rowsRemaining = finished
    ? 0
    : Math.max(0, rowsTotal - rowsDone - rowsFailed);

  const refusalNote = row.refusal_reason
    ? ` Reason: ${row.refusal_reason}`
    : "";
  const summary = `[${tenant.companyName}] Import ${row.import_id} is ${status} (${rowsDone}/${rowsTotal} done, ${rowsFailed} failed, ${rowsRemaining} remaining).${refusalNote}`;

  return {
    ok: true,
    data: {
      companyId: safeOrgId,
      companyName: tenant.companyName,
      importId: row.import_id,
      status,
      finished,
      rowsTotal,
      rowsDone,
      rowsFailed,
      rowsRemaining,
      ...(row.refusal_reason ? { refusalReason: row.refusal_reason } : {}),
      failures,
      failuresTruncated,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      ...(row.completed_at ? { completedAt: String(row.completed_at) } : {}),
      summary,
    },
  };
}
