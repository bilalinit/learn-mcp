import {signedTransition} from "./helpers/signed-transition";
import {paidFixture,clearBilling,reportFixture,billedReport} from "./helpers/billing";
/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  SELF,
  applyD1Migrations,
  env,
} from "cloudflare:test";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lookupCompanyMemberContext } from "../src/auth/auth";
import type { TenantContext } from "../src/auth/tenant";
import {
  forTenant,
  forTenantOnClient,
  resolveDatabaseUrl,
  withPgClient,
} from "../src/db/client";
import {
  createSalesReport,
  failSalesReport,
  getSalesReportForOrg,
  markSalesReportRunning,
  publishSalesReport,
  readSalesPage,
  recordSalesReportApproval,
  saveSalesReportSummary,
  timeoutSalesReport,
} from "../src/db/reports";
import { cancelSalesReport } from "../src/db/tasks";
import { seedOrgFromDemo } from "../src/db/seed";
import type { UserState } from "../src/do/user-state";
import {
  approveSalesReportForCaller,
  getSalesReportStatusForCaller,
  startSalesReportForCaller,
  toSalesReportTenant,
} from "../src/tools/sales-report";
import {
  SALES_REPORT_APPROVAL_EVENT,
  mergeSalesPageSummaries,
  shapeReportStatus,
  type SalesReportParams,
  type SalesReportSummary,
} from "../src/workflows/report";
import { runPublishStep } from "../src/workflows/sales-report";
import {
  clearAuthDb,
  createDeterministicOrgToken,
  signUpUser,
} from "./helpers/mcp-oauth";

const ORG_A = "org_wf_alpha" + "_" + crypto.randomUUID().slice(0,8);
const ORG_B = "org_wf_beta" + "_" + crypto.randomUUID().slice(0,8);

interface WorkflowTestEnv {
  DB: D1Database;
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  TEST_DATABASE_URL?: string;
  TEST_ENTERPRISE_DATABASE_URL?: string;
  TEST_MIGRATIONS: D1Migration[];
}

const SUMMARY: SalesReportSummary = mergeSalesPageSummaries(
  [
    {
      orderCount: 2,
      lineItemCount: 2,
      months: { "2026-01": { orders: 2, revenueCents: 5000 } },
      products: {
        prod_1: { sku: "SKU-1", name: "Widget", quantity: 2, revenueCents: 5000 },
      },
      customers: {
        cust_a: {
          customerId: "cust_a",
          name: "Alpha",
          orders: 2,
          revenueCents: 5000,
        },
      },
      lastOrderDate: "2026-01-20",
      lastOrderId: "ord_2",
    },
  ],
  2026
);

function createFakeWorkflow(): {
  workflow: Workflow<SalesReportParams>;
  created: Array<{ id?: string; params?: SalesReportParams }>;
  events: Array<{ runId: string; type: string; payload: unknown }>;
} {
  const created: Array<{ id?: string; params?: SalesReportParams }> = [];
  const events: Array<{ runId: string; type: string; payload: unknown }> = [];
  const workflow = {
    create: async (options: { id?: string; params?: SalesReportParams }) => {
      created.push(options);
      return { id: options.id };
    },
    get: async (id: string) => ({
      id,
      status: async () => ({ status: "waiting" }),
      sendEvent: async (event: { type: string; payload: unknown }) => {
        events.push({ runId: id, type: event.type, payload: event.payload });
      },
    }),
  } as unknown as Workflow<SalesReportParams>;
  return { workflow, created, events };
}

function createFakeUserState(): DurableObjectNamespace<UserState> {
  return {
    idFromName: (name: string) => ({ toString: () => name }),
    get: () => ({
      consumeWriteRateLimit: async () => ({
        allowed: true,
        limit: 20,
        used: 1,
        remaining: 19,
      }),
    }),
  } as unknown as DurableObjectNamespace<UserState>;
}

async function addMemberToOrg(
  db: D1Database,
  input: { name: string; email: string; orgId: string; role: "admin" | "member" }
): Promise<string> {
  const fetchFn = (request: Request) => SELF.fetch(request);
  const { userId } = await signUpUser(fetchFn, {
    name: input.name,
    email: input.email,
    password: "StrongPass!2026",
  });
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(`mem_${input.orgId}_${userId}`, input.orgId, userId, input.role, nowIso)
    .run();
  return userId;
}

