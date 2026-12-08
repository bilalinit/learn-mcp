import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { type AuthEnv, lookupCompanyMemberStatus } from "../auth/auth";
import { logTenantError } from "../db/redact";
import {
  failSalesReport,
  getSalesReportForOrg,
  markSalesReportRunning,
  publishSalesReport,
  readSalesPage,
  recordSalesReportApproval,
  refuseSalesReport,
  saveSalesReportSummary,
  timeoutSalesReport,
} from "../db/reports";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";
import {
  SALES_REPORT_APPROVAL_EVENT,
  SALES_REPORT_APPROVAL_TIMEOUT,
  SALES_REPORT_MAX_PAGES,
  SALES_REPORT_PAGE_SIZE,
  type ApprovalEventPayload,
  type SalesPageCursor,
  type SalesPagePartial,
  type SalesReportParams,
  type SalesReportStatus,
  type SalesReportTenant,
  SalesReportFailure,
  isWorkflowTimeoutError,
  mergeSalesPageSummaries,
  parseApprovalEventPayload,
  parseSalesReportParams,
  toSafeReportFailure,
  trimSummaryForStorage,
} from "./report";

export const SALES_REPORT_WORKFLOW_NAME = "learn-mcp-step-13-sales-report";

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

export type PublishAuthority =
  | { ok: true }
  | { ok: false; reason: string };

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
  }
): Promise<PublishAuthority> {
  const approver = await lookupCompanyMemberStatus(
    db,
    input.approverUserId,
    input.orgId,
    input.requestId
  );
  if (approver.kind === "invalid_config") {
    throw new NonRetryableError(
      "Company membership data is misconfigured, so the report cannot be published safely."
    );
  }
  if (approver.kind !== "active") {
    return {
      ok: false,
      reason:
        "Refused at publish time: the approving user is no longer a member of this company.",
    };
  }
  if (approver.tenant.role !== "admin") {
    return {
      ok: false,
      reason: `Refused at publish time: the approving user is no longer an admin of this company (current role: "${approver.tenant.role}").`,
    };
  }

  const starter = await lookupCompanyMemberStatus(
    db,
    input.starterUserId,
    input.orgId,
    input.requestId
  );
  if (starter.kind === "invalid_config") {
    throw new NonRetryableError(
      "Company membership data is misconfigured, so the report cannot be published safely."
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
    return forRoutedTenant(input.bindings, input.tenant, async (client) => {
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
    const published = await publishSalesReport(client, input.tenant, {
      runId: input.runId,
      approverUserId: input.approverUserId,
    });
    if (published.published) {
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
 * Durable year-end sales report. Every DB read/write and side effect lives in a
 * named step whose result is saved, so a crash or redeploy resumes instead of
 * repeating work, and every write is an idempotent upsert keyed by
 * (org_id, runId) in Neon.
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  AuthEnv,
  SalesReportParams
> {
  async run(
    event: Readonly<WorkflowEvent<SalesReportParams>>,
    step: WorkflowStep
  ): Promise<SalesReportRunOutcome> {
    let params: SalesReportParams;
    try {
      params = parseSalesReportParams(event.payload);
    } catch (error) {
      throw new NonRetryableError(
        error instanceof Error
          ? error.message
          : "Invalid sales report Workflow params."
      );
    }
    const bindings = ROUTED_BINDING(this.env);

    try {
      // 1. Mark the run running (idempotent upsert; terminal rows are never downgraded).
      await step.do("mark run running", async () =>
        forRoutedTenant(bindings, params.tenant, (client) =>
          markSalesReportRunning(client, params.tenant, {
            runId: params.runId,
            reportYear: params.reportYear,
          })
        )
      );

      // 2. Read a year of orders in deterministic, keyset-ordered pages.
      const pages: SalesPagePartial[] = [];
      let after: SalesPageCursor | undefined;
      let hasMore = true;
      for (let pageIndex = 1; pageIndex <= SALES_REPORT_MAX_PAGES; pageIndex += 1) {
        const page = await step.do(`read sales page ${pageIndex}`, async () =>
          forRoutedTenant(bindings, params.tenant, (client) =>
            readSalesPage(client, params.tenant, {
              reportYear: params.reportYear,
              limit: SALES_REPORT_PAGE_SIZE,
              ...(after ? { after } : {}),
            })
          )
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
        const probe = await step.do(`check sales page ${SALES_REPORT_MAX_PAGES + 1}`, async () =>
          forRoutedTenant(bindings, params.tenant, (client) =>
            readSalesPage(client, params.tenant, {
              reportYear: params.reportYear,
              limit: 1,
              ...(after ? { after } : {}),
            })
          )
        );
        if (probe.orderCount > 0) {
          throw new SalesReportFailure(
            "This report has more orders than one run can process. Ask your administrator to raise the report limit, then start a new report."
          );
        }
      }

      // 3. Compute and save the summary, then wait for a manager.
      const summary = await step.do("compute report summary", async () =>
        trimSummaryForStorage(
          mergeSalesPageSummaries(pages, params.reportYear)
        )
      );
      const savedStatus = await step.do("save report for approval", async () =>
        forRoutedTenant(bindings, params.tenant, (client) =>
          saveSalesReportSummary(client, params.tenant, {
            runId: params.runId,
            summary,
          })
        )
      );
      if (savedStatus === null) {
        throw new Error(
          "The sales report row was not found while saving the summary."
        );
      }

      // 4. Wait for manager approval. A timeout ends the run cleanly as timed_out.
      let approval: ApprovalEventPayload;
      try {
        const approvalEvent = await step.waitForEvent<ApprovalEventPayload>(
          "wait for manager approval",
          {
            type: SALES_REPORT_APPROVAL_EVENT,
            timeout: SALES_REPORT_APPROVAL_TIMEOUT,
          }
        );
        try {
          approval = parseApprovalEventPayload(approvalEvent.payload);
        } catch {
          throw new NonRetryableError(
            "The approval event was invalid, so the report was not published."
          );
        }
        if (approval.tenantEnvelope.orgId !== params.tenant.orgId) {
          throw new NonRetryableError(
            "The approval event did not match this report's company, so the report was not published."
          );
        }
      } catch (error) {
        if (!isWorkflowTimeoutError(error)) {
          throw error;
        }
        await step.do("mark report timed out", async () =>
          forRoutedTenant(bindings, params.tenant, (client) =>
            timeoutSalesReport(client, params.tenant, {
              runId: params.runId,
              reason: `Approval was not received within ${SALES_REPORT_APPROVAL_TIMEOUT}.`,
            })
          )
        );
        return { runId: params.runId, status: "timed_out", published: false };
      }

      await step.do(
        "record approval",
        {
          retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
          timeout: "30 seconds",
        },
        async () =>
          forRoutedTenant(bindings, params.tenant, (client) =>
            recordSalesReportApproval(client, params.tenant, {
              runId: params.runId,
              approverUserId: approval.approverUserId,
              approvedAt: approval.approvedAt,
            })
          )
      );

      // 5. Publish only after the D1 authority re-check passes.
      const publishOutcome = await step.do(
        "publish report",
        {
          retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
        },
        async () =>
          runPublishStep({
            db: this.env.DB,
            bindings,
            tenant: params.tenant,
            runId: params.runId,
            approverUserId: approval.approverUserId,
            starterUserId: params.tenant.userId,
          })
      );

      return {
        runId: params.runId,
        status: publishOutcome.status,
        published: publishOutcome.published,
        ...(publishOutcome.publishedAt
          ? { publishedAt: publishOutcome.publishedAt }
          : {}),
        ...(publishOutcome.refusalReason
          ? { refusalReason: publishOutcome.refusalReason }
          : {}),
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
        error
      );
      await step
        .do(
          "mark report failed",
          { retries: { limit: 2, delay: "2 seconds" } },
          async () =>
            forRoutedTenant(bindings, params.tenant, (client) =>
              failSalesReport(client, params.tenant, {
                runId: params.runId,
                reason: safeReason,
              })
            )
        )
        .catch((markError: unknown) => {
          logTenantError(
            "Failed to mark sales report failed:",
            {
              orgId: params.tenant.orgId,
              userId: params.tenant.userId,
              requestId: params.tenant.requestId,
            },
            markError
          );
        });
      throw error instanceof NonRetryableError
        ? error
        : new NonRetryableError(safeReason);
    }
  }
}
