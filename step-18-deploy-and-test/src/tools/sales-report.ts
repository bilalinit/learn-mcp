import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createTenantEnvelope, type TenantContext } from "../auth/tenant";
import { inSpan } from "../observability/trace";
import { logTenantError } from "../db/redact";
import {
  createSalesReport,
  failSalesReport,
  getSalesReportForOrg,
} from "../db/reports";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";
import type { UserState } from "../do/user-state";
import {
  type SalesReportParams,
  type SalesReportStatusView,
  type SalesReportTenant,
  SALES_REPORT_APPROVAL_EVENT,
  SALES_REPORT_RUN_ID_REGEX,
  TERMINAL_SALES_REPORT_STATUSES,
  buildNextAction,
  shapeReportStatus,
} from "../workflows/report";
import {
  databaseToolError,
  enforceWriteRateLimit,
  executeForLiveTenantInPostgres,
  requireLiveAdminForTool,
  resolveLiveTenantForTool,
  toolError,
  type ToolErrorResult,
} from "./errors";

export interface StartSalesReportResult {
  companyId: string;
  companyName: string;
  runId: string;
  reportYear: number;
  status: "queued";
  currentStep: "queued";
  summary: string;
  nextAction: string;
}

export interface ApproveReportResult {
  companyId: string;
  companyName: string;
  runId: string;
  status: "approval_sent";
  approverUserId: string;
  summary: string;
  nextAction: string;
}

type ToolOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; result: ToolErrorResult };

/** Copy only the verified tenant fields into the Workflow params. */
export function toSalesReportTenant(tenant: TenantContext): SalesReportTenant {
  return {
    ...createTenantEnvelope(tenant),
    role: tenant.role,
    tier: tenant.tier,
    dbBindingName: tenant.dbBindingName,
  };
}

async function readWorkflowStatus(
  workflow: Workflow<SalesReportParams> | undefined,
  runId: string
): Promise<string | undefined> {
  if (!workflow) {
    return undefined;
  }
  try {
    const instance = await workflow.get(runId);
    const status = await instance.status();
    return status.status;
  } catch {
    // The engine may have already deleted the instance; the Neon row is the source of truth.
    return undefined;
  }
}

/**
 * Start a Workflow instance for the verified tenant, record the queued row in
 * Neon first, and return immediately with the run ID.
 */
