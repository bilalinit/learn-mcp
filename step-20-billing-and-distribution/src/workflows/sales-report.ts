import {plans} from "../db/billing-plans";
import {lockedEntitlement} from "../db/subscriptions";
import {usageStub} from "../do/company-usage-helpers";
import {costMessage} from "../billing/enforce";
import { settleReportConfirmation } from "../billing/report-confirmation";
import { RenewalPending,verifyJobEntitlement, finishJob } from "../db/billing-jobs";
import type { DatabaseClient } from "../db/client";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
  type WorkflowStepContext,
  type WorkflowTimeoutDuration,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { type AuthEnv, lookupCompanyMemberStatus } from "../auth/auth";
import { logTenantError } from "../db/redact";
import { logBackgroundAudit } from "../security/audit";
import { inSpan, withTracing } from "../observability/trace";
import {
  failSalesReport,
  getSalesReportForOrg,
  markSalesReportRunning,
  publishSalesReport,
  readSalesPage,
  recordSalesReportApproval,
  refuseSalesReport,
  saveSalesReportCurrentStep,
  saveSalesReportSummary,
  timeoutSalesReport,
} from "../db/reports";
import { cancelSalesReport, saveInputRequest } from "../db/tasks";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";
import {
  SALES_REPORT_APPROVAL_EVENT,
  SALES_REPORT_APPROVAL_TIMEOUT,
  SALES_REPORT_CONFIRMATION_EVENT,
  SALES_REPORT_CONFIRMATION_TIMEOUT,
  SALES_REPORT_MAX_PAGES,
  SALES_REPORT_PAGE_SIZE,
  SALES_REPORT_STEPS,
  type ApprovalEventPayload,
  type SalesPageCursor,
  type SalesPagePartial,
  type SalesReportParams,
  type SalesReportStatus,
  type SalesReportTenant,
  SalesReportFailure,
  buildLargeReportInputRequest,
  confirmationMatchesRun,
  isLongReportWindow,
  isWorkflowTimeoutError,
  mergeSalesPageSummaries,
  parseApprovalEventPayload,
  parseConfirmationEventPayload,
  parseSalesReportParams,
  resolveSalesReportWindow,
  salesReportPageStep,
  toSafeReportFailure,
  trimSummaryForStorage,
} from "./report";

export const SALES_REPORT_WORKFLOW_NAME = "learn-mcp-step-20-sales-report";

export interface SalesReportRunOutcome {
  runId: string;
  status: SalesReportStatus;
  published: boolean;
  publishedAt?: string;
  refusalReason?: string;
}

export interface SalesReportPublishOutcome {
  runId: string;
  status: SalesReportStatus;
  published: boolean;
  publishedAt?: string;
  refusalReason?: string;
}

const ROUTED_BINDING = (env: AuthEnv): TenantDatabaseBindings => ({
  HYPERDRIVE: env.HYPERDRIVE,
  HYPERDRIVE_ENTERPRISE: env.HYPERDRIVE_ENTERPRISE,
});

export type PublishAuthority = { ok: true } | { ok: false; reason: string };

/**
 * Runtime authority re-check in D1 right before publishing: the approver must
 * still be an active admin AND the starter must still be an active member.
 */
export async function checkPublishAuthority(
  db: D1Database,
  input: {
    orgId: string;
    approverUserId: string;
    starterUserId: string;
    requestId: string;
  },
): Promise<PublishAuthority> {
  const approver = await lookupCompanyMemberStatus(db, input.approverUserId, input.orgId, input.requestId);
  if (approver.kind === "invalid_config") {
    throw new NonRetryableError(
      "Company membership data is misconfigured, so the report cannot be published safely.",
    );
  }
  if (approver.kind !== "active") {
    return {
      ok: false,
      reason: "Refused at publish time: the approving user is no longer a member of this company.",
    };
  }
  if (approver.tenant.role !== "admin") {
    return {
      ok: false,
      reason: `Refused at publish time: the approving user is no longer an admin of this company (current role: "${approver.tenant.role}").`,
    };
  }

  const starter = await lookupCompanyMemberStatus(db, input.starterUserId, input.orgId, input.requestId);
  if (starter.kind === "invalid_config") {
    throw new NonRetryableError(
      "Company membership data is misconfigured, so the report cannot be published safely.",
    );
  }
  if (starter.kind !== "active") {
    return {
      ok: false,
      reason:
        "Refused at publish time: the user who started this report is no longer a member of this company.",
    };
  }

  return { ok: true };
}

