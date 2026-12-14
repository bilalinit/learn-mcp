import { settleReportConfirmation } from "../src/billing/report-confirmation";
import { usageAuthority } from "../src/do/company-usage-helpers";
import {paidFixture,clearBilling,reportFixture,billedReport} from "./helpers/billing";
/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  SELF,
  env,
  applyD1Migrations,
} from "cloudflare:test";
import type { McpServer } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lookupCompanyMemberContext } from "../src/auth/auth";
import type { TenantContext } from "../src/auth/tenant";
import {
  forTenantOnClient,
  resolveDatabaseUrl,
  withPgClient,
} from "../src/db/client";
import {
  createSalesReport,
  getSalesReportForOrg,
  markSalesReportRunning,
  saveSalesReportCurrentStep,
} from "../src/db/reports";
import { cancelSalesReport, saveInputRequest } from "../src/db/tasks";
import type { UserState } from "../src/do/user-state";
import { generateSalesReportForCaller } from "../src/tasks/generate-sales-report";
import { type TasksDeps, registerTasksExtension } from "../src/tasks/handlers";
import { buildLargeReportInputRequest, type SalesReportParams } from "../src/workflows/report";
import { resolveConfirmationOutcome } from "../src/workflows/sales-report";
import {
  clearAuthDb,
  createDeterministicOrgToken,
  signUpUser,
} from "./helpers/mcp-oauth";

const ORG_A = "org_task_alpha" + "_" + crypto.randomUUID().slice(0,8);
const ORG_B = "org_task_beta" + "_" + crypto.randomUUID().slice(0,8);

interface TaskTestEnv {
  DB: D1Database;
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  TEST_DATABASE_URL?: string;
  TEST_ENTERPRISE_DATABASE_URL?: string;
  TEST_MIGRATIONS: D1Migration[];
}

interface FakeWorkflow {
  workflow: Workflow<SalesReportParams>;
  created: Array<{ id?: string; params?: SalesReportParams }>;
  terminated: string[];
  terminateAttempts: string[];
  events: Array<{ runId: string; type: string; payload: unknown }>;
  statuses: Map<string, string>;
  hooks: {
    onTerminate?: (id: string) => Promise<void>;
    failNextEvent: boolean;
  };
}

function createFakeWorkflow(): FakeWorkflow {
  const created: Array<{ id?: string; params?: SalesReportParams }> = [];
  const terminated: string[] = [];
  const terminateAttempts: string[] = [];
  const events: Array<{ runId: string; type: string; payload: unknown }> = [];
  const statuses = new Map<string, string>();
  const hooks: FakeWorkflow["hooks"] = { failNextEvent: false };
  const workflow = {
    create: async (options: { id?: string; params?: SalesReportParams }) => {
      created.push(options);
      return { id: options.id };
    },
    get: async (id: string) => ({
      id,
      status: async () => ({ status: statuses.get(id) ?? "running" }),
      terminate: async () => {
        terminateAttempts.push(id);
        if (hooks.onTerminate) {
          await hooks.onTerminate(id);
        }
        const current = statuses.get(id) ?? "running";
        if (
          current === "complete" ||
          current === "errored" ||
          current === "terminated" ||
          current === "unknown"
        ) {
          throw new Error(`Workflow instance ${id} is already ${current}`);
        }
        terminated.push(id);
        statuses.set(id, "terminated");
      },
      sendEvent: async (event: { type: string; payload: unknown }) => {
        if (hooks.failNextEvent) {
          hooks.failNextEvent = false;
          throw new Error("transient event delivery failure");
        }
        events.push({ runId: id, type: event.type, payload: event.payload });
      },
    }),
  } as unknown as Workflow<SalesReportParams>;
  return {
    workflow,
    created,
    terminated,
    terminateAttempts,
    events,
    statuses,
    hooks,
  };
}

type CapturedHandler = (params: unknown, ctx?: unknown) => Promise<unknown>;

function captureHandlers(deps: TasksDeps): Map<string, CapturedHandler> {
  const handlers = new Map<string, CapturedHandler>();
  const fakeServer = {
    server: {
      setRequestHandler: (
        method: string,
        _schemas: unknown,
        handler: CapturedHandler
      ) => {
        handlers.set(method, handler);
      },
    },
  } as unknown as McpServer;
  registerTasksExtension(fakeServer, deps);
  return handlers;
}

