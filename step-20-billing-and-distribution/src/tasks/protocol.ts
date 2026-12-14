import { z } from "zod";
import { SALES_REPORT_RUN_ID_REGEX } from "../workflows/report";

/**
 * The MCP Tasks extension (`io.modelcontextprotocol/tasks`) wire shapes, from
 * the 2026-07-28 snapshot of the ext-tasks specification.
 *
 * The installed MCP SDK (2.4.0) only ships the deprecated 2025-11-25 task
 * vocabulary without a runtime, so this step declares the current shapes and
 * serves the methods through the SDK's generic request hooks.
 */
export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

export const TASK_STATUSES = [
  "working",
  "input_required",
  "completed",
  "failed",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export const taskStatusSchema = z.enum(TASK_STATUSES);

/** Suggested poll interval handed to task clients, in milliseconds. */
export const TASK_POLL_INTERVAL_MS = 2_000;
/** A run can be polled for a day after it was created. */
export const TASK_TTL_MS = 24 * 60 * 60 * 1_000;

export const taskBaseSchema = z.object({
  taskId: z.string().min(1),
  status: taskStatusSchema,
  statusMessage: z.string().optional(),
  createdAt: z.string().min(1),
  lastUpdatedAt: z.string().min(1),
  ttlMs: z.number().int().nonnegative().nullable(),
  pollIntervalMs: z.number().int().positive().optional(),
});
export type TaskBase = z.infer<typeof taskBaseSchema>;

export const taskErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

/** `tasks/get` response: the task inlined with its status-specific fields. */
export const detailedTaskSchema = taskBaseSchema.extend({
  inputRequests: z.record(z.string(), z.unknown()).optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: taskErrorSchema.optional(),
});

export const getTaskResultSchema = detailedTaskSchema.extend({
  resultType: z.literal("complete"),
});
export type GetTaskResult = z.infer<typeof getTaskResultSchema>;

/** `tools/call` response that hands back a task handle instead of a result. */
export const createTaskResultSchema = taskBaseSchema.extend({
  resultType: z.literal("task"),
});
export type CreateTaskResult = z.infer<typeof createTaskResultSchema>;

export const getTaskParamsSchema = z.strictObject({
  taskId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SALES_REPORT_RUN_ID_REGEX, "taskId must be a sales report run ID."),
});

export const updateTaskParamsSchema = z.strictObject({
  taskId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SALES_REPORT_RUN_ID_REGEX, "taskId must be a sales report run ID."),
  // The SDK lifts `inputResponses` (a core multi-round-trip field) out of the
  // params before dispatch; the handler reads it from the request context and
  // keeps this optional for clients/direct callers that leave it in params.
  inputResponses: z.record(z.string(), z.unknown()).optional(),
});

export const cancelTaskParamsSchema = z.strictObject({
  taskId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SALES_REPORT_RUN_ID_REGEX, "taskId must be a sales report run ID."),
});

/** Empty acknowledgement shared by tasks/update and tasks/cancel. */
export const taskAckSchema = z.object({
  resultType: z.literal("complete"),
});
export type TaskAck = z.infer<typeof taskAckSchema>;

/** The subset of an elicitation result a task answer may carry. */
export const elicitResultSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});
export type ElicitResult = z.infer<typeof elicitResultSchema>;

/**
 * Decide what a task answer means. An accepted elicitation confirms only when
 * the form's `confirm` field is true; declining or cancelling always stops.
 */
export function decisionFromElicitResult(
  response: ElicitResult
): "confirm" | "decline" | "cancel" {
  if (response.action === "accept") {
    return response.content?.confirm === true ? "confirm" : "decline";
  }
  return response.action;
}