/**
 * The publish step: re-check authority, then either mark the run refused or
 * publish it. Both writes are keyed by (org_id, run_id), so a retry is safe.
 */
export async function runPublishStep(input: {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  tenant: SalesReportTenant;
  runId: string;
  approverUserId: string;
  starterUserId: string;
}): Promise<SalesReportPublishOutcome> {
  const authority = await checkPublishAuthority(input.db, {
    orgId: input.tenant.orgId,
    approverUserId: input.approverUserId,
    starterUserId: input.starterUserId,
    requestId: input.tenant.requestId,
  });

  if (!authority.ok) {
    logBackgroundAudit({
      orgId: input.tenant.orgId,
      userId: input.approverUserId,
      action: "sales_report_publish",
      outcome: "refused",
      reason: "publish_authority_refused",
      requestId: input.tenant.requestId,
    });
    return forRoutedTenant(input.bindings, input.tenant, async (client) => {
      await finishJob(
        client,
        { orgId: input.tenant.orgId, userId: input.starterUserId },
        "report",
        input.runId,
        "membership_revoked",
      );
      const refused = await refuseSalesReport(client, input.tenant, {
        runId: input.runId,
        reason: authority.reason,
      });
      if (refused) {
        return {
          runId: input.runId,
          status: "refused" as const,
          published: false,
          refusalReason: authority.reason,
        };
      }
      // A publish retry may find the row already published (or failed); report reality.
      const current = await getSalesReportForOrg(client, input.tenant, input.runId);
      return {
        runId: input.runId,
        status: current?.status ?? ("failed" as const),
        published: current?.status === "published",
        ...(current?.refusalReason ? { refusalReason: current.refusalReason } : {}),
      };
    });
  }

  const result = await forRoutedTenant(input.bindings, input.tenant, async (client) => {
    if (
      !(await verifyJobEntitlement(
        client,
        { orgId: input.tenant.orgId, userId: input.starterUserId },
        "report",
        input.runId,
      ))
    ) {
      const reason = "Report entitlement is no longer active.";
      await refuseSalesReport(client, input.tenant, { runId: input.runId, reason });
      const row = await getSalesReportForOrg(client, input.tenant, input.runId);
      return {
        runId: input.runId,
        status: row?.status ?? "refused",
        published: row?.status === "published",
        refusalReason: reason,
      };
    }
    const published = await publishSalesReport(client, input.tenant, {
      runId: input.runId,
      approverUserId: input.approverUserId,
    });
    if (published.published) {
      await finishJob(
        client,
        { orgId: input.tenant.orgId, userId: input.starterUserId },
        "report",
        input.runId,
      );
      // L3: background completion audit (refusals already logged above).
      logBackgroundAudit({
        orgId: input.tenant.orgId,
        userId: input.approverUserId,
        action: "sales_report_publish",
        outcome: "ok",
        requestId: input.tenant.requestId,
      });
      return {
        runId: input.runId,
        status: "published" as const,
        published: true,
        ...(published.publishedAt ? { publishedAt: published.publishedAt } : {}),
      };
    }
    // The row was no longer eligible (already refused, failed, or timed out).
    // Report its real status instead of pretending the run was refused now.
    const current = await getSalesReportForOrg(client, input.tenant, input.runId);
    return {
      runId: input.runId,
      status: current?.status ?? ("failed" as const),
      published: false,
      ...(current?.refusalReason ? { refusalReason: current.refusalReason } : {}),
    };
  });

  return result;
}

