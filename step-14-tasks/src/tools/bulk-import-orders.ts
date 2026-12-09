import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createTenantEnvelope, type TenantContext } from "../auth/tenant";
import {
  createOrderImportRecord,
  markOrderImportDispatchFailed,
} from "../db/imports";
import { logTenantError } from "../db/redact";
import type { TenantDatabaseBindings } from "../db/router";
import type { UserState } from "../do/user-state";
import { chunkOrderImportRows, parseOrderImportCsv } from "../queues/csv";
import {
  MAX_IMPORT_CSV_BYTES,
  MAX_IMPORT_CSV_ROWS,
  MAX_QUEUE_MESSAGE_BYTES,
  MAX_QUEUE_SEND_BATCH_BYTES,
  MAX_QUEUE_SEND_BATCH_MESSAGES,
  ORDER_IMPORT_BATCH_SIZE,
  type OrderImportBatchMessage,
} from "../queues/types";
import {
  enforceWriteRateLimit,
  executeForLiveTenantInPostgres,
  requireLiveAdminForTool,
  toolError,
} from "./errors";

/**
 * Chunk queue messages into `sendBatch` calls respecting both Cloudflare's
 * 100-message cap and 256 KB total serialized JSON batch byte limit.
 */
export function buildSizedQueueSendChunks(
  messages: readonly OrderImportBatchMessage[]
):
  | {
      ok: true;
      chunks: Array<Array<MessageSendRequest<OrderImportBatchMessage>>>;
    }
  | { ok: false; message: string } {
  const encoder = new TextEncoder();
  const chunks: Array<Array<MessageSendRequest<OrderImportBatchMessage>>> = [];
  let currentChunk: Array<MessageSendRequest<OrderImportBatchMessage>> = [];
  let currentBytes = 0;

  for (const body of messages) {
    const serializedBytes = encoder.encode(JSON.stringify(body)).byteLength;
    if (serializedBytes > MAX_QUEUE_MESSAGE_BYTES) {
      return {
        ok: false,
        message: `Batch ${body.batchIndex + 1} serialized size (${serializedBytes} bytes) exceeds the per-message limit of ${MAX_QUEUE_MESSAGE_BYTES} bytes. Shorten field values and retry.`,
      };
    }

    if (
      currentChunk.length >= MAX_QUEUE_SEND_BATCH_MESSAGES ||
      (currentChunk.length > 0 &&
        currentBytes + serializedBytes > MAX_QUEUE_SEND_BATCH_BYTES)
    ) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentBytes = 0;
    }

    currentChunk.push({ body, contentType: "json" });
    currentBytes += serializedBytes;
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return { ok: true, chunks };
}

/**
 * Register the `bulk_import_orders` admin write tool that validates CSV orders,
 * creates an `order_imports` tracking row in Neon, enqueues batches of 50 with
 * the Step 7 tenant envelope, and returns an `importId` immediately.
 */
