import {
  type SalesReportRowShape,
  type SalesReportStatus,
  SALES_REPORT_STEPS,
  buildNextAction,
  salesReportProgressPercent,
  shapeReportStatus,
} from "../workflows/report";
import {
  TASK_POLL_INTERVAL_MS,
  TASK_TTL_MS,
  TERMINAL_TASK_STATUSES,
  type GetTaskResult,
  type TaskStatus,
} from "./protocol";

/** Workflow instance status names from the Workers runtime (subset we map). */
export type WorkflowStatusName =
  | "queued"
  | "running"
  | "paused"
  | "errored"
  | "terminated"
  | "complete"
  | "waiting"
  | "waitingForPause"
  | "rollingBack"
  | "unknown";

/**
 * The one not-found answer for tasks/get, tasks/update and tasks/cancel.
 * A task owned by another company must be indistinguishable from a missing one.
 */
export function taskNotFoundMessage(taskId: string): string {
  return `Task "${taskId}" was not found.`;
}

/** Real progress from the Workflow's saved current step, never a timer. */
export function taskProgressPercent(currentStep: string): number {
  return salesReportProgressPercent(currentStep);
}

function isTerminalRowStatus(status: SalesReportStatus): boolean {
  return (
    status === "published" ||
    status === "refused" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "cancelled"
  );
}

/**
 * Map the durable row (source of truth) plus the Workflow engine status to one
 * Tasks status. A terminal row always wins; a pending confirmation is the only
 * `input_required`; an errored engine run is a failed task.
 */
export function mapTaskStatus(input: {
  row: SalesReportRowShape;
  workflowStatus?: WorkflowStatusName | string;
}): TaskStatus {
  const { row, workflowStatus } = input;

  if (row.status === "cancelled") {
    return "cancelled";
  }
  if (row.status === "failed") {
    return "failed";
  }
  if (isTerminalRowStatus(row.status)) {
    return "completed";
  }

  if (
    row.currentStep === SALES_REPORT_STEPS.awaitingConfirmation &&
    row.inputRequestKey !== null &&
    row.inputResponse === null
  ) {
    return "input_required";
  }

  if (workflowStatus === "errored" || workflowStatus === "rollingBack") {
    return "failed";
  }
  if (workflowStatus === "terminated") {
    // A cancelled row already returned above; an external termination is a failure.
    return "failed";
  }
  if (workflowStatus === "complete") {
    return row.status === "waiting_for_approval" ? "working" : "completed";
  }

  return "working";
}

/** Short, plain status line for the client and the TaskStatus widget. */
export function taskStatusMessage(input: {
  row: SalesReportRowShape;
  status: TaskStatus;
}): string {
  const { row, status } = input;
  const progress = taskProgressPercent(row.currentStep);

  switch (status) {
    case "input_required": {
      const days = Math.max(
        0,
        Math.round(
          (Date.parse(row.windowEnd) - Date.parse(row.windowStart)) / 86_400_000
        )
      );
      return `This report covers ${days} days of orders (${row.windowStart} to ${row.windowEnd}). Confirm it to continue.`;
    }
    case "completed":
      return `Report ${row.runId} is ${row.status}. (${progress}%)`;
    case "failed":
      return row.errorMessage ?? "The report failed before it finished.";
    case "cancelled":
      return row.cancelReason ?? "The report was cancelled.";
    default:
      if (row.status === "waiting_for_approval") {
        return `Waiting for a manager to approve report ${row.runId}. (${progress}%)`;
      }
      if (row.currentStep === SALES_REPORT_STEPS.awaitingConfirmation) {
        return `Confirmation received; the report is resuming. (${progress}%)`;
      }
      return `Report ${row.runId} is running: ${row.currentStep.replace(/_/g, " ")}. (${progress}%)`;
  }
}

/** A protocol error object for a task whose run has truly failed. */
export function salesReportTaskError(row: SalesReportRowShape): {
  code: number;
  message: string;
} {
  return {
    code: -32603,
    message:
      row.errorMessage ??
      "The report stopped because of an internal error. Start a new report to retry.",
  };
}

/**
 * The tool result a completed task resolves to: the same compact status view
 * get_report_status returns, never raw sales rows.
 */
export function buildTaskToolResult(
  row: SalesReportRowShape,
  workflowStatus?: string
): Record<string, unknown> {
  const view = shapeReportStatus({ row, workflowStatus });
  return {
    content: [
      {
        type: "text",
        text: `[${row.runId}] Report ${row.runId} is ${row.status}. ${buildNextAction(row)}`,
      },
    ],
    structuredContent: view,
  };
}

export function taskBaseFields(row: SalesReportRowShape): {
  taskId: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs: number;
} {
  return {
    taskId: row.runId,
    createdAt: row.createdAt,
    lastUpdatedAt: row.updatedAt,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}

/** The full `tasks/get` answer for one owned run. */
export function buildGetTaskResult(
  row: SalesReportRowShape,
  workflowStatus?: string
): GetTaskResult {
  const status = mapTaskStatus({ row, workflowStatus });
  const base = {
    resultType: "complete" as const,
    ...taskBaseFields(row),
    status,
    statusMessage: taskStatusMessage({ row, status }),
  };

  switch (status) {
    case "input_required":
      return {
        ...base,
        inputRequests:
          row.inputRequestKey !== null && row.inputRequest !== null
            ? { [row.inputRequestKey]: row.inputRequest }
            : {},
      };
    case "completed":
      return { ...base, result: buildTaskToolResult(row, workflowStatus) };
    case "failed":
      return { ...base, error: salesReportTaskError(row) };
    default:
      return base;
  }
}