async function setMemberRole(
  db: D1Database,
  orgId: string,
  userId: string,
  role: "admin" | "member"
): Promise<void> {
  await db
    .prepare(
      `UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?`
    )
    .bind(role, orgId, userId)
    .run();
}

async function deleteMemberRow(
  db: D1Database,
  orgId: string,
  userId: string
): Promise<void> {
  await db
    .prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`)
    .bind(orgId, userId)
    .run();
}

async function restoreMemberRow(
  db: D1Database,
  orgId: string,
  userId: string,
  role: "admin" | "member"
): Promise<void> {
  const existing = await db
    .prepare(
      `SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`
    )
    .bind(orgId, userId)
    .first<{ id: string }>();
  if (existing) {
    await setMemberRole(db, orgId, userId, role);
    return;
  }
  await db
    .prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(`mem_${orgId}_${userId}`, orgId, userId, role, new Date().toISOString())
    .run();
}

describe("Step 20 sales report Workflow steps, tenant isolation, approval and runtime authority", () => {
  const testEnv = env as unknown as WorkflowTestEnv;
  let sharedUrl = "";

  let adminAUserId = "";
  let memberAUserId = "";
  let adminBUserId = "";
  let adminATenant: TenantContext;
  let memberATenant: TenantContext;
  let adminBTenant: TenantContext;

  async function cleanupOrgs(): Promise<void> {
    await withPgClient(sharedUrl, async (client) => {
      for (const orgId of [ORG_A, ORG_B]) {
        await forTenantOnClient(client, orgId, async () => {
          await client.query(
            "DELETE FROM public.sales_reports WHERE org_id = $1",
            [orgId]
          );
          await client.query("DELETE FROM public.billing_events WHERE org_id=$1",[orgId]);
          await client.query("DELETE FROM public.billing_checkout_sessions WHERE org_id=$1",[orgId]);
          await clearBilling(client,orgId);
          await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
        });
      }
    });
  }

  async function withOwnerClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    return withPgClient(sharedUrl, fn);
  }

  async function insertWaitingReport(runId: string): Promise<void> {
    await withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, async () => {
        await createSalesReport(client, { orgId: ORG_A, userId: memberAUserId }, {
          runId,
          reportYear: 2026,
        });
        await reportFixture(client,ORG_A,runId,memberAUserId);
        await markSalesReportRunning(client, { orgId: ORG_A, userId: memberAUserId }, {
          runId,
          reportYear: 2026,
        });
        await saveSalesReportSummary(client, { orgId: ORG_A }, {
          runId,
          summary: SUMMARY,
        });
      })
    );
  }

  async function resetWaitingReport(runId: string): Promise<void> {
    await withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, async () => {
        await client.query("DELETE FROM public.billing_job_entitlements WHERE org_id=$1 AND report_id=$2",[ORG_A,runId]);
        await reportFixture(client,ORG_A,runId,memberAUserId);
        await client.query(
          `UPDATE public.sales_reports
           SET status = 'waiting_for_approval',
               current_step = 'waiting_for_approval',
               summary_json = $2::jsonb,
               approved_by_user_id = NULL,
               approved_at = NULL,
               published_at = NULL,
               error_message = NULL,
               refusal_reason = NULL,
               updated_at = now()
           WHERE org_id = $1 AND run_id = $3`,
          [ORG_A, JSON.stringify(SUMMARY), runId]
        );
      })
    );
  }

  async function readReport(runId: string) {
    return withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, () =>
        getSalesReportForOrg(client, { orgId: ORG_A }, runId)
      )
    );
  }

  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await clearAuthDb(testEnv.DB);
    sharedUrl = resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL });
    await cleanupOrgs();
    await paidFixture(sharedUrl,ORG_A,ORG_B);

    await withPgClient(sharedUrl, async (client) => {
      await seedOrgFromDemo(client, ORG_A);
      await seedOrgFromDemo(client, ORG_B);
    });

    const adminA = await createDeterministicOrgToken(testEnv.DB, {
      name: "Admin Alpha",
      email: "wf-admin-alpha@stockroom.example",
      orgId: ORG_A,
      companyName: "Workflow Alpha Co",
      role: "admin",
    });
    adminAUserId = adminA.userId;
    memberAUserId = await addMemberToOrg(testEnv.DB, {
      name: "Member Alpha",
      email: "wf-member-alpha@stockroom.example",
      orgId: ORG_A,
      role: "member",
    });
    const adminB = await createDeterministicOrgToken(testEnv.DB, {
      name: "Admin Beta",
      email: "wf-admin-beta@stockroom.example",
      orgId: ORG_B,
      companyName: "Workflow Beta Co",
      role: "admin",
    });
    adminBUserId = adminB.userId;

    adminATenant = (await lookupCompanyMemberContext(
      testEnv.DB,
      adminAUserId,
      ORG_A,
      "req_wf_admin_a"
    ))!;
    memberATenant = (await lookupCompanyMemberContext(
      testEnv.DB,
      memberAUserId,
      ORG_A,
      "req_wf_member_a"
    ))!;
    adminBTenant = (await lookupCompanyMemberContext(
      testEnv.DB,
      adminBUserId,
      ORG_B,
      "req_wf_admin_b"
    ))!;
  });

  afterAll(async () => {
    if (sharedUrl) {
      await cleanupOrgs();
    }
  });

  it("starts a Workflow instance with the verified tenant envelope and a queued Neon row", async () => {
    const fake = createFakeWorkflow();
    const outcome = await billedReport(env as unknown as Env,adminATenant,"start_sales_report",()=>startSalesReportForCaller({
      db: testEnv.DB,
      bindings: {
        HYPERDRIVE: testEnv.HYPERDRIVE,
        HYPERDRIVE_ENTERPRISE: testEnv.HYPERDRIVE_ENTERPRISE,
      },
      workflow: fake.workflow,
      userState: createFakeUserState(),
      tenant: adminATenant,
      reportYear: 2026,
    }));

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const runId = outcome.data.runId;
    expect(runId).toMatch(/^rpt_[0-9a-f]{24}$/);
    expect(outcome.data.status).toBe("queued");
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]?.id).toBe(runId);
    expect(fake.created[0]?.params?.tenant).toEqual(
      toSalesReportTenant(adminATenant)
    );
    expect(fake.created[0]?.params?.tenant.orgId).toBe(ORG_A);
    expect(fake.created[0]?.params?.reportYear).toBe(2026);

    const row = await readReport(runId);
    expect(row?.status).toBe("queued");
    expect(row?.starterUserId).toBe(adminAUserId);

    const status = await getSalesReportStatusForCaller({
      db: testEnv.DB,
      bindings: {
        HYPERDRIVE: testEnv.HYPERDRIVE,
        HYPERDRIVE_ENTERPRISE: testEnv.HYPERDRIVE_ENTERPRISE,
      },
      workflow: fake.workflow,
      tenant: adminATenant,
      runId,
    });
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.data.workflowStatus).toBe("waiting");
      expect(status.data.nextAction).toContain("get_report_status");
    }
  });

  it("keeps one row per run and identical totals across retried upserts and publishes", async () => {
    const runId = "rpt_idem_retry_1";
    let firstPublishedAt: string | null = null;

    await withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, async () => {
        const tenant = { orgId: ORG_A, userId: adminAUserId };
        await createSalesReport(client, tenant, { runId, reportYear: 2026 });
        await markSalesReportRunning(client, tenant, { runId, reportYear: 2026 });
        await markSalesReportRunning(client, tenant, { runId, reportYear: 2026 });
        await saveSalesReportSummary(client, tenant, { runId, summary: SUMMARY });
        await saveSalesReportSummary(client, tenant, { runId, summary: SUMMARY });
        await recordSalesReportApproval(client, tenant, {
          runId,
          approverUserId: adminAUserId,
          approvedAt: "2026-12-08T10:00:00.000Z",
        });
        await recordSalesReportApproval(client, tenant, {
          runId,
          approverUserId: adminAUserId,
          approvedAt: "2026-12-08T10:05:00.000Z",
        });
        firstPublishedAt = (
          await publishSalesReport(client, tenant, {
            runId,
            approverUserId: adminAUserId,
          })
        ).publishedAt;
        const second = await publishSalesReport(client, tenant, {
          runId,
          approverUserId: adminAUserId,
        });
        expect(second.published).toBe(true);
        expect(second.publishedAt).toBe(firstPublishedAt);
      })
    );

    await withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, async () => {
        const res = await client.query<{
          cnt: string;
          status: string;
          summary: SalesReportSummary;
          approved_at: string;
        }>(
          `SELECT COUNT(*)::text AS cnt,
                  MAX(status) AS status,
                  MAX(summary_json::text)::jsonb AS summary,
                  MAX(approved_at::text) AS approved_at
           FROM public.sales_reports
           WHERE org_id = $1 AND run_id = $2`,
          [ORG_A, runId]
        );
        expect(res.rows[0]?.cnt).toBe("1");
        expect(res.rows[0]?.status).toBe("published");
        expect(res.rows[0]?.summary.totals.revenue).toBe(50);
        expect(res.rows[0]?.approved_at).toBe("2026-12-08 10:00:00+00");
      })
    );
  });

  it("never leaks another company's run through status, approval or RLS", async () => {
    const runId = "rpt_isolated_1";

    const bindings = {
      HYPERDRIVE: testEnv.HYPERDRIVE,
      HYPERDRIVE_ENTERPRISE: testEnv.HYPERDRIVE_ENTERPRISE,
    };
    const fake = createFakeWorkflow();

    const statusRequest = {
      db: testEnv.DB,
      bindings,
      workflow: fake.workflow,
      tenant: adminBTenant,
      runId,
    };
    const missing = await getSalesReportStatusForCaller(statusRequest);
    expect(missing.ok).toBe(false);
    await insertWaitingReport(runId);
    const status = await getSalesReportStatusForCaller(statusRequest);
    expect(status).toEqual(missing);
    expect(status.ok).toBe(false);
    if (!status.ok) {
      expect(status.result.content[0]?.text).toContain("No matching report was found for your company.");
      expect(status.result.content[0]?.text).not.toContain("Workflow Alpha Co");
    }

    const approval = await approveSalesReportForCaller({
      db: testEnv.DB,
      bindings,
      workflow: fake.workflow,
      userState: createFakeUserState(),
      tenant: adminBTenant,
      runId,
    });
    expect(approval.ok).toBe(false);
    if (!approval.ok) {
      expect(approval.result.content[0]?.text).toContain("was not found");
    }
    expect(fake.events).toHaveLength(0);

    const visibleToB = await forTenant(
      testEnv.HYPERDRIVE,
      { orgId: ORG_B },
      async (client) => {
        const res = await client.query(
          "SELECT run_id FROM public.sales_reports WHERE run_id = $1",
          [runId]
        );
        return res.rows.length;
      }
    );
    expect(visibleToB).toBe(0);

    const visibleToA = await withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, () =>
        getSalesReportForOrg(client, { orgId: ORG_A }, runId)
      )
    );
    expect(visibleToA?.runId).toBe(runId);
  });

  it("rejects approval from a non-admin member and accepts a live admin", async () => {
    const runId = "rpt_approval_1";
    await insertWaitingReport(runId);
    const bindings = {
      HYPERDRIVE: testEnv.HYPERDRIVE,
      HYPERDRIVE_ENTERPRISE: testEnv.HYPERDRIVE_ENTERPRISE,
    };
    const fake = createFakeWorkflow();

    const asMember = await approveSalesReportForCaller({
      db: testEnv.DB,
      bindings,
      workflow: fake.workflow,
      userState: createFakeUserState(),
      tenant: memberATenant,
      runId,
    });
    expect(asMember.ok).toBe(false);
    if (!asMember.ok) {
      expect(asMember.result.content[0]?.text).toContain("Only company admins");
    }
    expect(fake.events).toHaveLength(0);

    const asAdmin = await approveSalesReportForCaller({
      db: testEnv.DB,
      bindings,
      workflow: fake.workflow,
      userState: createFakeUserState(),
      tenant: adminATenant,
      runId,
    });
    expect(asAdmin.ok).toBe(true);
    expect(fake.events).toHaveLength(1);
    expect(fake.events[0]?.runId).toBe(runId);
    expect(fake.events[0]?.type).toBe(SALES_REPORT_APPROVAL_EVENT);
    expect(
      (fake.events[0]?.payload as { approverUserId?: string }).approverUserId
    ).toBe(adminAUserId);
  });

  it("refuses to publish when the approver is demoted or the starter is removed, and publishes when both are live", async () => {
    const runId = "rpt_authority_1";
    await insertWaitingReport(runId);
    const bindings = {
      HYPERDRIVE: testEnv.HYPERDRIVE,
      HYPERDRIVE_ENTERPRISE: testEnv.HYPERDRIVE_ENTERPRISE,
    };
    const tenant = toSalesReportTenant(adminATenant);

    try {
      // 1. Approver demoted between approval and publish.
      await setMemberRole(testEnv.DB, ORG_A, adminAUserId, "member");
      const demoted = await runPublishStep({
        db: testEnv.DB,
        bindings,
        tenant,
        runId,
        approverUserId: adminAUserId,
        starterUserId: memberAUserId,
      });
      expect(demoted.status).toBe("refused");
      expect(demoted.published).toBe(false);
      expect(demoted.refusalReason).toMatch(/no longer an admin/);
      const afterDemotion = await readReport(runId);
      expect(afterDemotion?.status).toBe("refused");
      expect(afterDemotion?.publishedAt).toBeNull();

      // 2. Starter removed between approval and publish.
      await setMemberRole(testEnv.DB, ORG_A, adminAUserId, "admin");
      await deleteMemberRow(testEnv.DB, ORG_A, memberAUserId);
      await resetWaitingReport(runId);
      const removed = await runPublishStep({
        db: testEnv.DB,
        bindings,
        tenant,
        runId,
        approverUserId: adminAUserId,
        starterUserId: memberAUserId,
      });
      expect(removed.status).toBe("refused");
      expect(removed.published).toBe(false);
      expect(removed.refusalReason).toMatch(/started this report is no longer a member/);
      const afterRemoval = await readReport(runId);
      expect(afterRemoval?.status).toBe("refused");
      expect(afterRemoval?.publishedAt).toBeNull();

      // 3. Both authorities live again: publish succeeds.
      await restoreMemberRow(testEnv.DB, ORG_A, memberAUserId, "member");
      await resetWaitingReport(runId);
      const published = await runPublishStep({
        db: testEnv.DB,
        bindings,
        tenant,
        runId,
        approverUserId: adminAUserId,
        starterUserId: memberAUserId,
      });
      expect(published.status).toBe("published");
      expect(published.published).toBe(true);
      expect(published.publishedAt).toBeTruthy();
      const finalRow = await readReport(runId);
      expect(finalRow?.status).toBe("published");
      expect(finalRow?.publishedAt).toBeTruthy();
    } finally {
      await setMemberRole(testEnv.DB, ORG_A, adminAUserId, "admin");
      await restoreMemberRow(testEnv.DB, ORG_A, memberAUserId, "member");
    }
  });

  it("shapes timeout and failed-step reasons into a plain status with a next action", async () => {
    const timeoutRun = "rpt_timeout_1";
    const failedRun = "rpt_failed_1";
    await insertWaitingReport(timeoutRun);
    await insertWaitingReport(failedRun);

    await withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, async () => {
        await timeoutSalesReport(client, { orgId: ORG_A }, {
          runId: timeoutRun,
          reason: "Approval was not received within 2 days.",
        });
        await failSalesReport(client, { orgId: ORG_A }, {
          runId: failedRun,
          reason: "Neon timeout while reading sales pages.",
        });
      })
    );

    const timedOut = await readReport(timeoutRun);
    const failed = await readReport(failedRun);
    expect(timedOut?.status).toBe("timed_out");
    expect(failed?.status).toBe("failed");

    const timeoutView = shapeReportStatus({ row: timedOut! });
    expect(timeoutView.nextAction).toMatch(/timed out.*Start a new report/);
    const failedView = shapeReportStatus({ row: failed! });
    expect(failedView.errorMessage).toContain("Neon timeout");
    expect(failedView.nextAction).toMatch(/failed: Neon timeout.*Start a new report/);
  });

  it("reads a year of orders in deterministic, ordered pages through the tenant router", async () => {
    await withOwnerClient(async (client) => {
      await forTenantOnClient(client, ORG_A, async () => {
        const pageOne = await readSalesPage(client, { orgId: ORG_A }, {
          reportYear: 2026,
          limit: 5,
        });
        const pageOneAgain = await readSalesPage(client, { orgId: ORG_A }, {
          reportYear: 2026,
          limit: 5,
        });
        expect(pageOneAgain).toEqual(pageOne);
        expect(pageOne.orderCount).toBe(5);

        const pageTwo = await readSalesPage(client, { orgId: ORG_A }, {
          reportYear: 2026,
          limit: 5,
          after: {
            orderDate: pageOne.lastOrderDate as string,
            orderId: pageOne.lastOrderId as string,
          },
        });
        expect(pageTwo.orderCount).toBe(5);
        expect(pageTwo.lastOrderId).not.toBe(pageOne.lastOrderId);
        expect(
          `${pageTwo.lastOrderDate}:${pageTwo.lastOrderId}` >=
            `${pageOne.lastOrderDate}:${pageOne.lastOrderId}`
        ).toBe(true);
      });
    });
  });

  it("stores a custom report window on the run and reads only that window", async () => {
    const runId = "rpt_window_custom_1";
    await withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, async () => {
        await createSalesReport(client, { orgId: ORG_A, userId: adminAUserId }, {
          runId,
          reportYear: 2026,
          windowStart: "2026-01-01",
          windowEnd: "2026-04-01",
        });
        await markSalesReportRunning(client, { orgId: ORG_A, userId: adminAUserId }, {
          runId,
          reportYear: 2026,
          windowStart: "2026-01-01",
          windowEnd: "2026-04-01",
        });
      })
    );

    const row = await readReport(runId);
    expect(row?.windowStart).toBe("2026-01-01");
    expect(row?.windowEnd).toBe("2026-04-01");

    await withOwnerClient(async (client) => {
      const page = await readSalesPage(client, { orgId: ORG_A }, {
        reportYear: 2026,
        limit: 100,
        windowStart: "2026-01-01",
        windowEnd: "2026-04-01",
      });
      if (page.orderCount > 0) {
        expect(page.lastOrderDate! < "2026-04-01").toBe(true);
      }
    });
  });

  it("cancels a waiting run and refuses to publish it afterwards", async () => {
    const runId = "rpt_cancel_publish_1";
    await insertWaitingReport(runId);

    await withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, () =>
        cancelSalesReport(client, { orgId: ORG_A }, {
          runId,
          reason: "Cancelled by the user through the MCP task.",
        })
      )
    );

    const cancelled = await readReport(runId);
    expect(cancelled?.status).toBe("cancelled");
    expect(cancelled?.cancelReason).toContain("Cancelled by the user");

    const publishOutcome = await runPublishStep({
      db: testEnv.DB,
      bindings: {
        HYPERDRIVE: testEnv.HYPERDRIVE,
        HYPERDRIVE_ENTERPRISE: testEnv.HYPERDRIVE_ENTERPRISE,
      },
      tenant: toSalesReportTenant(adminATenant),
      runId,
      approverUserId: adminAUserId,
      starterUserId: adminAUserId,
    });
    expect(publishOutcome.published).toBe(false);
    expect(publishOutcome.status).toBe("cancelled");
    expect((await readReport(runId))?.publishedAt).toBeNull();
  });
  it("blocks approval and publication after paid entitlement ends",async()=>{
    const runId="rpt_billing_cancelled", second="rpt_blocked_publish";
    await insertWaitingReport(runId);
    await insertWaitingReport(second);
    await signedTransition(ORG_A,async()=>{
    const bindings={HYPERDRIVE:testEnv.HYPERDRIVE,HYPERDRIVE_ENTERPRISE:testEnv.HYPERDRIVE_ENTERPRISE};
    const fake=createFakeWorkflow();
    const approval=await approveSalesReportForCaller({db:testEnv.DB,bindings,workflow:fake.workflow,
      userState:createFakeUserState(),tenant:adminATenant,runId});
    expect(approval.ok).toBe(false);
    expect(fake.events).toHaveLength(0);
    const outcome=await runPublishStep({db:testEnv.DB,bindings,tenant:toSalesReportTenant(memberATenant),
      runId:second,starterUserId:memberAUserId,approverUserId:adminAUserId});
    expect(outcome.published).toBe(false);
    expect((await readReport(second))?.publishedAt).toBeNull();
    });
  });
});