/**
 * After the user answers a large-report confirmation: re-check membership in
 * D1 (the user may have been removed while the task waited), then either let
 * the run continue or cancel it with a clear reason. Cancelling writes the
 * durable row, so the task maps to `cancelled` even if the Workflow stops.
 */
export async function resolveConfirmationOutcome(input: {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  tenant: SalesReportTenant;
  runId: string;
  decision: "confirm" | "decline" | "cancel";
}): Promise<{ action: "continue" } | { action: "cancelled"; reason: string }> {
  const lookup = await lookupCompanyMemberStatus(
    input.db,
    input.tenant.userId,
    input.tenant.orgId,
    input.tenant.requestId,
  );

  let reason = "";
  if (lookup.kind === "invalid_config") {
    reason = "Company membership data is misconfigured, so this report was cancelled.";
  } else if (lookup.kind !== "active") {
    reason =
      "The user who started this report is no longer a member of this company, so it was cancelled.";
  } else if (input.decision === "decline") {
    reason = "The user declined the large report.";
  } else if (input.decision === "cancel") {
    reason = "The user cancelled the large report.";
  }

  if (reason === "") {
    return { action: "continue" };
  }

  await forRoutedTenant(input.bindings, input.tenant, async (client) => {
    await finishJob(client, input.tenant, "report", input.runId, "cancelled");
    return cancelSalesReport(client, input.tenant, {
      runId: input.runId,
      reason,
    });
  });
  return { action: "cancelled", reason };
}

