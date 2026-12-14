import { settleReportConfirmation } from "../billing/report-confirmation";
import { verifyJobEntitlement, finishJob } from "../db/billing-jobs";
import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { lookupCompanyMemberContext } from "../auth/auth";
import { createTenantEnvelope, type TenantContext } from "../auth/tenant";
import { logTenantError } from "../db/redact";
import { getSalesReportForOrg } from "../db/reports";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";
import { cancelSalesReport, clearInputResponse, recordInputResponse } from "../db/tasks";
import {
  type SalesReportParams,
  type SalesReportRowShape,
  SALES_REPORT_CONFIRMATION_EVENT,
  SALES_REPORT_STEPS,
  isLongReportWindow,
  TERMINAL_SALES_REPORT_STATUSES,
} from "../workflows/report";
import { logBackgroundAudit } from "../security/audit";
import { assertTokenScopes } from "../security/scopes";
import type { UserState } from "../do/user-state";
import { enforceWriteRateLimit, toolErrorDetails } from "../tools/errors";
import { buildGetTaskResult, taskNotFoundMessage } from "../tasks/mapping";
import {
  TASKS_EXTENSION_ID,
  cancelTaskParamsSchema,
  decisionFromElicitResult,
  elicitResultSchema,
  getTaskParamsSchema,
  updateTaskParamsSchema,
} from "./protocol";

/** Extension declaration advertised through server/discover capabilities. */
export const TASKS_SERVER_CAPABILITY: Record<string, Record<string, never>> = {
  [TASKS_EXTENSION_ID]: {},
};

export interface TasksDeps {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  workflow: Workflow<SalesReportParams> | undefined;
  tenant: TenantContext;
  /** Verified token scopes captured per request in `createServer` (M2). */
  scopes?: readonly string[];
  /** Per-user state for the `tasks/cancel` write quota (M2). */
  userStateNamespace?: DurableObjectNamespace<UserState>;
}

interface OwnedTask {
  row: SalesReportRowShape;
  live: TenantContext;
}

/**
 * Resolve live D1 membership, then read the task strictly inside the caller's
 * company. The Workflow is never consulted before this check, and a task from
 * another company produces exactly the same error as a missing one.
 */
async function loadOwnedTask(deps: TasksDeps, taskId: string): Promise<OwnedTask> {
  let live: TenantContext | null;
  try {
    live = await lookupCompanyMemberContext(
      deps.db,
      deps.tenant.userId,
      deps.tenant.orgId,
      deps.tenant.requestId,
    );
  } catch (error) {
    // A transient D1 failure is a server error, not a bad task ID.
    logTenantError("Failed to verify membership for a task:", deps.tenant, error);
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Temporary database error while verifying company membership. Retry in a moment.",
    );
  }
  if (!live) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "You are not an active member of this company.",
    );
  }

  let row: SalesReportRowShape | null;
  try {
    row = await forRoutedTenant(deps.bindings, live, (client) =>
      getSalesReportForOrg(client, live, taskId),
    );
  } catch (error) {
    logTenantError("Failed to read a task's sales report row:", live, error);
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Temporary database error while reading the task. Retry in a moment.",
    );
  }

  if (!row) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, taskNotFoundMessage(taskId));
  }
  return { row, live };
}

async function readWorkflowStatus(
  workflow: Workflow<SalesReportParams> | undefined,
  runId: string,
): Promise<string | undefined> {
  if (!workflow) {
    return undefined;
  }
  try {
    const instance = await workflow.get(runId);
    const status = await instance.status();
    return status.status;
  } catch {
    // The engine may already have deleted the instance; the Neon row is the truth.
    return undefined;
  }
}

/**
 * Terminate the Workflow behind a task so cancelled work can never publish
 * later. Already-terminal instances are left alone.
 */