async function addMemberToOrg(
  db: D1Database,
  input: { name: string; email: string; orgId: string; role: "admin" | "member" }
): Promise<string> {
  const { userId } = await signUpUser((request) => SELF.fetch(request), {
    name: input.name,
    email: input.email,
    password: "StrongPass!2026",
  });
  await db
    .prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(
      `mem_${input.orgId}_${userId}`,
      input.orgId,
      userId,
      input.role,
      new Date().toISOString()
    )
    .run();
  return userId;
}

async function errorFrom(fn: () => Promise<unknown>): Promise<{ code: number; message: string }> {
  try {
    await fn();
  } catch (error) {
    const err = error as { code?: number; message?: string };
    return { code: err.code ?? 0, message: err.message ?? "" };
  }
  throw new Error("Expected the handler to reject.");
}

describe("Step 20 Tasks handlers, ownership checks, cancellation and runtime authority", () => {
  const testEnv = env as unknown as TaskTestEnv;
  const bindings = {
    HYPERDRIVE: testEnv.HYPERDRIVE,
    HYPERDRIVE_ENTERPRISE: testEnv.HYPERDRIVE_ENTERPRISE,
  };
  let sharedUrl = "";
  let adminAUserId = "";
  let memberAUserId = "";
  let adminBUserId = "";
  let adminATenant: TenantContext;
  let memberATenant: TenantContext;
  let adminBTenant: TenantContext;

  async function withOwnerClient<T>(fn: (client: import("pg").Client) => Promise<T>): Promise<T> {
    return withPgClient(sharedUrl, fn);
  }

  async function insertReport(input: {
    orgId: string;
    userId: string;
    runId: string;
    currentStep?: string;
  }): Promise<void> {
    await withOwnerClient((client) =>
      forTenantOnClient(client, input.orgId, async () => {
        await createSalesReport(client, { orgId: input.orgId, userId: input.userId }, {
          runId: input.runId,
          reportYear: 2026,
        });
        await reportFixture(client,input.orgId,input.runId,input.userId);
        await markSalesReportRunning(client, { orgId: input.orgId, userId: input.userId }, {
          runId: input.runId,
          reportYear: 2026,
        });
        if (input.currentStep) {
          await saveSalesReportCurrentStep(client, { orgId: input.orgId }, {
            runId: input.runId,
            currentStep: input.currentStep,
          });
        }
      })
    );
  }

  async function insertAwaitingConfirmation(input: {
    orgId: string;
    userId: string;
    runId: string;
  }): Promise<void> {
    const request = buildLargeReportInputRequest({
      windowStart: "2026-01-01",
      windowEnd: "2027-07-01",
    });
    await withOwnerClient((client) =>
      forTenantOnClient(client, input.orgId, async () => {
        await createSalesReport(client, { orgId: input.orgId, userId: input.userId }, {
          runId: input.runId,
          reportYear: 2027,
          windowStart: "2026-01-01",
          windowEnd: "2027-07-01",
        });
        await reportFixture(client,input.orgId,input.runId,input.userId);
        await markSalesReportRunning(client, { orgId: input.orgId, userId: input.userId }, {
          runId: input.runId,
          reportYear: 2027,
          windowStart: "2026-01-01",
          windowEnd: "2027-07-01",
        });
        await saveInputRequest(client, { orgId: input.orgId }, {
          runId: input.runId,
          key: request.key,
          request: request.request as unknown as Record<string, unknown>,
        });
      })
    );
  }

  async function readReport(orgId: string, runId: string) {
    return withOwnerClient((client) =>
      forTenantOnClient(client, orgId, () =>
        getSalesReportForOrg(client, { orgId }, runId)
      )
    );
  }

  async function cleanupOrgs(): Promise<void> {
    await withOwnerClient(async (client) => {
      for (const orgId of [ORG_A, ORG_B]) {
        await forTenantOnClient(client, orgId, async () => {
          await client.query("DELETE FROM public.sales_reports WHERE org_id = $1", [orgId]);
          await clearBilling(client,orgId);
        });
      }
    });
  }

  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await clearAuthDb(testEnv.DB);
    sharedUrl = resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL });
    await cleanupOrgs();
    await paidFixture(sharedUrl,ORG_A,ORG_B);

    const adminA = await createDeterministicOrgToken(testEnv.DB, {
      name: "Task Admin Alpha",
      email: "task-admin-alpha@stockroom.example",
      orgId: ORG_A,
      companyName: "Task Alpha Co",
      role: "admin",
    });
    adminAUserId = adminA.userId;
    memberAUserId = await addMemberToOrg(testEnv.DB, {
      name: "Task Member Alpha",
      email: "task-member-alpha@stockroom.example",
      orgId: ORG_A,
      role: "member",
    });
    const adminB = await createDeterministicOrgToken(testEnv.DB, {
      name: "Task Admin Beta",
      email: "task-admin-beta@stockroom.example",
      orgId: ORG_B,
      companyName: "Task Beta Co",
      role: "admin",
    });
    adminBUserId = adminB.userId;

    adminATenant = (await lookupCompanyMemberContext(testEnv.DB, adminAUserId, ORG_A, "req_task_admin_a"))!;
    memberATenant = (await lookupCompanyMemberContext(testEnv.DB, memberAUserId, ORG_A, "req_task_member_a"))!;
    adminBTenant = (await lookupCompanyMemberContext(testEnv.DB, adminBUserId, ORG_B, "req_task_admin_b"))!;
  });

  afterAll(async () => {
    if (sharedUrl) {
      await cleanupOrgs();
    }
  });

  it("returns working with real progress from the saved Workflow step", async () => {
    const runId = "rpt_task_progress_1";
    await insertReport({ orgId: ORG_A, userId: adminAUserId, runId, currentStep: "read_sales_page_3" });
    const fake = createFakeWorkflow();
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });

    const result = (await handlers.get("tasks/get")!({ taskId: runId } as never)) as {
      resultType: string;
      taskId: string;
      status: string;
      statusMessage: string;
    };
    expect(result.resultType).toBe("complete");
    expect(result.taskId).toBe(runId);
    expect(result.status).toBe("working");
    expect(result.statusMessage).toContain("25%");
  });

  it("returns input_required with the stored elicitation while awaiting confirmation", async () => {
    const runId = "rpt_task_input_1";
    await insertAwaitingConfirmation({ orgId: ORG_A, userId: adminAUserId, runId });
    const fake = createFakeWorkflow();
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });

    const result = (await handlers.get("tasks/get")!({ taskId: runId } as never)) as {
      status: string;
      inputRequests: Record<string, { method: string }>;
    };
    expect(result.status).toBe("input_required");
    expect(result.inputRequests.confirm_large_report?.method).toBe("elicitation/create");
  });

  it("refuses a foreign task ID exactly like a missing one for get, cancel and update", async () => {
    const foreignRunId = "rpt_task_foreign_1";
    const missingRunId = "rpt_task_missing_1";
    await insertReport({ orgId: ORG_B, userId: adminBUserId, runId: foreignRunId });
    const fake = createFakeWorkflow();
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });

    for (const method of ["tasks/get", "tasks/cancel", "tasks/update"] as const) {
      const extra = method === "tasks/update" ? { inputResponses: {} } : {};
      const foreign = await errorFrom(() =>
        handlers.get(method)!({ taskId: foreignRunId, ...extra } as never)
      );
      const missing = await errorFrom(() =>
        handlers.get(method)!({ taskId: missingRunId, ...extra } as never)
      );
      expect(foreign.code).toBe(-32602);
      expect(foreign.message).toBe(`Task "${foreignRunId}" was not found.`);
      expect(missing.code).toBe(-32602);
      expect(missing.message).toBe(`Task "${missingRunId}" was not found.`);
      expect(foreign.message.replace(foreignRunId, "ID")).toBe(
        missing.message.replace(missingRunId, "ID")
      );
    }

    // The foreign row is untouched and its Workflow was never terminated.
    const foreignRow = await readReport(ORG_B, foreignRunId);
    expect(foreignRow?.status).toBe("running");
    expect(fake.terminated).toEqual([]);
  });

  it("persists the cancellation before terminating the Workflow, and retries termination idempotently", async () => {
    const runId = "rpt_task_cancel_1";
    await insertReport({ orgId: ORG_A, userId: adminAUserId, runId, currentStep: "read_sales_page_2" });
    const fake = createFakeWorkflow();
    fake.statuses.set(runId, "running");
    let rowStatusDuringTerminate = "";
    fake.hooks.onTerminate = async (id) => {
      rowStatusDuringTerminate = (await readReport(ORG_A, id))?.status ?? "";
    };
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });

    const ack = await handlers.get("tasks/cancel")!({ taskId: runId } as never);
    expect(ack).toEqual({ resultType: "complete" });
    // The row was already cancelled when the engine was asked to stop.
    expect(rowStatusDuringTerminate).toBe("cancelled");
    expect(fake.terminated).toEqual([runId]);

    const row = await readReport(ORG_A, runId);
    expect(row?.status).toBe("cancelled");
    expect(row?.cancelReason).toContain("Cancelled by the user");
    expect(fake.statuses.get(runId)).toBe("terminated");

    // A retried cancel on an already-cancelled row still asks the engine to
    // stop (here the engine is still running from the fake's point of view).
    fake.statuses.set(runId, "running");
    const again = await handlers.get("tasks/cancel")!({ taskId: runId } as never);
    expect(again).toEqual({ resultType: "complete" });
    expect(fake.terminateAttempts).toEqual([runId, runId]);
  });

  it("rejects an answer from another user in the same company and accepts the starter's", async () => {
    const runId = "rpt_task_update_1";
    await insertAwaitingConfirmation({ orgId: ORG_A, userId: adminAUserId, runId });
    const fake = createFakeWorkflow();
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: memberATenant });

    const denied = await errorFrom(() =>
      handlers.get("tasks/update")!({
        taskId: runId,
        inputResponses: { confirm_large_report: { action: "accept", content: { confirm: true } } },
      } as never)
    );
    expect(denied.code).toBe(-32602);
    expect(denied.message).toMatch(/only the user who started/i);
    expect(fake.events).toHaveLength(0);

    const ownerHandlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });
    const ack = await ownerHandlers.get("tasks/update")!({
      taskId: runId,
      inputResponses: { confirm_large_report: { action: "accept", content: { confirm: true } } },
    } as never);
    expect(ack).toEqual({ resultType: "complete" });
    expect(fake.events).toHaveLength(1);
    expect(fake.events[0]?.type).toBe("sales-report-confirmation");
    expect((fake.events[0]?.payload as { decision: string }).decision).toBe("confirm");

    // Duplicate answer: acknowledged, no second event.
    await ownerHandlers.get("tasks/update")!({
      taskId: runId,
      inputResponses: { confirm_large_report: { action: "accept", content: { confirm: true } } },
    } as never);
    expect(fake.events).toHaveLength(1);

    const row = await readReport(ORG_A, runId);
    expect(row?.inputResponse).toMatchObject({ action: "accept" });
  });

  it("ignores unknown input-response keys per the Tasks spec", async () => {
    const runId = "rpt_task_update_unknown_1";
    await insertAwaitingConfirmation({ orgId: ORG_A, userId: adminAUserId, runId });
    const fake = createFakeWorkflow();
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });

    const ack = await handlers.get("tasks/update")!({
      taskId: runId,
      inputResponses: { some_other_key: { action: "accept" } },
    } as never);
    expect(ack).toEqual({ resultType: "complete" });
    expect(fake.events).toHaveLength(0);
  });

  it("rejects an answer for a terminal task before touching the Workflow", async () => {
    const runId = "rpt_task_update_terminal_1";
    await insertAwaitingConfirmation({ orgId: ORG_A, userId: adminAUserId, runId });
    const fake = createFakeWorkflow();
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });

    await withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, () =>
        cancelSalesReport(client, { orgId: ORG_A }, {
          runId,
          reason: "Cancelled by the user through the MCP task.",
        })
      )
    );

    const error = await errorFrom(() =>
      handlers.get("tasks/update")!({
        taskId: runId,
        inputResponses: { confirm_large_report: { action: "accept", content: { confirm: true } } },
      })
    );
    expect(error.code).toBe(-32602);
    expect(error.message).toMatch(/no longer accepts input/i);
    expect(fake.events).toHaveLength(0);
  });

  it("lets only one of two concurrent answers claim the task", async () => {
    const runId = "rpt_task_update_concurrent_1";
    await insertAwaitingConfirmation({ orgId: ORG_A, userId: adminAUserId, runId });
    const fake = createFakeWorkflow();
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });
    const params = {
      taskId: runId,
      inputResponses: { confirm_large_report: { action: "accept", content: { confirm: true } } },
    };

    const results = await Promise.all([
      handlers.get("tasks/update")!(params),
      handlers.get("tasks/update")!(params),
    ]);
    expect(results).toEqual([
      { resultType: "complete" },
      { resultType: "complete" },
    ]);
    expect(fake.events).toHaveLength(1);
  });

  it("releases the answer claim when delivering the Workflow event fails, so a retry succeeds", async () => {
    const runId = "rpt_task_update_retry_1";
    await insertAwaitingConfirmation({ orgId: ORG_A, userId: adminAUserId, runId });
    const fake = createFakeWorkflow();
    fake.hooks.failNextEvent = true;
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });
    const params = {
      taskId: runId,
      inputResponses: { confirm_large_report: { action: "accept", content: { confirm: true } } },
    };

    const error = await errorFrom(() => handlers.get("tasks/update")!(params));
    expect(error.code).toBe(-32603);
    expect((await readReport(ORG_A, runId))?.inputResponse).toBeNull();

    const retry = await handlers.get("tasks/update")!(params);
    expect(retry).toEqual({ resultType: "complete" });
    expect(fake.events).toHaveLength(1);
    expect((await readReport(ORG_A, runId))?.inputResponse).toMatchObject({
      action: "accept",
    });
  });

  it("rejects wrapped input responses the SDK dropped instead of acknowledging them", async () => {
    const runId = "rpt_task_update_wrapped_1";
    await insertAwaitingConfirmation({ orgId: ORG_A, userId: adminAUserId, runId });
    const fake = createFakeWorkflow();
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });

    const error = await errorFrom(() =>
      handlers.get("tasks/update")!(
        { taskId: runId },
        { mcpReq: { droppedInputResponseKeys: ["confirm_large_report"] } }
      )
    );
    expect(error.code).toBe(-32602);
    expect(error.message).toMatch(/Malformed input response/);
    expect(fake.events).toHaveLength(0);
  });

  it("reports a cancelled run as a cancelled task with a reason", async () => {
    const runId = "rpt_task_cancelled_get_1";
    await insertReport({ orgId: ORG_A, userId: adminAUserId, runId });
    await withOwnerClient((client) =>
      forTenantOnClient(client, ORG_A, () =>
        cancelSalesReport(client, { orgId: ORG_A }, {
          runId,
          reason: "Cancelled by the user through the MCP task.",
        })
      )
    );
    const fake = createFakeWorkflow();
    fake.statuses.set(runId, "terminated");
    const handlers = captureHandlers({ db: testEnv.DB, bindings, workflow: fake.workflow, tenant: adminATenant });

    const task = (await handlers.get("tasks/get")!({ taskId: runId })) as {
      status: string;
      statusMessage: string;
    };
    expect(task.status).toBe("cancelled");
    expect(task.statusMessage).toContain("Cancelled by the user");
  });

  it("cancels a task whose starter was removed while it waited in input_required", async () => {
    const runId = "rpt_task_removed_1";
    await insertAwaitingConfirmation({ orgId: ORG_A, userId: memberAUserId, runId });

    await testEnv.DB.prepare(
      `DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`
    )
      .bind(ORG_A, memberAUserId)
      .run();

    try {
      const outcome = await resolveConfirmationOutcome({
        db: testEnv.DB,
        bindings,
        tenant: memberATenant,
        runId,
        decision: "confirm",
      });
      expect(outcome.action).toBe("cancelled");
      if (outcome.action === "cancelled") {
        expect(outcome.reason).toMatch(/no longer a member/i);
      }
      const row = await readReport(ORG_A, runId);
      expect(row?.status).toBe("cancelled");
      expect(row?.cancelReason).toMatch(/no longer a member/i);
    } finally {
      await testEnv.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         VALUES (?, ?, ?, 'member', ?)`
      )
        .bind(`mem_restore_${memberAUserId}`, ORG_A, memberAUserId, new Date().toISOString())
        .run();
    }
  });

  it("returns a task handle only to Tasks-capable clients and the Step 13 result otherwise", async () => {
    const fake = createFakeWorkflow();
    const fakeUserState = {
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
    const base = {
      db: testEnv.DB,
      bindings,
      workflow: fake.workflow,
      userState: fakeUserState,
      tenant: adminATenant,
      args: { reportYear: 2026 },
    };

    const task = await billedReport(env as unknown as Env,adminATenant,"generate_sales_report",()=>generateSalesReportForCaller({ ...base, supportsTasks: true }));
    expect(task.kind).toBe("task");
    if (task.kind === "task") {
      expect(task.task.resultType).toBe("task");
      expect(task.task.taskId).toMatch(/^rpt_/);
      expect(task.task.status).toBe("working");
      expect(task.task.structuredContent.taskId).toBe(task.task.taskId);
      expect(fake.created).toHaveLength(1);
    }

    const fallback = await billedReport(env as unknown as Env,adminATenant,"generate_sales_report",()=>generateSalesReportForCaller({ ...base, supportsTasks: false }));
    expect(fallback.kind).toBe("fallback");
    if (fallback.kind === "fallback") {
      expect(fallback.result.status).toBe("queued");
    }

    const invalid = await generateSalesReportForCaller({
      ...base,
      args: {},
      supportsTasks: true,
    });
    expect(invalid.kind).toBe("error");
  });

  it("cancels on decline and continues on confirm for a live member", async () => {
    const declinedRun = "rpt_task_decline_1";
    const confirmedRun = "rpt_task_confirm_1";
    await insertAwaitingConfirmation({ orgId: ORG_A, userId: adminAUserId, runId: declinedRun });
    await insertAwaitingConfirmation({ orgId: ORG_A, userId: adminAUserId, runId: confirmedRun });

    const declined = await resolveConfirmationOutcome({
      db: testEnv.DB, bindings, tenant: adminATenant, runId: declinedRun, decision: "decline",
    });
    expect(declined.action).toBe("cancelled");
    expect((await readReport(ORG_A, declinedRun))?.status).toBe("cancelled");

    const confirmed = await resolveConfirmationOutcome({
      db: testEnv.DB, bindings, tenant: adminATenant, runId: confirmedRun, decision: "confirm",
    });
    expect(confirmed).toEqual({ action: "continue" });
    expect((await readReport(ORG_A, confirmedRun))?.status).toBe("running");
  });

  it("releases a declined long Task and commits a confirmed Task once across replay and cancellation",async()=>{
    const worker=env as unknown as Env;
    const fake=createFakeWorkflow();
    const snapshot=async()=>{
      const {stub,grant}=await usageAuthority(worker,adminATenant);
      return stub.snapshot(grant);
    };
    const before=await snapshot();
    const args={startDate:"2024-01-01",endDate:"2026-01-01"};
    for(const decision of ["decline","confirm"] as const){
      const task=await billedReport(worker,adminATenant,"generate_sales_report",()=>generateSalesReportForCaller({
        db:testEnv.DB,bindings,workflow:fake.workflow,userState:worker.USER_STATE,
        tenant:adminATenant,args,supportsTasks:true,
      }),args);
      if(task.kind!=="task") throw Error("Expected a provisional Task");
      const runId=task.task.taskId;
      expect((await snapshot()).outstanding.reports).toBe(before.outstanding.reports+1);
      expect((await snapshot()).consumed).toEqual(before.consumed);
      const answer=await resolveConfirmationOutcome({db:testEnv.DB,bindings,tenant:adminATenant,runId,decision});
      const settle=()=>settleReportConfirmation(bindings,adminATenant,runId,answer.action==="continue");
      expect(await settle()).toBe(decision==="confirm");
      expect(await settle()).toBe(decision==="confirm");
      if(decision==="confirm"){
        const handlers=captureHandlers({db:testEnv.DB,bindings,workflow:fake.workflow,tenant:adminATenant});
        await handlers.get("tasks/cancel")!({taskId:runId} as never);
      }
      expect((await snapshot()).outstanding).toEqual(before.outstanding);
    }
    expect((await snapshot()).consumed).toEqual({...before.consumed,calls:before.consumed.calls+1,reports:before.consumed.reports+1});
  });
});
