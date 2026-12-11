import { z } from "zod";
import type { TenantEnvelope } from "../auth/tenant";
import { traceOriginSchema } from "../observability/trace";
import { DatabaseConfigurationError } from "../db/client";
import { parseIsoDateString } from "../db/format";
import { queueNames } from "../deployment";

export const { orderImports: ORDER_IMPORT_QUEUE_NAME, orderImportsDlq: ORDER_IMPORT_DLQ_NAME } = queueNames();

export const ORDER_IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_CSV_BYTES = 100_000;
export const MAX_IMPORT_CSV_ROWS = 1_000;
export const MAX_IMPORT_FAILURES_SUMMARY = 25;
export const MAX_IMPORT_ERROR_REASON_LENGTH = 300;
export const MAX_QUEUE_MESSAGE_BYTES = 128_000;
export const MAX_QUEUE_SEND_BATCH_BYTES = 256_000;
export const MAX_QUEUE_SEND_BATCH_MESSAGES = 100;

export const IMPORT_STATUSES = [
  "queued",
  "processing",
  "completed",
  "completed_with_errors",
  "refused",
  "failed",
] as const;

export type OrderImportStatus = (typeof IMPORT_STATUSES)[number];

export const TERMINAL_IMPORT_STATUSES = new Set<OrderImportStatus>([
  "completed",
  "completed_with_errors",
  "refused",
  "failed",
]);

export const tenantEnvelopeSchema = z.strictObject({
  orgId: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  traceOrigin: traceOriginSchema.optional(),
});

export const orderImportCsvRowSchema = z.strictObject({
  rowNumber: z.number().int().min(1).max(MAX_IMPORT_CSV_ROWS),
  customerId: z.string().max(256),
  productId: z.string().max(256),
  quantityRaw: z.string().max(64),
  orderDateRaw: z.string().max(64).optional(),
  statusRaw: z.string().max(64).optional(),
  parseError: z.string().max(MAX_IMPORT_ERROR_REASON_LENGTH).optional(),
});

export type OrderImportCsvRow = z.infer<typeof orderImportCsvRowSchema>;

export const orderImportBatchMessageSchema = z
  .strictObject({
    version: z.literal(1),
    importId: z.string().min(1).max(128),
    batchIndex: z.number().int().min(0),
    totalBatches: z.number().int().min(1),
    defaultOrderDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine((v) => parseIsoDateString(v) !== null, {
        message: "defaultOrderDate must be a valid YYYY-MM-DD calendar date.",
      }),
    tenantEnvelope: tenantEnvelopeSchema,
    rows: z.array(orderImportCsvRowSchema).min(1).max(ORDER_IMPORT_BATCH_SIZE),
  })
  .refine((data) => data.batchIndex < data.totalBatches, {
    message: "batchIndex must be strictly less than totalBatches.",
  });

export type OrderImportBatchMessage = Omit<
  z.infer<typeof orderImportBatchMessageSchema>,
  "tenantEnvelope"
> & {
  tenantEnvelope: TenantEnvelope;
};

const TRANSIENT_ERROR_REGEX =
  /Connection terminated unexpectedly|Query read timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|timeout expired|timed out|forcibly closed|Network connection lost|TLS handshake failed|proxy request failed|10054|too many connections|deadlock detected|could not serialize|SQLITE_BUSY|database is locked/i;

const TRANSIENT_PG_CODES = new Set([
  "08000", // connection_exception
  "08001", // sqlclient_unable_to_establish_sqlconnection
  "08003", // connection_does_not_exist
  "08006", // connection_failure
  "40001", // serialization_failure
  "40P01", // deadlock_detected
  "53300", // too_many_connections
  "57P01", // admin_shutdown
  "57P03", // cannot_connect_now
]);

const PERMANENT_PG_CLASS_PREFIXES = ["22", "23", "42"] as const;

export function extractPgErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return undefined;
}

/**
 * Return true when an error is a known transient network, database, or lock failure.
 */
export function isTransientQueueError(error: unknown): boolean {
  if (error instanceof DatabaseConfigurationError) {
    return false;
  }
  const code = extractPgErrorCode(error);
  if (code && TRANSIENT_PG_CODES.has(code)) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return TRANSIENT_ERROR_REGEX.test(msg);
}

/**
 * Return true for provably permanent PostgreSQL data/constraint/syntax errors
 * (SQLSTATE classes 22, 23, 42) so the consumer records rows failed and acks.
 */
export function isPermanentPgDataError(error: unknown): boolean {
  const code = extractPgErrorCode(error);
  if (!code) {
    return false;
  }
  return PERMANENT_PG_CLASS_PREFIXES.some((prefix) => code.startsWith(prefix));
}

export type QueueErrorDisposition =
  | "permanent_data"
  | "permanent_config"
  | "retryable";

/**
 * Classify consumer errors safely: permanent SQLSTATE 22/23/42 data errors fail
 * the batch's rows inline and ack; missing/invalid Worker bindings ack;
 * transient and unknown/unlisted errors retry (bounded by max_retries + DLQ).
 */
export function classifyQueueError(error: unknown): QueueErrorDisposition {
  if (isPermanentPgDataError(error)) {
    return "permanent_data";
  }
  if (error instanceof DatabaseConfigurationError) {
    return "permanent_config";
  }
  if (isTransientQueueError(error)) {
    return "retryable";
  }
  return "retryable";
}

/**
 * Derive the deterministic order ID for an imported row (`ord_<importId>_r<rowNumber>`),
 * ensuring retries never create duplicate orders for the same import row.
 */
export function buildOrderIdForImportRow(
  importId: string,
  rowNumber: number
): string {
  return `ord_${importId}_r${rowNumber}`;
}

/**
 * Truncate and normalize a per-row failure reason so stored error reasons remain compact.
 */
export function sanitizeImportReason(reason: string): string {
  const collapsed = reason.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (collapsed.length <= MAX_IMPORT_ERROR_REASON_LENGTH) {
    return collapsed || "Unknown row error.";
  }
  return `${collapsed.slice(0, MAX_IMPORT_ERROR_REASON_LENGTH - 3)}...`;
}
