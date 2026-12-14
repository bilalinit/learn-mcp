import {confirmationTokenInputField,confirmTextInputField} from "../security/confirmations";
import { registerBilledTool } from "../billing/register";
import { CallToolResult, McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import type { UserState } from "../do/user-state";
import {
  type StartSalesReportResult,
  startSalesReportForCaller,
} from "../tools/sales-report";
import { type ToolErrorResult, toolError } from "../tools/errors";
import { TASK_STATUS_RESOURCE_URI } from "../widgets/resources";
import type { SalesReportParams } from "../workflows/report";
import {
  REPORT_DATE_REGEX,
  addReportDays,
  isLongReportWindow,
  parseReportDate,
  salesReportWindow,
  windowSpanDays,
} from "../workflows/report";
import {
  TASK_POLL_INTERVAL_MS,
  TASK_TTL_MS,
  TASKS_EXTENSION_ID,
  type CreateTaskResult,
} from "./protocol";

export interface GenerateSalesReportArgs {
  reportYear?: number;
  startDate?: string;
  endDate?: string;
}

export interface GenerateReportRequest {
  reportYear: number;
  windowStart: string;
  windowEnd: string;
  days: number;
}

/**
 * Validate the two accepted input forms: a plain year, or an inclusive
 * startDate/endDate range (stored as an exclusive window end).
 */
export function resolveGenerateReportRequest(
  args: GenerateSalesReportArgs,
  options?: { supportsTasks?: boolean }
): { ok: true; request: GenerateReportRequest } | { ok: false; message: string } {
  const hasYear = args.reportYear !== undefined;
  const hasStart = args.startDate !== undefined;
  const hasEnd = args.endDate !== undefined;

  if (hasYear && (hasStart || hasEnd)) {
    return {
      ok: false,
      message:
        "Provide either reportYear or startDate and endDate, not both.",
    };
  }
  if (!hasYear && hasStart !== hasEnd) {
    return {
      ok: false,
      message: "startDate and endDate must be provided together.",
    };
  }
  if (!hasYear && !hasStart) {
    return {
      ok: false,
      message:
        "Provide reportYear, or startDate and endDate for a custom window.",
    };
  }

  if (hasYear) {
    const year = args.reportYear as number;
    const { startDate, endDate } = salesReportWindow(year);
    return {
      ok: true,
      request: {
        reportYear: year,
        windowStart: startDate,
        windowEnd: endDate,
        days: windowSpanDays(startDate, endDate),
      },
    };
  }

  const startDate = args.startDate as string;
  const endDateInclusive = args.endDate as string;
  const start = parseReportDate(startDate);
  const end = parseReportDate(endDateInclusive);
  if (!start || !end) {
    return {
      ok: false,
      message: "startDate and endDate must be real YYYY-MM-DD dates.",
    };
  }
  if (end.getTime() < start.getTime()) {
    return {
      ok: false,
      message: "endDate must be on or after startDate.",
    };
  }
  const reportYear = Number(endDateInclusive.slice(0, 4));
  if (reportYear < 2000 || reportYear > 2100) {
    return {
      ok: false,
      message: "The end date's year must be between 2000 and 2100.",
    };
  }
  const windowEnd = addReportDays(endDateInclusive, 1);
  const days = windowSpanDays(startDate, windowEnd);

  // A client without Tasks has no input_required round-trip, so it cannot
  // confirm a long report: refuse early with a recoverable error instead.
  if (options?.supportsTasks === false && isLongReportWindow(startDate, windowEnd)) {
    return {
      ok: false,
      message:
        "This report covers more than a year of orders, which needs a confirmation this client cannot show. Use a window of one year or less (for example a single reportYear), or connect from a client that supports the MCP Tasks extension.",
    };
  }

  return {
    ok: true,
    request: {
      reportYear,
      windowStart: startDate,
      windowEnd,
      days,
    },
  };
}

/**
 * True when the request declared the Tasks extension in its per-request
 * client capabilities (2026-07-28 `_meta` envelope). Never return a task to a
 * client that did not declare support.
 */
export function clientSupportsTasks(ctx: {
  mcpReq?: {
    _meta?: Record<string, unknown>;
    envelope?: Record<string, unknown>;
  };
}): boolean {
  for (const meta of [ctx.mcpReq?.envelope, ctx.mcpReq?._meta]) {
    if (!meta) {
      continue;
    }
    const capabilities = meta[
      "io.modelcontextprotocol/clientCapabilities"
    ] as
      | { extensions?: Record<string, unknown> }
      | undefined;
    if (
      capabilities?.extensions &&
      Object.prototype.hasOwnProperty.call(
        capabilities.extensions,
        TASKS_EXTENSION_ID
      )
    ) {
      return true;
    }
  }
  return false;
}

export type GenerateSalesReportOutcome =
  | {
      kind: "task";
      task: CreateTaskResult & {
        content: CallToolResult["content"];
        structuredContent: Record<string, unknown>;
      };
    }
  | { kind: "fallback"; result: StartSalesReportResult }
  | { kind: "error"; error: ToolErrorResult };

/**
 * Start the same durable Workflow as start_sales_report and, for a
 * Tasks-capable client, hand back a task handle (taskId = Workflow run ID)
 * instead of the run summary. Clients without Tasks get the Step 13 result.
 */
export async function generateSalesReportForCaller(input: {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  workflow: Workflow<SalesReportParams> | undefined;
  userState: DurableObjectNamespace<UserState> | undefined;
  tenant: TenantContext;
  args: GenerateSalesReportArgs;
  supportsTasks: boolean;
}): Promise<GenerateSalesReportOutcome> {
  const resolved = resolveGenerateReportRequest(input.args, {
    supportsTasks: input.supportsTasks,
  });
  if (!resolved.ok) {
    return { kind: "error", error: toolError(resolved.message) };
  }

  const started = await startSalesReportForCaller({
    db: input.db,
    bindings: input.bindings,
    workflow: input.workflow,
    userState: input.userState,
    tenant: input.tenant,
    requestedByYear: input.args.reportYear !== undefined,
    reportYear: resolved.request.reportYear,
    windowStart: resolved.request.windowStart,
    windowEnd: resolved.request.windowEnd,
  });
  if (!started.ok) {
    return { kind: "error", error: started.result };
  }

  if (!input.supportsTasks) {
    return { kind: "fallback", result: started.data };
  }

  const now = new Date().toISOString();
  return {
    kind: "task",
    task: {
      resultType: "task",
      taskId: started.data.runId,
      status: "working",
      statusMessage: "queued",
      createdAt: now,
      lastUpdatedAt: now,
      ttlMs: TASK_TTL_MS,
      pollIntervalMs: TASK_POLL_INTERVAL_MS,
      content: [{ type: "text", text: started.data.summary }],
      // The TaskStatus widget reads the handle from here.
      structuredContent: {
        taskId: started.data.runId,
        status: "working",
        statusMessage: "queued",
        createdAt: now,
        lastUpdatedAt: now,
        ttlMs: TASK_TTL_MS,
        pollIntervalMs: TASK_POLL_INTERVAL_MS,
      },
    },
  };
}

const reportDateSchema = z
  .string()
  .trim()
  .regex(REPORT_DATE_REGEX, "Expected YYYY-MM-DD date.");

/**
 * Register `generate_sales_report`: the Tasks-facing start tool, linked to the
 * TaskStatus widget, with the Step 13 tools kept as the fallback.
 */
export function registerGenerateSalesReportTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  workflow: Workflow<SalesReportParams> | undefined,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
): void {
  const registered = registerBilledTool(server, "generate_sales_report", "report",
    {
      title: "Generate Sales Report",
      description:
        "Starts a durable sales report for your verified company and returns an MCP task handle immediately when the client supports the Tasks extension; otherwise it returns the runId exactly like start_sales_report. Pass reportYear, or startDate and endDate for a custom window. A window longer than a year asks the user to confirm before any orders are read. Follow the task with tasks/get, cancel it with tasks/cancel, or use get_report_status as a fallback. A manager must approve the finished report with approve_report before it publishes.",
      inputSchema: z.strictObject({
        confirmationToken:confirmationTokenInputField,confirmText:confirmTextInputField,
        reportYear: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .optional()
          .describe("Calendar year to report on, for example 2026."),
        startDate: reportDateSchema
          .optional()
          .describe(
            "Optional inclusive first order date (YYYY-MM-DD). Requires endDate; cannot be combined with reportYear."
          ),
        endDate: reportDateSchema
          .optional()
          .describe(
            "Optional inclusive last order date (YYYY-MM-DD). Requires startDate; cannot be combined with reportYear."
          ),
      }),
      // Accepts both result shapes: the task handle, or the Step 13 start summary
      // for clients without Tasks support.
      outputSchema: z.object({
        confirmationRequired:z.boolean().optional(),confirmationToken:z.string().optional(),
        resultType: z.string().optional(),
        taskId: z.string().optional(),
        status: z.string().optional(),
        statusMessage: z.string().optional(),
        createdAt: z.string().optional(),
        lastUpdatedAt: z.string().optional(),
        ttlMs: z.number().optional(),
        pollIntervalMs: z.number().optional(),
        companyId: z.string().optional(),
        companyName: z.string().optional(),
        runId: z.string().optional(),
        reportYear: z.number().optional(),
        currentStep: z.string().optional(),
        summary: z.string().optional(),
        nextAction: z.string().optional(),
      }),
      annotations: {
        title: "Generate Sales Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_RESOURCE_URI,
        },
      },
    },
    async (args, ctx) => {
      const outcome = await generateSalesReportForCaller({
        db,
        bindings,
        workflow,
        userState: userStateNamespace,
        tenant,
        args,
        supportsTasks: clientSupportsTasks(ctx),
      });
      if (outcome.kind === "error") {
        return outcome.error;
      }
      if (outcome.kind === "task") {
        return outcome.task as unknown as CallToolResult;
      }
      return {
        content: [{ type: "text", text: outcome.result.summary }],
        structuredContent: outcome.result,
      };
    }, true
  );
  // Step 20: `registerAppTool`'s config type has no `scopeChallenge` field,
  // so attach the per-tool scope via the typed `RegisteredTool.update` API.
  registered.update({ scopeChallenge: requireScopes("tools:write") });
}