/**
 * Durable year-end sales report. Every DB read/write and side effect lives in a
 * named step whose result is saved, so a crash or redeploy resumes instead of
 * repeating work, and every write is an idempotent upsert keyed by
 * (org_id, runId) in Neon.
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<AuthEnv, SalesReportParams> {
  async run(
    event: Readonly<WorkflowEvent<SalesReportParams>>,
    step: WorkflowStep,
  ): Promise<SalesReportRunOutcome> {
    let params: SalesReportParams;
    try {
      params = parseSalesReportParams(event.payload);
    } catch (error) {
      throw new NonRetryableError(
        error instanceof Error ? error.message : "Invalid sales report Workflow params.",
      );
    }
    const runStep = async <T extends Rpc.Serializable<T>>(
      name: string,
      configOrWork: WorkflowStepConfig | (() => Promise<T>),
      work?: () => Promise<T>,
    ): Promise<T> => {
      const traceStep = <R,>(callback: () => Promise<R>) => (context: WorkflowStepContext) =>
        withTracing(this.ctx.tracing, () =>
          inSpan(
            "workflow.sales_report.step",
            params.tenant,
            callback,
            { step: name, attempt: context?.attempt },
            true,
          ),
        );
      const callback=typeof configOrWork==="function"?configOrWork:work;
      if(!callback)throw Error("Missing Workflow step");
      // Wait outside the database transaction. Each attempt rechecks membership and coverage.
      for(let attempt=0;attempt<=12;attempt++){
        const label=attempt?name+" renewal "+attempt:name;
        const guarded=traceStep(async()=>{
          try{return await callback()}
          catch(error){if(error instanceof RenewalPending)return {renewalPending:true} as const;throw error}
        });
        const result=typeof configOrWork==="function"?await step.do(label,guarded):await step.do(label,configOrWork,guarded);
        if(!result||typeof result!=="object"||!("renewalPending" in result))return result as T;
        if(attempt<12)await step.sleep(label+" wait","15 minutes");
      }
      throw new Error("Renewal verification still pending after three hours");
    };
    const waitForEvent = <T extends Rpc.Serializable<T>>(
      name: string,
      options: { type: string; timeout?: WorkflowTimeoutDuration | number },
    ) =>
      withTracing(this.ctx.tracing, () =>
        inSpan(
          "workflow.sales_report.wait",
          params.tenant,
          () => step.waitForEvent<T>(name, options),
          { step: name },
          true,
        ),
      );

    const bindings = ROUTED_BINDING(this.env);
    const checked = async <T>(work: (client: DatabaseClient) => Promise<T>): Promise<T> => {
      const t = params.tenant;
      const member = await lookupCompanyMemberStatus(this.env.DB, t.userId, t.orgId, t.requestId);
      if (
        member.kind === "invalid_config" ||
        (member.kind === "active" && member.tenant.dbBindingName !== t.dbBindingName)
      )
        throw new NonRetryableError("Report routing changed.");
      const result = await forRoutedTenant(bindings, t, async (client) => {
        if (member.kind !== "active" || !(await verifyJobEntitlement(client, t, "report", params.runId))) {
          await finishJob(client, t, "report", params.runId, "authorization_revoked");
          await cancelSalesReport(client, t, {
            runId: params.runId,
            reason: "Membership or subscription access ended.",
          });
          return { ok: false as const };
        }
        return { ok: true as const, value: await work(client) };
      });
      if (!result.ok) throw new NonRetryableError("Report access revoked.");
      return result.value;
    };
    const window = resolveSalesReportWindow(params);

    try {
      // 1. Mark the run running (idempotent upsert; terminal rows are never downgraded).
      await runStep("mark run running", async () =>
        checked((client) =>
          markSalesReportRunning(client, params.tenant, {
            runId: params.runId,
            reportYear: params.reportYear,
            windowStart: window.startDate,
            windowEnd: window.endDate,
          }),
        ),
      );

      // 2. A report over more than a year asks the user to confirm before it
      // reads anything. The answer arrives as a Workflow event from tasks/update.
      if (isLongReportWindow(window.startDate, window.endDate)) {
        const inputRequest = buildLargeReportInputRequest({
          windowStart: window.startDate,
          windowEnd: window.endDate,
        });
        const savedInput = await runStep("request large report confirmation", async () =>
          checked(async (client) => {
              const grant=await lockedEntitlement(client,params.tenant.orgId);
              const stub=usageStub(this.env as Env,params.tenant);
              const snapshot=await stub.snapshot({...grant,observed:Date.now(),scope:stub.id.toString()});
              inputRequest.request.params.message+=" "+costMessage("reports",plans[grant.plan].reports,snapshot.remaining.reports+1);
              return saveInputRequest(client, params.tenant, {
              runId: params.runId,
              key: inputRequest.key,
              request: inputRequest.request as unknown as Record<string, unknown>,
            });
            }),
        );
        if (savedInput === null) {
          throw new SalesReportFailure(
            "This report is no longer running, so it cannot ask for confirmation.",
          );
        }

        let decision: "confirm" | "decline" | "cancel";
        try {
          const confirmationEvent = await waitForEvent("wait for large report confirmation", {
            type: SALES_REPORT_CONFIRMATION_EVENT,
            timeout: SALES_REPORT_CONFIRMATION_TIMEOUT,
          });
          const confirmation = parseConfirmationEventPayload(confirmationEvent.payload);
          if (!confirmationMatchesRun(confirmation, params.tenant)) {
            throw new NonRetryableError(
              "The confirmation did not come from the user and company that started this report, so it was not applied.",
            );
          }
          decision = confirmation.decision;
        } catch (error) {
          if (!isWorkflowTimeoutError(error)) {
            throw error;
          }
          await runStep("mark large report confirmation timed out", async () => {
            await checked(async (client) => {
              await finishJob(client, params.tenant, "report", params.runId, "timeout");
              return timeoutSalesReport(client, params.tenant, {
                runId: params.runId,
                reason: `Confirmation was not received within ${SALES_REPORT_CONFIRMATION_TIMEOUT}.`,
              });
            });
            // L3: audit inside the step so replay cannot duplicate the line.
            logBackgroundAudit({
              orgId: params.tenant.orgId,
              userId: params.tenant.userId,
              action: "sales_report_confirmation",
              outcome: "refused",
              reason: "timeout",
              requestId: params.tenant.requestId,
            });
          });
          await runStep("release unanswered report", () =>
            settleReportConfirmation(bindings, params.tenant, params.runId, false),
          );
          return { runId: params.runId, status: "timed_out", published: false };
        }

        // Authority at run time: re-check D1 membership, then honor the answer.
        const confirmationOutcome = await runStep("resolve large report confirmation", async () =>
          resolveConfirmationOutcome({
            db: this.env.DB,
            bindings,
            tenant: params.tenant,
            runId: params.runId,
            decision,
          }),
        );
        const admitted = await runStep("settle report confirmation", () =>
          settleReportConfirmation(
            bindings,
            params.tenant,
            params.runId,
            confirmationOutcome.action === "continue",
          ),
        );
        if (!admitted) {
          return { runId: params.runId, status: "cancelled", published: false };
        }
      }

      // 3. Read the window's orders in deterministic, keyset-ordered pages.
      const pages: SalesPagePartial[] = [];
      let after: SalesPageCursor | undefined;
      let hasMore = true;
      for (let pageIndex = 1; pageIndex <= SALES_REPORT_MAX_PAGES; pageIndex += 1) {
        const page = await runStep(`read sales page ${pageIndex}`, async () =>
          checked(async (client) => {
            const partial = await readSalesPage(client, params.tenant, {
              reportYear: params.reportYear,
              limit: SALES_REPORT_PAGE_SIZE,
              windowStart: window.startDate,
              windowEnd: window.endDate,
              ...(after ? { after } : {}),
            });
            await saveSalesReportCurrentStep(client, params.tenant, {
              runId: params.runId,
              currentStep: salesReportPageStep(pageIndex),
            });
            return partial;
          }),
        );
        pages.push(page);
        if (page.orderCount < SALES_REPORT_PAGE_SIZE) {
          hasMore = false;
          break;
        }
        after = {
          orderDate: page.lastOrderDate as string,
          orderId: page.lastOrderId as string,
        };
      }
      if (hasMore) {
        // Exactly at the cap: one probe row decides whether there is more, so
        // exactly 5,000 orders still succeeds.
        const probe = await runStep(`check sales page ${SALES_REPORT_MAX_PAGES + 1}`, async () =>
          checked((client) =>
            readSalesPage(client, params.tenant, {
              reportYear: params.reportYear,
              limit: 1,
              windowStart: window.startDate,
              windowEnd: window.endDate,
              ...(after ? { after } : {}),
            }),
          ),
        );
        if (probe.orderCount > 0) {
          throw new SalesReportFailure(
            "This report has more orders than one run can process. Ask your administrator to raise the report limit, then start a new report.",
          );
        }
      }

      // 4. Compute and save the summary, then wait for a manager.
      const summary = await runStep("compute report summary", async () => {
        await checked((client) =>
          saveSalesReportCurrentStep(client, params.tenant, {
            runId: params.runId,
            currentStep: SALES_REPORT_STEPS.computeSummary,
          }),
        );
        return trimSummaryForStorage(mergeSalesPageSummaries(pages, params.reportYear));
      });
      const savedStatus = await runStep("save report for approval", async () =>
        checked((client) =>
          saveSalesReportSummary(client, params.tenant, {
            runId: params.runId,
            summary,
          }),
        ),
      );
      if (savedStatus === null) {
        throw new Error("The sales report row was not found while saving the summary.");
      }

      // 4. Wait for manager approval. A timeout ends the run cleanly as timed_out.
      let approval: ApprovalEventPayload;
      try {
        const approvalEvent = await waitForEvent<ApprovalEventPayload>("wait for manager approval", {
          type: SALES_REPORT_APPROVAL_EVENT,
          timeout: SALES_REPORT_APPROVAL_TIMEOUT,
        });
        try {
          approval = parseApprovalEventPayload(approvalEvent.payload);
        } catch {
          throw new NonRetryableError("The approval event was invalid, so the report was not published.");
        }
        if (approval.tenantEnvelope.orgId !== params.tenant.orgId) {
          throw new NonRetryableError(
            "The approval event did not match this report's company, so the report was not published.",
          );
        }
      } catch (error) {
        if (!isWorkflowTimeoutError(error)) {
          throw error;
        }
        await runStep("mark report timed out", async () => {
          await checked(async (client) => {
            await finishJob(client, params.tenant, "report", params.runId, "timeout");
            return timeoutSalesReport(client, params.tenant, {
              runId: params.runId,
              reason: `Approval was not received within ${SALES_REPORT_APPROVAL_TIMEOUT}.`,
            });
          });
          // L3: audit inside the step so replay cannot duplicate the line.
          logBackgroundAudit({
            orgId: params.tenant.orgId,
            userId: params.tenant.userId,
            action: "sales_report_approval",
            outcome: "refused",
            reason: "timeout",
            requestId: params.tenant.requestId,
          });
        });
        return { runId: params.runId, status: "timed_out", published: false };
      }

      await runStep(
        "record approval",
        {
          retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
          timeout: "30 seconds",
        },
        async () => {
          const auth = await checkPublishAuthority(this.env.DB, {
            ...params.tenant,
            starterUserId: params.tenant.userId,
            approverUserId: approval.approverUserId,
          });
          if (!auth.ok) throw new NonRetryableError(auth.reason);
          return checked((client) =>
            recordSalesReportApproval(client, params.tenant, {
              runId: params.runId,
              approverUserId: approval.approverUserId,
              approvedAt: approval.approvedAt,
            }),
          );
        },
      );

      // 5. Publish only after the D1 authority re-check passes.
      const publishOutcome = await runStep(
        "publish report",
        {
          retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
        },
        async () => {
          await checked((client) =>
            saveSalesReportCurrentStep(client, params.tenant, {
              runId: params.runId,
              currentStep: SALES_REPORT_STEPS.publishing,
            }),
          );
          return runPublishStep({
            db: this.env.DB,
            bindings,
            tenant: params.tenant,
            runId: params.runId,
            approverUserId: approval.approverUserId,
            starterUserId: params.tenant.userId,
          });
        },
      );

      return {
        runId: params.runId,
        status: publishOutcome.status,
        published: publishOutcome.published,
        ...(publishOutcome.publishedAt ? { publishedAt: publishOutcome.publishedAt } : {}),
        ...(publishOutcome.refusalReason ? { refusalReason: publishOutcome.refusalReason } : {}),
      };
    } catch (error) {
      const safeReason = toSafeReportFailure(error);
      logTenantError(
        "Sales report Workflow failed:",
        {
          orgId: params.tenant.orgId,
          userId: params.tenant.userId,
          requestId: params.tenant.requestId,
          tier: params.tenant.tier,
        },
        error,
      );
      await runStep("mark report failed", { retries: { limit: 2, delay: "2 seconds" } }, async () =>
        forRoutedTenant(bindings, params.tenant, async (client) => {
          await finishJob(client, params.tenant, "report", params.runId, "workflow_failed");
          return failSalesReport(client, params.tenant, {
            runId: params.runId,
            reason: safeReason,
          });
        }),
      ).catch((markError: unknown) => {
        logTenantError(
          "Failed to mark sales report failed:",
          {
            orgId: params.tenant.orgId,
            userId: params.tenant.userId,
            requestId: params.tenant.requestId,
          },
          markError,
        );
      });
      if (isLongReportWindow(window.startDate, window.endDate)) {
        await runStep("reconcile interrupted confirmation", () =>
          settleReportConfirmation(bindings, params.tenant, params.runId, false),
        ).catch(() => logTenantError("Report reconciliation pending", params.tenant, error));
      }
      throw error instanceof NonRetryableError ? error : new NonRetryableError(safeReason);
    }
  }
}