export async function startSalesReportForCaller(input: {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  workflow: Workflow<SalesReportParams> | undefined;
  userState: DurableObjectNamespace<UserState> | undefined;
  tenant: TenantContext;
  reportYear: number;
  windowStart?: string;
  windowEnd?: string;
}): Promise<ToolOutcome<StartSalesReportResult>> {
  if (!input.workflow) {
    return {
      ok: false,
      result: toolError(
        "Sales report Workflow binding (SALES_REPORT_WORKFLOW) is not configured."
      ),
    };
  }

  const liveCheck = await resolveLiveTenantForTool(input.db, input.tenant);
  if (!liveCheck.ok) {
    return liveCheck;
  }
  const live = liveCheck.tenant;

  const rate = await enforceWriteRateLimit(input.userState, live);
  if (!rate.ok) {
    return rate;
  }

  const runId = `rpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;

  const created = await executeForLiveTenantInPostgres(
    input.db,
    input.bindings,
    live,
    "creating the sales report run",
    (client, verified) =>
      createSalesReport(client, verified, {
        runId,
        reportYear: input.reportYear,
        ...(input.windowStart ? { windowStart: input.windowStart } : {}),
        ...(input.windowEnd ? { windowEnd: input.windowEnd } : {}),
      })
  );
  if (!created.ok) {
    return created;
  }

  const params: SalesReportParams = {
    tenant: toSalesReportTenant(live),
    runId,
    reportYear: input.reportYear,
    ...(input.windowStart ? { windowStart: input.windowStart } : {}),
    ...(input.windowEnd ? { windowEnd: input.windowEnd } : {}),
  };

  try {
    const workflow = input.workflow;
    await inSpan("workflow.sales_report.start", params.tenant, () =>
      workflow.create({ id: runId, params })
    );
  } catch (error) {
    logTenantError("Failed to create sales report Workflow instance:", live, error);
    await executeForLiveTenantInPostgres(
      input.db,
      input.bindings,
      live,
      "marking the sales report as failed",
      (client, verified) =>
        failSalesReport(client, verified, {
          runId,
          reason:
            "The Workflow instance could not be created, so the report did not start.",
        })
    ).catch(() => {});
    return {
      ok: false,
      result: toolError(
        `Could not start the sales report Workflow (runId "${runId}"). Call get_report_status with runId "${runId}" before retrying, then start a new report.`
      ),
    };
  }

  const summary = `[${live.companyName}] Started the ${input.reportYear} sales report as run ${runId}. It runs in the background.`;
  const nextAction = `Call get_report_status with runId "${runId}" to check progress. A company admin approves it with approve_report when it is waiting for approval.`;

  return {
    ok: true,
    data: {
      companyId: live.orgId,
      companyName: live.companyName,
      runId,
      reportYear: input.reportYear,
      status: "queued",
      currentStep: "queued",
      summary,
      nextAction,
    },
  };
}

/**
 * Read one run's status strictly for the caller's company, combining the saved
 * Neon row with the Workflow engine's own status.
 */
export async function getSalesReportStatusForCaller(input: {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  workflow: Workflow<SalesReportParams> | undefined;
  tenant: TenantContext;
  runId: string;
}): Promise<ToolOutcome<SalesReportStatusView>> {
  const outcome = await executeForLiveTenantInPostgres(
    input.db,
    input.bindings,
    input.tenant,
    "reading the sales report status",
    (client, live) => getSalesReportForOrg(client, live, input.runId)
  );
  if (!outcome.ok) {
    return outcome;
  }
  if (!outcome.data) {
    // Same answer for missing and other-company runs, so a guessed runId reveals nothing.
    return {
      ok: false,
      result: toolError(
        `Report run "${input.runId}" was not found for your company "${outcome.tenant.companyName}". Check the runId, or start a new report with start_sales_report.`
      ),
    };
  }

  let row = outcome.data;
  const workflowStatus = await readWorkflowStatus(input.workflow, input.runId);

  // The Workflow engine can end (errored/terminated) while the Neon row is still
  // non-terminal, for example after a Worker crash. Persist the failure once and
  // return it, so the run never looks stuck forever.
  if (
    (workflowStatus === "errored" || workflowStatus === "terminated") &&
    !TERMINAL_SALES_REPORT_STATUSES.has(row.status)
  ) {
    try {
      const updated = await forRoutedTenant(input.bindings, outcome.tenant, async (client) => {
        await failSalesReport(client, outcome.tenant, {
          runId: input.runId,
          reason: `The Workflow instance ended as ${workflowStatus} before the report finished.`,
        });
        return getSalesReportForOrg(client, outcome.tenant, input.runId);
      });
      row = updated ?? row;
    } catch (error) {
      return {
        ok: false,
        result: databaseToolError(error, "recording the failed sales report"),
      };
    }
  }

  return {
    ok: true,
    data: shapeReportStatus({ row, workflowStatus }),
  };
}

/**
 * Approve a waiting run. Only a live company admin may approve, and the run must
 * belong to the caller's company and be waiting for approval.
 */
export async function approveSalesReportForCaller(input: {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  workflow: Workflow<SalesReportParams> | undefined;
  userState: DurableObjectNamespace<UserState> | undefined;
  tenant: TenantContext;
  runId: string;
}): Promise<ToolOutcome<ApproveReportResult>> {
  const adminCheck = await requireLiveAdminForTool(
    input.db,
    input.tenant,
    "approve_report"
  );
  if (!adminCheck.ok) {
    return adminCheck;
  }
  const live = adminCheck.tenant;

  if (!input.workflow) {
    return {
      ok: false,
      result: toolError(
        "Sales report Workflow binding (SALES_REPORT_WORKFLOW) is not configured."
      ),
    };
  }

  const rate = await enforceWriteRateLimit(input.userState, live);
  if (!rate.ok) {
    return rate;
  }

  let row;
  try {
    row = await forRoutedTenant(input.bindings, live, (client) =>
      getSalesReportForOrg(client, live, input.runId)
    );
  } catch (error) {
    return { ok: false, result: databaseToolError(error, "reading the sales report") };
  }

  if (!row) {
    return {
      ok: false,
      result: toolError(
        `Report run "${input.runId}" was not found for your company "${live.companyName}".`
      ),
    };
  }
  if (row.status !== "waiting_for_approval") {
    return {
      ok: false,
      result: toolError(
        `Report run "${input.runId}" is "${row.status}", not waiting for approval. ${buildNextAction(row)}`
      ),
    };
  }

  let instance: WorkflowInstance;
  let instanceStatus: InstanceStatus;
  try {
    instance = await input.workflow.get(input.runId);
    instanceStatus = await instance.status();
  } catch (error) {
    logTenantError("Failed to read the sales report Workflow status:", live, error);
    return {
      ok: false,
      result: toolError(
        `Could not read the Workflow status for run "${input.runId}". Call get_report_status with runId "${input.runId}" and try again.`
      ),
    };
  }

  if (instanceStatus.status === "errored" || instanceStatus.status === "terminated") {
    if (!TERMINAL_SALES_REPORT_STATUSES.has(row.status)) {
      try {
        await forRoutedTenant(input.bindings, live, (client) =>
          failSalesReport(client, live, {
            runId: input.runId,
            reason: `The Workflow instance ended as ${instanceStatus.status} before the report finished.`,
          })
        );
      } catch (error) {
        logTenantError("Failed to record the ended sales report run:", live, error);
      }
    }
    return {
      ok: false,
      result: toolError(
        `The Workflow for run "${input.runId}" ended as "${instanceStatus.status}", so there is nothing to approve. Start a new report with start_sales_report.`
      ),
    };
  }

  // A buffered event is only safe to send while the instance is waiting, or
  // while it is running after the Neon row already reached waiting_for_approval.
  const waitable =
    instanceStatus.status === "waiting" ||
    (instanceStatus.status === "running" &&
      row.status === "waiting_for_approval");
  if (!waitable) {
    return {
      ok: false,
      result: toolError(
        `The Workflow for run "${input.runId}" is "${instanceStatus.status}" and cannot accept approval right now. Call get_report_status with runId "${input.runId}" and approve once it is waiting for approval.`
      ),
    };
  }

  try {
    await instance.sendEvent({
      type: SALES_REPORT_APPROVAL_EVENT,
      payload: {
        approverUserId: live.userId,
        approvedAt: new Date().toISOString(),
        tenantEnvelope: createTenantEnvelope(live),
      },
    });
  } catch (error) {
    logTenantError("Failed to send the sales report approval event:", live, error);
    return {
      ok: false,
      result: toolError(
        `Could not deliver the approval to run "${input.runId}". The Workflow may no longer be waiting. Call get_report_status with runId "${input.runId}" to check its state.`
      ),
    };
  }

  return {
    ok: true,
    data: {
      companyId: live.orgId,
      companyName: live.companyName,
      runId: input.runId,
      status: "approval_sent",
      approverUserId: live.userId,
      summary: `[${live.companyName}] Approval sent for run ${input.runId}. The Workflow will publish the report after a final authority check.`,
      nextAction: `Call get_report_status with runId "${input.runId}" to confirm the report was published (or refused with a reason).`,
    },
  };
}

const statusSummarySchema = z.object({
  reportYear: z.number().int(),
  totals: z.object({
    orders: z.number().int().min(0),
    lineItems: z.number().int().min(0),
    revenue: z.number(),
    customers: z.number().int().min(0),
    products: z.number().int().min(0),
  }),
  byMonth: z.array(
    z.object({
      month: z.string(),
      orders: z.number().int().min(0),
      revenue: z.number(),
    })
  ),
  topProducts: z.array(
    z.object({
      sku: z.string(),
      name: z.string(),
      quantity: z.number().int().min(0),
      revenue: z.number(),
    })
  ),
  topCustomers: z.array(
    z.object({
      customerId: z.string(),
      name: z.string(),
      orders: z.number().int().min(0),
      revenue: z.number(),
    })
  ),
  productCount: z.number().int().min(0),
  customerCount: z.number().int().min(0),
});

/**
 * Register the three sales-report tools: start (write), status (read) and
 * approve (admin write). Every run is scoped to the verified tenant.
 */
export function registerSalesReportTools(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  workflow: Workflow<SalesReportParams> | undefined,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start Sales Report",
      description:
        "Starts a durable background year-end sales report Workflow for your verified company and returns a runId immediately (it returns before the report finishes). The report reads a year of orders, computes totals by month, product and customer, then waits for a manager's approval. Check it with get_report_status and approve it with approve_report. Consumes 1 write-tool quota call (limit 20/min).",
      inputSchema: z.strictObject({
        reportYear: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .describe("Calendar year to report on, for example 2026."),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        runId: z.string(),
        reportYear: z.number().int(),
        status: z.literal("queued"),
        currentStep: z.literal("queued"),
        summary: z.string(),
        nextAction: z.string(),
      }),
      scopeChallenge: requireScopes("tools:write"),
      annotations: {
        title: "Start Sales Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ reportYear }) => {
      const outcome = await startSalesReportForCaller({
        db,
        bindings,
        workflow,
        userState: userStateNamespace,
        tenant,
        reportYear,
      });
      if (!outcome.ok) {
        return outcome.result;
      }
      return {
        content: [{ type: "text", text: outcome.data.summary }],
        structuredContent: outcome.data,
      };
    }
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get Report Status",
      description:
        "Read-only status of one sales report run in your verified company. Returns the status, current step, any plain error or refusal reason with the next action, and a compact summary (totals, months, top products and customers) once it is ready or published. Returns no raw sales rows. Refuses run IDs that belong to another company.",
      inputSchema: z.strictObject({
        runId: z
          .string()
          .trim()
          .regex(
            SALES_REPORT_RUN_ID_REGEX,
            "runId must be the ID returned by start_sales_report."
          )
          .describe("The runId returned by start_sales_report."),
      }),
      outputSchema: z.object({
        runId: z.string(),
        status: z.enum([
          "queued",
          "running",
          "waiting_for_approval",
          "published",
          "refused",
          "failed",
          "timed_out",
          "cancelled",
        ]),
        currentStep: z.string(),
        workflowStatus: z.string().optional(),
        reportYear: z.number().int(),
        windowStart: z.string(),
        windowEnd: z.string(),
        progress: z.number().int().min(0).max(100),
        nextAction: z.string(),
        errorMessage: z.string().optional(),
        refusalReason: z.string().optional(),
        cancelReason: z.string().optional(),
        inputRequestKey: z.string().optional(),
        approvedByUserId: z.string().optional(),
        approvedAt: z.string().optional(),
        publishedAt: z.string().optional(),
        createdAt: z.string(),
        updatedAt: z.string(),
        summary: statusSummarySchema.optional(),
      }),
      scopeChallenge: requireScopes("tools:read"),
      annotations: {
        title: "Get Report Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ runId }) => {
      const outcome = await getSalesReportStatusForCaller({
        db,
        bindings,
        workflow,
        tenant,
        runId,
      });
      if (!outcome.ok) {
        return outcome.result;
      }
      const data = outcome.data;
      const text = `[${tenant.companyName}] Report ${data.runId} is ${data.status} (step: ${data.currentStep}). ${data.nextAction}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: data,
      };
    }
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve Report",
      description:
        "Sends a manager's approval event to a sales report run that is waiting for approval, so its Workflow can publish it. Admin-only (your live company role must be admin in D1), and the runId must belong to your verified company. The Workflow re-checks at publish time that you are still an admin and the starter is still a member; if not, the run ends as refused with a reason.",
      inputSchema: z.strictObject({
        runId: z
          .string()
          .trim()
          .regex(
            SALES_REPORT_RUN_ID_REGEX,
            "runId must be the ID returned by start_sales_report."
          )
          .describe("The runId of the report waiting for approval."),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        runId: z.string(),
        status: z.literal("approval_sent"),
        approverUserId: z.string(),
        summary: z.string(),
        nextAction: z.string(),
      }),
      scopeChallenge: requireScopes("tools:write", "tools:admin"),
      annotations: {
        title: "Approve Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ runId }) => {
      const outcome = await approveSalesReportForCaller({
        db,
        bindings,
        workflow,
        userState: userStateNamespace,
        tenant,
        runId,
      });
      if (!outcome.ok) {
        return outcome.result;
      }
      return {
        content: [{ type: "text", text: outcome.data.summary }],
        structuredContent: outcome.data,
      };
    }
  );
}