export async function terminateTaskWorkflow(
  workflow: Workflow<SalesReportParams> | undefined,
  runId: string,
): Promise<void> {
  if (!workflow) {
    return;
  }
  try {
    const instance = await workflow.get(runId);
    const status = await instance.status();
    if (
      status.status === "complete" ||
      status.status === "errored" ||
      status.status === "terminated" ||
      status.status === "unknown"
    ) {
      return;
    }
    await instance.terminate();
  } catch {
    // No instance left to terminate: the row still records the cancellation.
  }
}

/**
 * Register the Tasks extension methods (tasks/get, tasks/update, tasks/cancel)
 * as generic MCP request handlers. The extension itself is advertised by the
 * server capabilities in server.ts.
 */
export function registerTasksExtension(server: McpServer, deps: TasksDeps): void {
  server.server.setRequestHandler("tasks/get", { params: getTaskParamsSchema }, async (params) => {
    assertTokenScopes(deps.scopes, ["tools:read"], "tasks/get");
    const { row } = await loadOwnedTask(deps, params.taskId);
    const workflowStatus = TERMINAL_SALES_REPORT_STATUSES.has(row.status)
      ? undefined
      : await readWorkflowStatus(deps.workflow, params.taskId);
    return buildGetTaskResult(row, workflowStatus);
  });

  server.server.setRequestHandler("tasks/cancel", { params: cancelTaskParamsSchema }, async (params) => {
    assertTokenScopes(deps.scopes, ["tools:write"], "tasks/cancel");
    const { row, live } = await loadOwnedTask(deps, params.taskId);

    // M2: only the user who started the task (or a company admin) cancels
    // it — same-company strangers must not kill another user's run.
    if (row.starterUserId !== live.userId && live.role !== "admin") {
      logBackgroundAudit({
        orgId: live.orgId,
        userId: live.userId,
        action: "task_cancel",
        outcome: "refused",
        reason: "not_starter_or_admin",
        requestId: live.requestId,
      });
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "Only the user who started this task (or a company admin) can cancel it.",
      );
    }

    // M2: cancelling is a write — charge the write quota. Production
    // always passes the namespace; direct handler invocations in unit
    // tests may omit it (see scopes.ts on absent auth context).
    if (deps.userStateNamespace) {
      const rate = await enforceWriteRateLimit(deps.userStateNamespace, live);
      if (!rate.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, toolErrorDetails(rate.result).message);
      }
    }

    if (row.status === "cancelled") {
      // A retried cancel still asks the engine to stop, idempotently.
      if (isLongReportWindow(row.windowStart, row.windowEnd)) {
        await settleReportConfirmation(
          deps.bindings,
          { ...live, userId: row.starterUserId },
          params.taskId,
          false,
        );
      }
      await terminateTaskWorkflow(deps.workflow, params.taskId);
      logBackgroundAudit({
        orgId: live.orgId,
        userId: live.userId,
        action: "task_cancel",
        outcome: "ok",
        requestId: live.requestId,
      });
      return { resultType: "complete" };
    }

    if (!TERMINAL_SALES_REPORT_STATUSES.has(row.status)) {
      // Record the cancellation first, so a status read can never see a
      // terminated Workflow beside a non-terminal row (which would look
      // like a failure). The row is the source of truth.
      try {
        await forRoutedTenant(deps.bindings, live, async (client) => {
          await finishJob(
            client,
            { orgId: live.orgId, userId: row.starterUserId },
            "report",
            params.taskId,
            "task_cancelled",
          );
          return cancelSalesReport(client, live, {
            runId: params.taskId,
            reason: "Cancelled by the user through the MCP task.",
          });
        });
      } catch (error) {
        logTenantError("Failed to cancel a task's sales report:", live, error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Temporary database error while cancelling the task. Retry in a moment.",
        );
      }
      if (isLongReportWindow(row.windowStart, row.windowEnd)) {
        await settleReportConfirmation(
          deps.bindings,
          { ...live, userId: row.starterUserId },
          params.taskId,
          false,
        );
      }
      await terminateTaskWorkflow(deps.workflow, params.taskId);
    }
    // L3: background completion audit for the cancellation.
    logBackgroundAudit({
      orgId: live.orgId,
      userId: live.userId,
      action: "task_cancel",
      outcome: "ok",
      requestId: live.requestId,
    });
    return { resultType: "complete" };
  });

  server.server.setRequestHandler(
    "tasks/update",
    { params: updateTaskParamsSchema },
    async (params, ctx) => {
      assertTokenScopes(deps.scopes, ["tools:write"], "tasks/update");
      const { row, live } = await loadOwnedTask(deps, params.taskId);

      // Wrapped `{ method, result }` entries are dropped by the SDK; reject
      // them instead of silently acknowledging a malformed answer.
      const dropped = ctx?.mcpReq?.droppedInputResponseKeys;
      if (dropped && dropped.length > 0) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Malformed input response(s) for: ${dropped.join(", ")}. Send a bare elicitation result, not a wrapped { method, result } object.`,
        );
      }

      // The SDK lifts inputResponses out of params; accept both shapes.
      const inputResponses = ctx?.mcpReq?.inputResponses ?? params.inputResponses ?? {};

      // Same company is not enough: only the user who started the task answers it.
      if (row.starterUserId !== live.userId) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Only the user who started this task can answer it.",
        );
      }

      // A terminal run accepts no more input, whatever the Workflow says.
      if (TERMINAL_SALES_REPORT_STATUSES.has(row.status)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task "${params.taskId}" is ${row.status} and no longer accepts input.`,
        );
      }

      // Nothing outstanding (or already answered): ignore, as the spec asks.
      if (row.inputRequestKey === null || row.inputRequest === null || row.inputResponse !== null) {
        return { resultType: "complete" };
      }

      const key = row.inputRequestKey;
      const raw = inputResponses[key];
      if (raw === undefined) {
        return { resultType: "complete" };
      }

      const response = elicitResultSchema.safeParse(raw);
      if (!response.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "The input response was not a valid elicitation result.",
        );
      }
      if (row.currentStep !== SALES_REPORT_STEPS.awaitingConfirmation) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task "${params.taskId}" is not waiting for input.`,
        );
      }

      if (!deps.workflow) {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          "The sales report Workflow binding is not configured.",
        );
      }

      // Claim the answer atomically in Neon before notifying the Workflow, so
      // two concurrent tasks/update calls cannot both send the event.
      let claimed: string | null;
      let revoked = false;
      try {
        claimed = await forRoutedTenant(deps.bindings, live, async (client) => {
          if (!(await verifyJobEntitlement(client, live, "report", params.taskId))) {
            revoked = true;
            await cancelSalesReport(client, live, {
              runId: params.taskId,
              reason: "Report entitlement ended.",
            });
            return null;
          }
          return recordInputResponse(client, live, {
            runId: params.taskId,
            key,
            response: response.data as unknown as Record<string, unknown>,
          });
        });
      } catch (error) {
        logTenantError("Failed to record a task answer:", live, error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Temporary database error while recording the answer. Retry in a moment.",
        );
      }
      if (revoked) await settleReportConfirmation(deps.bindings, live, params.taskId, false);
      if (claimed === null) {
        // Another call won the claim, or the run moved on: acknowledge only.
        return { resultType: "complete" };
      }

      try {
        const instance = await deps.workflow.get(params.taskId);
        await instance.sendEvent({
          type: SALES_REPORT_CONFIRMATION_EVENT,
          payload: {
            decision: decisionFromElicitResult(response.data),
            userId: live.userId,
            respondedAt: new Date().toISOString(),
            tenantEnvelope: createTenantEnvelope(live),
          },
        });
      } catch (error) {
        logTenantError("Failed to deliver a task answer:", live, error);
        // Best-effort release so the client's retry can claim it again.
        await forRoutedTenant(deps.bindings, live, (client) =>
          clearInputResponse(client, live, { runId: params.taskId, key }),
        ).catch((releaseError: unknown) =>
          logTenantError("Failed to release a task answer claim:", live, releaseError),
        );
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Could not deliver the answer to the report. Retry in a moment.",
        );
      }

      return { resultType: "complete" };
    },
  );
}
