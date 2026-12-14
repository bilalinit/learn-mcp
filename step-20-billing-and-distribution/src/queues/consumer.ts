import { usageStub } from "../do/company-usage-helpers";
import { RenewalPending, verifyJobEntitlement, finishJob } from "../db/billing-jobs";
import { queueNames } from "../deployment";
import { type AuthEnv, lookupCompanyMemberStatus, lookupTenantRoutingStatusInDb } from "../auth/auth";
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
import { forRoutedTenant, resolveTenantHyperdrive, type TenantDatabaseBindings } from "../db/router";
import { publishEventSeqs } from "../events/outbox-publisher";
import {
  type OrderImportBatchMessage,
  classifyQueueError,
  extractPgErrorCode,
  orderImportBatchMessageSchema,
} from "./types";

function parseValidatedBatchMessage(rawBody: unknown): OrderImportBatchMessage | null {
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
  bindings: TenantDatabaseBindings,
): Promise<void> {
  const { tenantEnvelope: envelope, importId, rows, defaultOrderDate, batchIndex, totalBatches } = payload;

  try {
    // Re-check live D1 membership, role, and tenant configuration before touching Neon.
    const memberStatus = await lookupCompanyMemberStatus(
      envArg.DB,
      envelope.userId,
      envelope.orgId,
      envelope.requestId,
    );

    if (memberStatus.kind === "invalid_config") {
      throw new DatabaseConfigurationError(memberStatus.reason);
    }

    if (memberStatus.kind === "not_member") {
      const routingStatus = await lookupTenantRoutingStatusInDb(envArg.DB, envelope.orgId);
      if (routingStatus.kind === "invalid_config") {
        throw new DatabaseConfigurationError(routingStatus.reason);
      }
      if (routingStatus.kind === "not_found") {
        msg.retry();
        return;
      }
      if (routingStatus.kind === "ok") {
        const hyperdrive = resolveTenantHyperdrive(bindings, routingStatus);
        await forTenant(hyperdrive, envelope.orgId, async (client) => {
          await finishJob(client, envelope, "import", importId, "membership_revoked");
          return markOrderImportRefusedInDb(client, {
            orgId: envelope.orgId,
            userId: envelope.userId,
            importId,
            reason: "Refused at run time: importing user is no longer an active member of this company.",
          });
        });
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
      await forRoutedTenant(bindings, liveTenant, async (client) => {
        await finishJob(client, envelope, "import", importId, "membership_revoked");
        return markOrderImportRefusedInDb(client, {
          orgId: liveTenant.orgId,
          userId: liveTenant.userId,
          importId,
          reason: `Refused at run time: importing user no longer holds the admin role required to import orders (current role: "${liveTenant.role}").`,
        });
      });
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

    const outcome = await forRoutedTenant(bindings, liveTenant, async (client) => {
      if (!(await verifyJobEntitlement(client, liveTenant, "import", importId))) {
        const refused = await markOrderImportRefusedInDb(client, {
          ...liveTenant,
          importId,
          reason: "Import entitlement is no longer active.",
        });
        return { kind: "stopped" as const, changed: refused.updated };
      }
      const result = await processOrderImportBatchInDb(client, {
        orgId: liveTenant.orgId,
        userId: liveTenant.userId,
        importId,
        rows,
        defaultOrderDate,
        batchIndex,
        totalBatches,
      });
      if (result.kind === "processed" && result.status.startsWith("completed"))
        await finishJob(client, liveTenant, "import", importId);
      return result;
    });
    // Step 20: publish any events this batch committed (post-commit,
    // best-effort) before acking the import message.
    if (outcome.kind === "stopped" && outcome.changed) {
      logBackgroundAudit({
        orgId: envelope.orgId,
        userId: envelope.userId,
        action: "order_import_batch",
        outcome: "refused",
        reason: "entitlement_revoked",
        requestId: envelope.requestId,
      });
    }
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
    if (error instanceof RenewalPending) {
      msg.retry({ delaySeconds: 1800 });
      return;
    }
    logTenantError(
      "Error processing order import queue message:",
      {
        orgId: envelope.orgId,
        userId: envelope.userId,
        requestId: envelope.requestId,
      },
      error,
    );

    const disposition = classifyQueueError(error);
    if (disposition === "permanent_data") {
      const pgCode = extractPgErrorCode(error) ?? "PG";
      try {
        const routingStatus = await lookupTenantRoutingStatusInDb(envArg.DB, envelope.orgId);
        if (routingStatus.kind !== "ok") {
          msg.retry();
          return;
        }
        if (routingStatus.kind === "ok") {
          const hyperdrive = resolveTenantHyperdrive(bindings, routingStatus);
          await forTenant(hyperdrive, envelope.orgId, async (client) => {
            if (!(await verifyJobEntitlement(client, envelope, "import", importId))) {
              await markOrderImportRefusedInDb(client, {
                ...envelope,
                importId,
                reason: "Import entitlement is no longer active.",
              });
              return;
            }
            const failure = await recordFailedImportBatchRowsInDb(client, {
              orgId: envelope.orgId,
              userId: envelope.userId,
              importId,
              rowNumbers: rows.map((r) => r.rowNumber),
              reason: `Permanent database data or constraint error [${pgCode}]; batch rows could not be imported.`,
              batchIndex,
              totalBatches,
            });
            if (failure.status?.startsWith("completed"))
              await finishJob(client, envelope, "import", importId);
          });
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
          inlineRecordErr,
        );
        msg.retry();
      }
      return;
    }

    if (disposition === "permanent_config") {
      msg.retry();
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
  bindings: TenantDatabaseBindings,
): Promise<void> {
  const { tenantEnvelope: envelope, importId, rows, batchIndex, totalBatches } = payload;

  try {
    const routingStatus = await lookupTenantRoutingStatusInDb(envArg.DB, envelope.orgId);
    if (routingStatus.kind === "invalid_config") {
      throw new DatabaseConfigurationError(routingStatus.reason);
    }
    if (routingStatus.kind === "not_found") {
      await usageStub(envArg as Env, envelope).flagDelivery(envelope.userId, importId, batchIndex);
      // L3: audit the DLQ retry too (no routing row for this company).
      logBackgroundAudit({
        orgId: envelope.orgId,
        userId: envelope.userId,
        action: "order_import_batch",
        outcome: "refused",
        reason: "dead_lettered_tenant_not_found",
        requestId: envelope.requestId,
      });
      msg.retry();
      return;
    }

    const hyperdrive = resolveTenantHyperdrive(bindings, routingStatus);
    await forTenant(hyperdrive, envelope.orgId, async (client) => {
      if (!(await verifyJobEntitlement(client, envelope, "import", importId))) {
        await markOrderImportRefusedInDb(client, {
          ...envelope,
          importId,
          reason: "Import entitlement is no longer active.",
        });
        return;
      }
      const failure = await recordDeadLetteredImportRowsInDb(client, {
        orgId: envelope.orgId,
        userId: envelope.userId,
        importId,
        rowNumbers: rows.map((r) => r.rowNumber),
        reason:
          "Dead-lettered after exhausting queue retries. Verify customers, products, and database availability before re-importing these rows.",
        batchIndex,
        totalBatches,
      });
      if (failure.status?.startsWith("completed")) await finishJob(client, envelope, "import", importId);
    });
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
    await usageStub(envArg as Env, envelope).flagDelivery(envelope.userId, importId, batchIndex);
    if (error instanceof RenewalPending) {
      msg.retry({ delaySeconds: 1800 });
      return;
    }
    logTenantError(
      "Error processing dead-lettered order import message:",
      {
        orgId: envelope.orgId,
        userId: envelope.userId,
        requestId: envelope.requestId,
      },
      error,
    );

    msg.retry();
  }
}

/**
 * Process a Cloudflare Queue batch for both the primary order-imports queue
 * and its dead-letter queue in the current Worker.
 */
export async function handleOrderImportQueueBatch(
  batch: MessageBatch<unknown>,
  envArg: AuthEnv,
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
      (settlement) =>
        isDlq
          ? handleDlqMessage(settlement, payload, envArg, bindings)
          : handleMainQueueMessage(settlement, payload, envArg, bindings),
    );
  }
}