export function registerBulkImportOrdersTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  orderImportsQueue: Queue | undefined,
  tenant: TenantContext
): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk Import Orders (CSV)",
      description: `Admin-only background CSV order import. Accepts CSV text (max ${MAX_IMPORT_CSV_BYTES} bytes, max ${MAX_IMPORT_CSV_ROWS} rows) with header customer_id,product_id,quantity[,order_date,status], records a new import in Neon for your verified company (ignoring any company/org_id CSV column), dispatches batches of ${ORDER_IMPORT_BATCH_SIZE} to Cloudflare Queues, and returns the importId immediately. Check progress with get_import_status. Consumes 1 write-tool quota call (limit 20/min).`,
      inputSchema: z.strictObject({
        csv: z
          .string()
          .min(1, "CSV input must not be empty.")
          .max(
            MAX_IMPORT_CSV_BYTES,
            `CSV input exceeds maximum ${MAX_IMPORT_CSV_BYTES} characters.`
          )
          .describe(
            "CSV text with header customer_id,product_id,quantity[,order_date,status] and 1 to 1,000 rows."
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        importId: z.string(),
        status: z.literal("queued"),
        rowsTotal: z.number().int().min(1),
        batchesQueued: z.number().int().min(1),
        batchSize: z.number().int().min(1),
        ignoredCompanyColumn: z.boolean(),
        summary: z.string(),
      }),
      annotations: {
        title: "Bulk Import Orders (CSV)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv }) => {
      const adminCheck = await requireLiveAdminForTool(
        db,
        tenant,
        "bulk_import_orders"
      );
      if (!adminCheck.ok) {
        return adminCheck.result;
      }
      const live = adminCheck.tenant;

      if (!orderImportsQueue) {
        return toolError(
          "Order imports queue binding (ORDER_IMPORTS_QUEUE) is not configured."
        );
      }

      const parsed = parseOrderImportCsv(csv);
      if (!parsed.ok) {
        return toolError(parsed.message);
      }

      const rows = parsed.data.rows;
      const importId = `imp_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const defaultOrderDate = new Date().toISOString().slice(0, 10);
      const chunks = chunkOrderImportRows(rows, ORDER_IMPORT_BATCH_SIZE);
      const envelope = createTenantEnvelope(live);

      const batchBodies: OrderImportBatchMessage[] = chunks.map(
        (chunkRows, batchIndex) => ({
          version: 1,
          importId,
          batchIndex,
          totalBatches: chunks.length,
          defaultOrderDate,
          tenantEnvelope: envelope,
          rows: chunkRows,
        })
      );

      const sizedChunks = buildSizedQueueSendChunks(batchBodies);
      if (!sizedChunks.ok) {
        return toolError(sizedChunks.message);
      }

      // Enforce write rate limit only after binding and CSV/payload checks pass.
      const rate = await enforceWriteRateLimit(userStateNamespace, live);
      if (!rate.ok) {
        return rate.result;
      }

      const dbInit = await executeForLiveTenantInPostgres(
        db,
        bindings,
        live,
        "recording bulk order import",
        (client, verifiedLive) =>
          createOrderImportRecord(client, verifiedLive, {
            importId,
            totalRows: rows.length,
            defaultOrderDate,
          })
      );
      if (!dbInit.ok) {
        return dbInit.result;
      }

      try {
        for (const sendChunk of sizedChunks.chunks) {
          await orderImportsQueue.sendBatch(sendChunk);
        }
      } catch (error) {
        logTenantError("Failed to enqueue bulk order import batches:", live, error);
        await executeForLiveTenantInPostgres(
          db,
          bindings,
          live,
          "marking failed bulk order import dispatch",
          (client, verifiedLive) =>
            markOrderImportDispatchFailed(
              client,
              verifiedLive,
              importId,
              "Queue sendBatch failed during dispatch; delivery of one or more batches is unknown."
            )
        ).catch(() => {});

        return toolError(
          `Queue dispatch failed for import "${importId}", so delivery status is unknown (one or more batches may or may not have been accepted). Call get_import_status with importId "${importId}" before retrying bulk_import_orders.`
        );
      }

      const ignoredNote = parsed.data.ignoredCompanyColumn
        ? " Any company/org_id column in the CSV was ignored; orders are strictly scoped to your verified company."
        : "";
      const summary = `[${live.companyName}] Queued import ${importId} with ${rows.length} row(s) across ${chunks.length} batch(es) of up to ${ORDER_IMPORT_BATCH_SIZE}. Call get_import_status with importId "${importId}" to track progress and any failed rows.${ignoredNote}`;

      const output = {
        companyId: live.orgId,
        companyName: live.companyName,
        importId,
        status: "queued" as const,
        rowsTotal: rows.length,
        batchesQueued: chunks.length,
        batchSize: ORDER_IMPORT_BATCH_SIZE,
        ignoredCompanyColumn: parsed.data.ignoredCompanyColumn,
        summary,
      };

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: output,
      };
    }
  );
}
