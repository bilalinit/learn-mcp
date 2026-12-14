import { recordJobEvidence } from "../billing/mutations";
import {confirmationTokenInputField,confirmTextInputField} from "../security/confirmations";
import { lookupCompanyMemberContext } from "../auth/auth";
import { acceptJob, recordDispatch, verifyJobEntitlement, finishJob } from "../db/billing-jobs";
import { jobReceipt, acceptedJob, abandonPendingJob, uncertainWrite } from "../billing/enforce";
import { registerBilledTool } from "../billing/register";
import { TASK_STATUS_RESOURCE_URI } from "../widgets/resources";
import { dashboardMonth } from "../widgets/dashboard-schema";
import { shiftMonth } from "../db/sales-insights";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { getCompanySettingsForTenant } from "../db/settings";
import { z } from "zod";
import { createTenantEnvelope, type TenantContext } from "../auth/tenant";
import { inSpan } from "../observability/trace";
import { logTenantError } from "../db/redact";
import {
  createSalesReport,
  refuseSalesReport,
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
  addReportDays,
  buildNextAction,
  isLongReportWindow,
  resolveSalesReportWindow,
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

export function reportStartMessage(input: {
  companyName: string;
  runId: string;
  reportYear: number;
  windowStart?: string;
  windowEnd?: string;
  requestedByYear?: boolean;
}): string {
  if (input.requestedByYear || !input.windowStart) {
    return `[${input.companyName}] Started the ${input.reportYear} sales report as run ${input.runId}. It runs in the background.`;
  }

  const { startDate, endDate } = resolveSalesReportWindow(input);
  // Workflow windows exclude endDate. Show the last day the user selected.
  const lastDay = addReportDays(endDate, -1);
  const dates = startDate === lastDay ? startDate : `${startDate} through ${lastDay}`;
  return `[${input.companyName}] Started the sales report for ${dates} as run ${input.runId}. It runs in the background.`;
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
  requestedByYear?: boolean;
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

  const window = resolveSalesReportWindow(input);
  const pending = isLongReportWindow(window.startDate,window.endDate);
  const created = await executeForLiveTenantInPostgres(
    input.db,
    input.bindings,
    live,
    "creating the sales report run",
    async (client, verified) => {
      await createSalesReport(client, verified, {
        runId,
        reportYear: input.reportYear,
        ...(input.windowStart ? { windowStart: input.windowStart } : {}),
        ...(input.windowEnd ? { windowEnd: input.windowEnd } : {}),
      });
      await acceptJob(client,verified,"report",runId,jobReceipt());
      await recordJobEvidence(client, runId, pending);
    }
  );
  if (!created.ok) {
    return created;
  }

  acceptedJob(pending);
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
    const stopped = await executeForLiveTenantInPostgres(
      input.db,
      input.bindings,
      live,
      "marking the sales report as failed",
      async (client, verified) => {
        await recordDispatch(client,verified,"report",runId,"uncertain");
        await finishJob(client,verified,"report",runId,"dispatch_uncertain");
        return failSalesReport(client, verified, {
          runId,
          reason:
            "The Workflow instance could not be created, so the report did not start.",
        });
      }
    ).catch(() => {});
    if (pending && stopped?.ok) abandonPendingJob();
    return {
      ok: false,
      result: toolError(
        `Could not start the sales report Workflow (runId "${runId}"). Call get_report_status with runId "${runId}" before retrying, then start a new report.`
      ),
    };
  }

  await forRoutedTenant(input.bindings,live,c=>recordDispatch(c,live,"report",runId,"sent")).catch(()=>{});
  const summary = reportStartMessage({
    companyName: live.companyName,
    runId,
    reportYear: input.reportYear,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    requestedByYear: input.requestedByYear,
  });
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
  runId?: string;
  month?: string;
}): Promise<ToolOutcome<SalesReportStatusView & { currency: string }>> {
  const { runId, month } = input;
  if ((!runId && !month) || (runId && month)) {
    return { ok: false, result: toolError("Provide exactly one of runId or month (YYYY-MM).") };
  }
  const lookup = runId ?? { windowStart: month + "-01", windowEnd: shiftMonth(month!, 1) + "-01" };
  const outcome = await executeForLiveTenantInPostgres(
    input.db,
    input.bindings,
    input.tenant,
    "reading the sales report status",
    async (client, live) => {
      const row = await getSalesReportForOrg(client, live, lookup);
      if (!row) return null;
      const { currency } = await getCompanySettingsForTenant(client, live);
      return { row, currency };
    }
  );
  if (!outcome.ok) {
    return outcome;
  }
  if (!outcome.data) {
    // Same answer for missing and other-company runs, so a guessed runId reveals nothing.
    return {
      ok: false,
      result: toolError(
        "No matching report was found for your company. Check the run ID or the exact report month."
      ),
    };
  }

  let { row } = outcome.data;
  const workflowStatus = await readWorkflowStatus(input.workflow, row.runId);

  // The Workflow engine can end (errored/terminated) while the Neon row is still
  // non-terminal, for example after a Worker crash. Persist the failure once and
  // return it, so the run never looks stuck forever.
  if (
    (workflowStatus === "errored" || workflowStatus === "terminated") &&
    !TERMINAL_SALES_REPORT_STATUSES.has(row.status)
  ) {
    try {
      const updated = await forRoutedTenant(input.bindings, outcome.tenant, async (client) => {
        await finishJob(client,{orgId:outcome.tenant.orgId,userId:row.starterUserId},"report",row.runId,"workflow_ended");
        await failSalesReport(client, outcome.tenant, {
          runId: row.runId,
          reason: `The Workflow instance ended as ${workflowStatus} before the report finished.`,
        });
        return getSalesReportForOrg(client, outcome.tenant, row.runId);
      });
      row = updated ?? row;
    } catch (error) {
      return {
        ok: false,
        result: databaseToolError(error, "recording the failed sales report"),
      };
    }
  }

  const data = shapeReportStatus({ row, workflowStatus });
  if (row.status !== "published" && outcome.tenant.role !== "admin") delete data.summary;
  return { ok: true, data: { ...data, currency: outcome.data.currency } };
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
        const actor={orgId:live.orgId,userId:row.starterUserId};
        await forRoutedTenant(input.bindings, live, async (client) => {
          await finishJob(client,actor,"report",input.runId,"workflow_ended");
          return failSalesReport(client, live, {
            runId: input.runId,
            reason: `The Workflow instance ended as ${instanceStatus.status} before the report finished.`,
          });
        });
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

  const starter={orgId:live.orgId,userId:row.starterUserId};
  const requester=await lookupCompanyMemberContext(input.db,starter.userId,live.orgId,live.requestId);
  const eligible=await forRoutedTenant(input.bindings,live,async c=>{
    if(requester && requester.dbBindingName===live.dbBindingName &&
       await verifyJobEntitlement(c,starter,"report",input.runId)) return true;
    await finishJob(c,starter,"report",input.runId,"authorization_revoked");
    await refuseSalesReport(c,live,{runId:input.runId,reason:"Membership or subscription access ended."});
    return false;
  });
  if(!eligible) return {ok:false,result:toolError("Report entitlement is no longer active.","forbidden")};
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
    uncertainWrite();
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

// Keep a single object schema for MCP clients that cannot render unions.
export const startReportOutput = z.strictObject({
  summary: z.string().min(1),
  confirmationRequired: z.literal(true).optional(),
  confirmationToken: z.string().min(1).optional(),
  companyId: z.string().min(1).optional(),
  companyName: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  reportYear: z.int().min(2000).max(2100).optional(),
  status: z.literal("queued").optional(),
  currentStep: z.literal("queued").optional(),
  nextAction: z.string().min(1).optional(),
}).refine(({confirmationRequired, confirmationToken, summary, ...queued}) => {
  if (confirmationRequired) return !!confirmationToken && Object.keys(queued).length === 0;
  return !confirmationToken && !!queued.companyId && !!queued.companyName && !!queued.runId &&
    !!queued.reportYear && !!queued.status && !!queued.currentStep && !!queued.nextAction;
}, "Expected a confirmation or a complete queued report");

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
  registerBilledTool(server, "start_sales_report", "report",
    {
      title: "Start Sales Report",
      description:
        "Starts a durable background year-end sales report Workflow for your verified company and returns a runId immediately (it returns before the report finishes). The report reads a year of orders, computes totals by month, product and customer, then waits for a manager's approval. Check it with get_report_status and approve it with approve_report. Consumes 1 write-tool quota call (limit 20/min).",
      inputSchema: z.strictObject({
        confirmationToken: confirmationTokenInputField, confirmText: confirmTextInputField,
        reportYear: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .describe("Calendar year to report on, for example 2026."),
      }),
      outputSchema: startReportOutput,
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

  const reportWidget = registerBilledTool(server, "get_report_status", "call",
    {
      title: "Get Report Status",
      description:
        "Read report status from Neon and the Workflow. Find the latest exact monthly report with month (YYYY-MM), or read a specific report with runId. A published report includes totals and top products and customers. Use this tool for status and reading published results.",
      inputSchema: z.strictObject({
        runId: z
          .string()
          .trim()
          .regex(
            SALES_REPORT_RUN_ID_REGEX,
            "runId must be the ID returned by start_sales_report."
          )
          .optional().describe("The runId returned when starting a sales report."),
        month: dashboardMonth.optional().describe("Exact monthly report window, instead of runId."),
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
        currency: z.string().regex(/^[A-Z]{3}$/),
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
      _meta: { ui: { resourceUri: TASK_STATUS_RESOURCE_URI } },
      annotations: {
        title: "Get Report Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ runId, month }) => {
      const outcome = await getSalesReportStatusForCaller({
        db,
        bindings,
        workflow,
        tenant,
        runId,
        month,
      });
      if (!outcome.ok) {
        return outcome.result;
      }
      const data = outcome.data;
      const totals = data.status === "published" ? data.summary?.totals : undefined;
      const summary = totals
        ? ` Published totals: ${totals.orders} orders and ${data.currency} ${totals.revenue.toFixed(2)} revenue.`
        : "";
      const text = `Report ${data.runId} is ${data.status} (step: ${data.currentStep}). ${data.nextAction}${summary}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: data,
      };
    }, true
  );

  reportWidget.update({ scopeChallenge: requireScopes("tools:read") });

  registerBilledTool(server, "approve_report", "call",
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
