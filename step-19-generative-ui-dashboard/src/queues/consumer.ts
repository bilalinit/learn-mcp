import { queueNames } from "../deployment";
import {
  type AuthEnv,
  lookupCompanyMemberStatus,
  lookupTenantRoutingStatusInDb,
} from "../auth/auth";
import { validateTenantSegment } from "../auth/tenant";
import { DatabaseConfigurationError, forTenant } from "../db/client";
import {
  markOrderImportRefusedInDb,
  processOrderImportBatchInDb,
  recordDeadLetteredImportRowsInDb,
  recordFailedImportBatchRowsInDb,
} from "../db/imports";
import { logTenantError } from "../db/redact";
import { logBackgroundAudit } from "../security/audit";
import { inQueueSpan } from "../observability/trace";
import {
  forRoutedTenant,
  resolveTenantHyperdrive,
  type TenantDatabaseBindings,
} from "../db/router";
import { publishEventSeqs } from "../events/outbox-publisher";
import {
  type OrderImportBatchMessage,
  classifyQueueError,
  extractPgErrorCode,
  orderImportBatchMessageSchema,
} from "./types";

function parseValidatedBatchMessage(
  rawBody: unknown
): OrderImportBatchMessage | null {
  const parsed = orderImportBatchMessageSchema.safeParse(rawBody);
  if (!parsed.success) {
    return null;
  }
  const data = parsed.data;
  try {
    validateTenantSegment("importId", data.importId);
    validateTenantSegment("orgId", data.tenantEnvelope.orgId);
    validateTenantSegment("userId", data.tenantEnvelope.userId);
    validateTenantSegment("requestId", data.tenantEnvelope.requestId);
  } catch {
    return null;
  }
  return data;
}

async function handleMainQueueMessage(
  msg: Pick<Message<unknown>, "ack" | "retry">,
  payload: OrderImportBatchMessage,
  envArg: AuthEnv,
  bindings: TenantDatabaseBindings
): Promise<void> {
  const {
    tenantEnvelope: envelope,
    importId,
    rows,
    defaultOrderDate,
    batchIndex,
    totalBatches,
  } = payload;

  try {
    // Re-check live D1 membership, role, and tenant configuration before touching Neon.
    const memberStatus = await lookupCompanyMemberStatus(
      envArg.DB,
      envelope.userId,
      envelope.orgId,
      envelope.requestId
    );

    if (memberStatus.kind === "invalid_config") {
      throw new DatabaseConfigurationError(memberStatus.reason);
    }

    if (memberStatus.kind === "not_member") {
      const routingStatus = await lookupTenantRoutingStatusInDb(
        envArg.DB,
        envelope.orgId
      );
      if (routingStatus.kind === "invalid_config") {
        throw new DatabaseConfigurationError(routingStatus.reason);
      }
      if (routingStatus.kind === "ok") {
        const hyperdrive = resolveTenantHyperdrive(bindings, routingStatus);
        await forTenant(hyperdrive, envelope.orgId, (client) =>
          markOrderImportRefusedInDb(client, {
            orgId: envelope.orgId,
            userId: envelope.userId,
            importId,
            reason:
              "Refused at run time: importing user is no longer an active member of this company.",
          })
        );
      }
      logBackgroundAudit({
        orgId: envelope.orgId,
        userId: envelope.userId,
        action: "order_import_batch",
        outcome: "refused",
        reason: "not_member",
        requestId: envelope.requestId,
      });
      msg.ack();
      return;
    }

    const liveTenant = memberStatus.tenant;
    if (liveTenant.role !== "admin") {
      await forRoutedTenant(bindings, liveTenant, (client) =>
        markOrderImportRefusedInDb(client, {
          orgId: liveTenant.orgId,
          userId: liveTenant.userId,
          importId,
          reason: `Refused at run time: importing user no longer holds the admin role required to import orders (current role: "${liveTenant.role}").`,
        })
      );
      logBackgroundAudit({
        orgId: envelope.orgId,
        userId: envelope.userId,
        action: "order_import_batch",
        outcome: "refused",
        reason: "role_demoted",
        requestId: envelope.requestId,
      });
      msg.ack();
      return;
    }

    const outcome = await forRoutedTenant(bindings, liveTenant, (client) =>
      processOrderImportBatchInDb(client, {
        orgId: liveTenant.orgId,
        userId: liveTenant.userId,
        importId,
        rows,
        defaultOrderDate,
        batchIndex,
        totalBatches,
      })
    );
    // Step 19: publish any events this batch committed (post-commit,
    // best-effort) before acking the import message.
    if (outcome.kind === "processed") {
      await publishEventSeqs(envArg.EVENTS_QUEUE, liveTenant, outcome.eventSeqs);
      // L3: background completion audit.
      logBackgroundAudit({
        orgId: envelope.orgId,
        userId: envelope.userId,
        action: "order_import_batch",
        outcome: "ok",
        requestId: envelope.requestId,
      });
    }
    msg.ack();
  } catch (error) {
    logTenantError(
      "Error processing order import queue message:",
      {
        orgId: envelope.orgId,
        userId: envelope.userId,
        requestId: envelope.requestId,
      },
      error
    );

    const disposition = classifyQueueError(error);
    if (disposition === "permanent_data") {
      const pgCode = extractPgErrorCode(error) ?? "PG";
      try {
        const routingStatus = await lookupTenantRoutingStatusInDb(
          envArg.DB,
          envelope.orgId
        );
        if (routingStatus.kind === "ok") {
          const hyperdrive = resolveTenantHyperdrive(bindings, routingStatus);
          await forTenant(hyperdrive, envelope.orgId, (client) =>
            recordFailedImportBatchRowsInDb(client, {
              orgId: envelope.orgId,
              userId: envelope.userId,
              importId,
              rowNumbers: rows.map((r) => r.rowNumber),
              reason: `Permanent database data or constraint error [${pgCode}]; batch rows could not be imported.`,
              batchIndex,
              totalBatches,
            })
          );
        }
        msg.ack();
      } catch (inlineRecordErr) {
        logTenantError(
          "Failed to record permanent queue batch failure inline:",
          {
            orgId: envelope.orgId,
            userId: envelope.userId,
            requestId: envelope.requestId,
          },
          inlineRecordErr
        );
        if (classifyQueueError(inlineRecordErr) === "retryable") {
          msg.retry();
        } else {
          msg.ack();
        }
      }
      return;
    }

    if (disposition === "permanent_config") {
      msg.ack();
      return;
    }

    // Default for transient and unknown/unlisted errors: retry (bounded by max_retries + DLQ).
    msg.retry();
  }
}

