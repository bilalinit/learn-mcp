import { recordJobEvidence } from "../billing/mutations";
import { acceptJob, recordDispatch, finishJob } from "../db/billing-jobs";
import { jobReceipt, acceptedJob } from "../billing/enforce";
import { forRoutedTenant } from "../db/router";
import { afterConfirmation,importCost } from "../billing/enforce";
import { registerBilledTool } from "../billing/register";
import { type McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createTenantEnvelope, type TenantContext } from "../auth/tenant";
import { inSpan } from "../observability/trace";
import {
  createOrderImportRecord,
  markOrderImportDispatchFailed,
  markOrderImportRefusedInDb,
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
  type ConfirmationGate,
  canonicalArgsHash,
  confirmTextInputField,
  confirmationNonceConsumer,
  confirmationTokenInputField,
  evaluateConfirmation,
} from "../security/confirmations";
import {
  enforceWriteRateLimit,
  executeForLiveTenantInPostgres,
  requireLiveAdminForTool,
  toolError,
  toolErrorDetails,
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
  tenant: TenantContext,
  confirmationGate: ConfirmationGate
): void {
  registerBilledTool(server, "bulk_import_orders", "import",
    {
      title: "Bulk Import Orders (CSV)",
      description: `Admin-only background CSV order import. Accepts CSV text (max ${MAX_IMPORT_CSV_BYTES} bytes, max ${MAX_IMPORT_CSV_ROWS} rows) with header customer_id,product_id,quantity[,order_date,status], records a new import in Neon for your verified company (ignoring any company/org_id CSV column), dispatches batches of ${ORDER_IMPORT_BATCH_SIZE} to Cloudflare Queues, and returns the importId immediately. Check progress with get_import_status. Consumes 1 write-tool quota call (limit 20/min).`,
      scopeChallenge: requireScopes(
        "tools:write",
        "tools:admin",
        "tools:destructive"
      ),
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
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      // Success fields are optional so the two-call fallback's
      // confirmation-required result fits the same output schema.
      outputSchema: z.object({
        companyId: z.string().optional(),
        companyName: z.string().optional(),
        importId: z.string().optional(),
        status: z.literal("queued").optional(),
        rowsTotal: z.number().int().min(1).optional(),
        batchesQueued: z.number().int().min(1).optional(),
        batchSize: z.number().int().min(1).optional(),
        ignoredCompanyColumn: z.boolean().optional(),
        summary: z.string().optional(),
        confirmationRequired: z.boolean().optional(),
        confirmationToken: z.string().max(8192).optional(),
      }),
      annotations: {
        title: "Bulk Import Orders (CSV)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv, confirmationToken, confirmText }, ctx) => {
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

      // Step 20: a bulk import needs the admin's typed confirmation. The
      // sealed payload binds the full CSV hash plus the parsed row count, so
      // neither the file nor its size can be swapped between ask and confirm.
      const cost=await importCost();
      const gate = await evaluateConfirmation({
        ctx,
        gate: confirmationGate,
        tool: "bulk_import_orders",
        semantic: { csv, rowCount: rows.length },
        argsHash: await canonicalArgsHash({ csv, rowCount: rows.length,quote:cost.quote }),
        expectedText: "IMPORT",
        message: cost.message+" "+`Import ${rows.length} order row(s) into "${live.companyName}" in the background? Orders will be created from this exact CSV; check progress with get_import_status afterwards.`,
        fallbackToken: confirmationToken,
        confirmTextArg: confirmText,
        rowCount: rows.length,
        consumeNonce: confirmationNonceConsumer(userStateNamespace, live),
        // L6: charge the write quota before burning the nonce.
        beforeNonceConsume: async () => {
          const rate = await enforceWriteRateLimit(userStateNamespace, live);
          return rate.ok ? undefined : toolErrorDetails(rate.result);
        },
      });
      if (gate.status === "required") {
        return gate.result;
      }
      if (gate.status === "refused") {
        return toolError(gate.message, gate.errorType ?? "invalid_request");
      }
      await afterConfirmation();

      const dbInit = await executeForLiveTenantInPostgres(
        db,
        bindings,
        live,
        "recording bulk order import",
        async (client, verifiedLive) => {
          if(verifiedLive.role!=="admin") throw Error("Role changed");
          await createOrderImportRecord(client, verifiedLive, {
            importId,
            totalRows: rows.length,
            defaultOrderDate,
          });
          await acceptJob(client,verifiedLive,"import",importId,jobReceipt());
          await recordJobEvidence(client, importId, false);
        }
      );
      if (!dbInit.ok) {
        return dbInit.result;
      }

      acceptedJob();
      try {
        for (const sendChunk of sizedChunks.chunks) {
          await inSpan("queue.order_import.send", envelope, () =>
            orderImportsQueue.sendBatch(sendChunk)
          );
        }
      } catch (error) {
        logTenantError("Failed to enqueue bulk order import batches:", live, error);
        await executeForLiveTenantInPostgres(
          db,
          bindings,
          live,
          "marking failed bulk order import dispatch",
          async (client, verifiedLive) => {
            await recordDispatch(client,verifiedLive,"import",importId,"uncertain");
            await finishJob(client,verifiedLive,"import",importId,"dispatch_uncertain");
            const failed = await markOrderImportDispatchFailed(
              client,
              verifiedLive,
              importId,
              "Queue sendBatch failed during dispatch; delivery of one or more batches is unknown."
            );
            if (!failed.updated) await markOrderImportRefusedInDb(client, {
              ...verifiedLive, importId, reason:"Dispatch interrupted after partial delivery."
            });
            return failed;
          }
        ).catch(() => {});

        return toolError(
          `Queue dispatch failed for import "${importId}", so delivery status is unknown (one or more batches may or may not have been accepted). Call get_import_status with importId "${importId}" before retrying bulk_import_orders.`
        );
      }

      await forRoutedTenant(bindings,live,c=>recordDispatch(c,live,"import",importId,"sent")).catch(()=>{});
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