async function handleDlqMessage(
  msg: Pick<Message<unknown>, "ack" | "retry">,
  payload: OrderImportBatchMessage,
  envArg: AuthEnv,
  bindings: TenantDatabaseBindings
): Promise<void> {
  const {
    tenantEnvelope: envelope,
    importId,
    rows,
    batchIndex,
    totalBatches,
  } = payload;

  try {
    const routingStatus = await lookupTenantRoutingStatusInDb(
      envArg.DB,
      envelope.orgId
    );
    if (routingStatus.kind === "invalid_config") {
      throw new DatabaseConfigurationError(routingStatus.reason);
    }
    if (routingStatus.kind === "not_found") {
      // L3: audit the DLQ drop too (no routing row for this company).
      logBackgroundAudit({
        orgId: envelope.orgId,
        userId: envelope.userId,
        action: "order_import_batch",
        outcome: "refused",
        reason: "dead_lettered_tenant_not_found",
        requestId: envelope.requestId,
      });
      msg.ack();
      return;
    }

    const hyperdrive = resolveTenantHyperdrive(bindings, routingStatus);
    await forTenant(hyperdrive, envelope.orgId, (client) =>
      recordDeadLetteredImportRowsInDb(client, {
        orgId: envelope.orgId,
        userId: envelope.userId,
        importId,
        rowNumbers: rows.map((r) => r.rowNumber),
        reason:
          "Dead-lettered after exhausting queue retries. Verify customers, products, and database availability before re-importing these rows.",
        batchIndex,
        totalBatches,
      })
    );
    // L3: DLQ audit — rows were recorded dead-lettered, nothing imported.
    logBackgroundAudit({
      orgId: envelope.orgId,
      userId: envelope.userId,
      action: "order_import_batch",
      outcome: "refused",
      reason: "dead_lettered",
      requestId: envelope.requestId,
    });
    msg.ack();
  } catch (error) {
    logTenantError(
      "Error processing dead-lettered order import message:",
      {
        orgId: envelope.orgId,
        userId: envelope.userId,
        requestId: envelope.requestId,
      },
      error
    );

    if (classifyQueueError(error) === "retryable") {
      msg.retry();
      return;
    }

    msg.ack();
  }
}

/**
 * Process a Cloudflare Queue batch for both the primary order-imports queue
 * and its dead-letter queue in the current Worker.
 */
export async function handleOrderImportQueueBatch(
  batch: MessageBatch<unknown>,
  envArg: AuthEnv
): Promise<void> {
  const bindings: TenantDatabaseBindings = {
    HYPERDRIVE: envArg.HYPERDRIVE,
    HYPERDRIVE_ENTERPRISE: envArg.HYPERDRIVE_ENTERPRISE,
  };
  const isDlq = batch.queue === queueNames(envArg.WORKER_NAME).orderImportsDlq;

  for (const msg of batch.messages) {
    const payload = parseValidatedBatchMessage(msg.body);
    if (!payload) {
      console.error("Discarding malformed order import message.");
      msg.ack();
      continue;
    }

    await inQueueSpan(
      isDlq ? "queue.order_import.dead_letter" : "queue.order_import.consume",
      payload.tenantEnvelope,
      msg,
      (settlement) => isDlq
        ? handleDlqMessage(settlement, payload, envArg, bindings)
        : handleMainQueueMessage(settlement, payload, envArg, bindings)
    );
  }
}
