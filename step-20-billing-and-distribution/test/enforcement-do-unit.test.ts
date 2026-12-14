import { createConfirmationGate } from "../src/security/confirmations";
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { McpServer, CallToolResult } from "@modelcontextprotocol/server";
import type { TenantContext } from "../src/auth/tenant";
import { bindBilling, registerBilledTool } from "../src/billing/register";
import {
  membershipCompleted,
  importCost,
  acceptedJob,
  afterConfirmation,
  checkPolicy,
  enforceBilling,
  limitResult,
  policies,
  uncertainWrite,
  type BillingContext,
  type Name,
} from "../src/billing/enforce";
import { operationFor, usageStub } from "../src/do/company-usage-helpers";
import type { Grant, Operation } from "../src/do/company-usage";
import { expectedTools } from "./fixtures/step-20-contract";

const worker = env as unknown as Env;
function fixture(plan: Grant["plan"] = "free") {
  const tenant: TenantContext = {
    orgId: crypto.randomUUID(),
    userId: "actor",
    role: "admin",
    requestId: crypto.randomUUID(),
    tier: "shared",
    dbBindingName: "HYPERDRIVE",
    userName: "Example",
    companyName: "Synthetic",
  };
  const stub = usageStub(worker, tenant);
  const grant: Grant = {
    plan,
    observed: Date.now(),
    scope: stub.id.toString(),
    revision: 1,
    version: 1,
    phase: 0,
    validUntil: null,
  };
  const context: BillingContext = {
    env: worker,
    distribution: "private",
    tenant,
    scopes: ["tools:read", "tools:write", "tools:admin", "tools:destructive"],
    live: async () => tenant,
    authority: async () => ({ stub, grant }),
  };
  return { context, grant, stub, tenant };
}
const success = async () => ({ content: [{ type: "text" as const, text: "done" }] });
const refusal = async () => ({
  isError: true as const,
  content: [],
  structuredContent: { errorType: "invalid_request" },
});
const invoke = (
  ctx: BillingContext,
  name: Name,
  fn: () => Promise<CallToolResult> = success,
  op?: Operation,
) =>
  enforceBilling(
    ctx,
    name,
    policies[name],
    name === "generate_sales_report" ? { reportYear: 2025 } : {},
    fn,
    op,
  ) as Promise<CallToolResult & { structuredContent?: Record<string, unknown> }>;

describe("central gate with a real simulated SQLite namespace", () => {
  it("covers the exact inherited inventory and only two reserved recovery names", () => {
    const { upgrade_plan, get_my_plan, ...tools } = policies;
    expect([upgrade_plan, get_my_plan]).toEqual(["recovery", "recovery"]);
    expect(Object.keys(policies).sort()).toEqual(Object.keys(expectedTools).sort());
    for (const [name, kind] of Object.entries(tools))
      expect(kind).toBe(
        name === "bulk_import_orders"
          ? "import"
          : ["generate_sales_report", "start_sales_report"].includes(name)
            ? "report"
            : "call",
      );
    expect(() => checkPolicy("fake" as Name, "call")).toThrow();
    expect(() => checkPolicy("create_order", "recovery")).toThrow();
  });
  it("intercepts both SDK and app callbacks, preserving widget metadata", async () => {
    const { context, grant, stub } = fixture();
    const registered = new Map<string, (args: object, ctx: object) => Promise<CallToolResult>>();
    const server = {
      registerTool: (name: string, config: { _meta?: object }, cb: () => Promise<CallToolResult>) => {
        registered.set(name, cb);
        if (name === "list_orders")
          expect(config._meta).toMatchObject({ ui: { resourceUri: "ui://stock/orders" } });
        return { update: () => {} };
      },
    } as unknown as McpServer;
    const config = { inputSchema: z.strictObject({}) };
    expect(() => registerBilledTool(server, "who_am_i", "call", config, success)).toThrow();
    bindBilling(server, context);
    registerBilledTool(server, "who_am_i", "call", config, success);
    registerBilledTool(
      server,
      "list_orders",
      "call",
      { ...config, _meta: { ui: { resourceUri: "ui://stock/orders" } } },
      success,
      true,
    );
    expect((await stub.snapshot(grant)).consumed.calls).toBe(0);
    for (const cb of registered.values()) {
      const ctx = {};
      const pair = await Promise.all([cb({}, ctx), cb({}, ctx)]);
      expect(pair.filter((r) => !r.isError)).toHaveLength(1);
      expect((await cb({}, ctx)).isError).toBe(true);
    }
    expect((await stub.snapshot(grant)).consumed.calls).toBe(2);
  });
  it.each([
    ["who_am_i", "calls", 97],
    ["generate_sales_report", "reports", 22],
    ["bulk_import_orders", "imports", 17],
  ] as const)("admits exactly three simultaneous %s operations", async (name, dim, used) => {
    const { context, tenant, grant, stub } = fixture(dim === "calls" ? "free" : "pro");
    const handler = async () => {
      if (name === "bulk_import_orders") await afterConfirmation();
      executions++;
      return success();
    };
    let executions = 0;
    for (let i = 0; i < used; i++) expect((await invoke(context, name, handler)).isError).not.toBe(true);
    expect((await stub.snapshot(grant)).remaining[dim]).toBe(3);
    executions = 0;
    const results = await Promise.all(Array.from({ length: 20 }, () => invoke(context, name, handler)));
    expect(results.filter((r) => !r.isError)).toHaveLength(3);
    expect(
      results.filter(
        (r) => r.structuredContent?.code === (dim === "calls" ? "tool_calls" : dim) + "_exhausted",
      ),
    ).toHaveLength(17);
    expect(executions).toBe(3);
    await evictDurableObject(stub);
    const saved = await usageStub(worker, tenant).snapshot(grant);
    expect(saved.consumed[dim]).toBe(used + 3);
    expect(saved.consumed.calls).toBe(used + 3);
    expect(saved.outstanding.calls).toBe(0);
    expect(saved.remaining[dim]).toBe(0);
    for (const name of ["get_my_plan", "upgrade_plan"] as const)
      expect((await invoke(context, name)).isError).not.toBe(true);
    if (dim !== "calls") expect((await invoke(context, "list_orders")).isError).not.toBe(true);
    const other = fixture();
    expect((await invoke(other.context, "who_am_i")).isError).not.toBe(true);
    expect(JSON.stringify(limitResult(dim, grant, saved, "chatgpt_public"))).not.toMatch(
      /"plan"|checkout|upgrade/i,
    );
  });
  it("reserves private recovery for administrators and keeps public denial neutral", async () => {
    const { context } = fixture();
    const publicContext = { ...context, distribution: "chatgpt_public" as const };
    expect((await invoke(publicContext, "upgrade_plan")).isError).toBe(true);
    expect((await invoke({ ...context, distribution: undefined }, "upgrade_plan")).isError).toBe(true);
    expect((await invoke(publicContext, "get_my_plan")).isError).not.toBe(true);
    await invoke(publicContext, "start_sales_report");
    await invoke(publicContext, "generate_sales_report");
    const limit = await invoke(publicContext, "generate_sales_report");
    expect(limit.structuredContent).toMatchObject({
      code: "reports_exhausted",
      used: 2,
      remaining: 0,
      limit: 2,
    });
    expect(JSON.stringify(limit)).not.toMatch(/plan|free|upgrade|https:/i);
  });
  it("recognizes a previously saved draft only on the draft submission path", async () => {
    const { context, stub, grant } = fixture();
    const result = async () => ({ content: [], structuredContent: { deduplicated: true } });
    await invoke(context, "submit_draft", async () => {
      await afterConfirmation();
      return result();
    });
    expect((await stub.snapshot(grant)).consumed.calls).toBe(0);
    await invoke(context, "create_order", result);
    expect((await stub.snapshot(grant)).consumed.calls).toBe(1);
  });
  it("retains durable acceptance on failed delivery and refuses replay", async () => {
    const { context, tenant, stub, grant } = fixture();
    const op = await operationFor(worker, tenant, "bulk_import_orders", "import", {});
    let runs = 0;
    const dispatch = async () => {
      await afterConfirmation();
      runs++;
      acceptedJob();
      return refusal();
    };
    for (let i = 0; i < 2; i++)
      expect((await invoke(context, "bulk_import_orders", dispatch, op)).isError).toBe(true);
    expect(runs).toBe(1);
    expect((await stub.snapshot(grant)).consumed).toEqual({ calls: 1, imports: 1, reports: 0 });
  });
  it("keeps free dimensions independent and checks admin and confirmation before charges", async () => {
    const { context, grant, stub, tenant } = fixture();
    const prompt = async () => ({ content: [], structuredContent: { confirmationRequired: true } });
    await invoke(context, "bulk_import_orders", prompt);
    await invoke(context, "bulk_import_orders", refusal);
    await invoke(context, "create_order", refusal);
    const member = { ...context, live: async () => ({ ...tenant, role: "member" as const }) };
    for (const name of ["upgrade_plan", "bulk_import_orders"] as const)
      expect((await invoke(member, name)).isError).toBe(true);
    expect((await invoke({ ...context, live: async () => null }, "list_orders")).isError).toBe(true);
    await expect(invoke({ ...context, scopes: [] }, "list_orders")).rejects.toThrow();
    expect((await stub.snapshot(grant)).consumed.calls).toBe(0);
    const confirmed = async () => {
      await afterConfirmation();
      return success();
    };
    await invoke(context, "bulk_import_orders", confirmed);
    expect((await invoke(context, "bulk_import_orders", confirmed)).structuredContent?.code).toBe(
      "imports_exhausted",
    );
    await invoke(context, "start_sales_report");
    await invoke(context, "generate_sales_report");
    expect((await invoke(context, "start_sales_report")).structuredContent?.code).toBe(
      "reports_exhausted",
    );
    expect((await stub.snapshot(grant)).consumed).toEqual({ calls: 3, reports: 2, imports: 1 });
  });
  it("never executes replayed, expired, foreign, released, dispatched or committed work", async () => {
    const { context, grant, stub, tenant } = fixture();
    const mint = () => operationFor(worker, tenant, "create_order", "call", {});
    let runs = 0;
    const perform = async () => {
      runs++;
      return success();
    };
    const use = (op: Operation) => invoke(context, "create_order", perform, op);
    const fresh = await mint();
    await Promise.all([use(fresh), use(fresh)]);
    await use(fresh);
    expect(runs).toBe(1);
    for (const state of ["held", "released", "dispatched", "expired"]) {
      const op = await mint();
      await stub.reserve(grant, op);
      if (state === "released") await stub.release(op);
      if (state === "dispatched") await stub.reconcile(op, "dispatch", grant);
      if (state === "expired")
        await runInDurableObject(stub, (_, ctx) => {
          ctx.storage.sql.exec("UPDATE operations SET deadline=0 WHERE nonce=?", op.nonce);
        });
      expect((await use(op)).isError).toBe(true);
    }
    await use(await operationFor(worker, fixture().tenant, "create_order", "call", {}));
    await use(await operationFor(worker, tenant, "create_order", "call", { other: 1 }));
    expect(runs).toBe(1);
    await use(await mint());
    expect(runs).toBe(2);
  });
  it("fails closed on an authority outage before and after reserving", async () => {
    const { context, grant, stub } = fixture();
    for (const when of [1, 2]) {
      let reads = 0;
      const result = await invoke(
        {
          ...context,
          authority: async () => {
            if (++reads === when) throw Error("private authority details");
            return { stub, grant };
          },
        },
        "create_order",
      );
      expect(result.structuredContent?.code).toBe("subscription_unavailable");
      expect(JSON.stringify(result)).not.toContain("private authority");
      expect((await stub.snapshot(grant)).outstanding.calls).toBe(0);
    }
  });
  it("releases authorization loss before execution but retains ambiguous writes", async () => {
    const { context, grant, stub, tenant } = fixture();
    let checks = 0;
    await invoke({ ...context, live: async () => (++checks === 1 ? tenant : null) }, "create_order");
    expect((await stub.snapshot(grant)).outstanding.calls).toBe(0);
    const result = await invoke(context, "create_order", async () => {
      uncertainWrite();
      return refusal();
    });
    expect(result.structuredContent?.code).toBe("usage_reconciliation_required");
    expect((await stub.snapshot(grant)).outstanding.calls).toBe(1);
  });
});

it("confirms a Free year before execution, rejects decline and token replay", async () => {
  const { context, stub, tenant, grant } = fixture();
  context.gate = createConfirmationGate("x".repeat(40), tenant);
  let runs = 0;
  const call = (fields: object = {}, responses?: Record<string, unknown>) =>
    enforceBilling(
      context,
      "start_sales_report",
      "report",
      { reportYear: 2026, ...fields },
      async () => {
        runs++;
        return success();
      },
      undefined,
      { mcpReq: { requestState: () => undefined, inputResponses: responses } },
    );
  const prompt = (await call()) as CallToolResult;
  expect(JSON.stringify(prompt)).toContain("1 of 2 monthly reports");
  const token = (prompt.structuredContent as { confirmationToken: string }).confirmationToken;
  await call({}, { confirm: { action: "decline" } });
  await call({ confirmationToken: token, confirmText: "REPORT", reportYear: 2025 });
  expect(runs).toBe(0);
  const args = { confirmationToken: token, confirmText: "REPORT" };
  await call(args);
  await call(args);
  expect(runs).toBe(1);
  expect((await stub.snapshot(grant)).consumed.reports).toBe(1);
});
it("preserves two Free reports when the Pro allowance arrives", async () => {
  const { context, stub, grant } = fixture();
  await invoke(context, "start_sales_report");
  await invoke(context, "generate_sales_report");
  const end = Date.now()+86400000;
  const paid: Grant = {...grant,revision:2,plan:"pro",validUntil:end,cycle:{key:end,end,start:grant.observed}};
  expect((await stub.snapshot(paid)).remaining).toEqual({calls:2000,reports:25,imports:20});
  await invoke({...context,authority:async()=>({stub,grant:paid})},"start_sales_report");
  expect((await stub.snapshot(paid)).remaining).toEqual({calls:1999,reports:24,imports:20});
  expect((await stub.snapshot({...grant,revision:3,version:2})).consumed).toEqual({calls:2,reports:2,imports:0});
});

it("rejects invalid dates before subscription access", async () => {
  const { context, stub, grant } = fixture();
  for (const args of [
    { startDate: "2026-02-30", endDate: "2026-03-01" },
    { startDate: "2026-03-02", endDate: "2026-03-01" },
    { reportYear: 2025, startDate: "2026-03-01" },
  ]) {
    const value = await enforceBilling(context, "generate_sales_report", "report", args, success);
    expect(value).toMatchObject({ isError: true, structuredContent: { code: "invalid_request" } });
  }
  expect((await stub.snapshot(grant)).outstanding.calls).toBe(0);
});
it("links only eligible private administrators to plan options", async () => {
  const { grant, stub } = fixture();
  const usage = await stub.snapshot(grant);
  usage.remaining.calls = 0;
  usage.consumed.calls = 100;
  for (const [mode, admin, plan, show] of [
    ["private", true, "free", true],
    ["private", false, "free", false],
    ["chatgpt_public", true, "free", false],
    ["private", true, "business", false],
  ] as const) {
    const value = limitResult("calls", { ...grant, plan }, usage, mode, admin, "https://example.test");
    expect(JSON.stringify(value).includes("https://example.test/billing/options")).toBe(show);
  }
});
it("refuses an import quote with a reserved allowance and rejects a changed report quote", async () => {
  const { context, stub, grant, tenant } = fixture();
  const op = await operationFor(worker, tenant, "bulk_import_orders", "import", {});
  await stub.reserve(grant, op);
  const refused = await invoke(context, "bulk_import_orders", async () => {
    await importCost();
    return success();
  });
  expect(refused.structuredContent?.code).toBe("imports_exhausted");
  await stub.release(op);
  context.gate = createConfirmationGate("x".repeat(40), tenant);
  let runs = 0;
  const call = (fields: object = {}) =>
    enforceBilling(
      context,
      "start_sales_report",
      "report",
      { reportYear: 2026, ...fields },
      async () => {
        runs++;
        return success();
      },
      undefined,
      { mcpReq: { requestState: () => undefined } },
    );
  const prompt = (await call()) as CallToolResult;
  const token = (prompt.structuredContent as { confirmationToken: string }).confirmationToken;
  grant.revision++;
  await call({ confirmationToken: token, confirmText: "REPORT" });
  expect(runs).toBe(0);
  expect((await stub.snapshot(grant)).outstanding.calls).toBe(0);
});
it("reconciles an acknowledged membership mutation once even when the tool response is lost", async () => {
  const { context, stub, grant } = fixture();
  await invoke(context, "invite_member", async () => {
    await afterConfirmation();
    await membershipCompleted("inv_1");
    throw Error("lost response");
  });
  const result = await stub.snapshot(grant);
  expect(result.consumed.calls).toBe(1);
  expect(result.outstanding.calls).toBe(0);
});
it("protects an unresolved write against a separate retry and allows safe settlement", async () => {
  const { context, stub, grant } = fixture();
  let runs = 0;
  const work = async () => {
    runs++;
    uncertainWrite();
    return refusal();
  };
  await invoke(context, "create_order", work);
  await invoke(context, "create_order", work);
  expect(runs).toBe(1);
  expect((await stub.snapshot(grant)).outstanding.calls).toBe(1);
});

it("refuses a sealed report quote from the previous UTC period", async () => {
  const { context, stub, grant, tenant } = fixture();
  context.gate = createConfirmationGate("x".repeat(40), tenant);
  let runs = 0;
  const call = (fields: object = {}) =>
    enforceBilling(
      context,
      "start_sales_report",
      "report",
      { reportYear: 2026, ...fields },
      async () => {
        runs++;
        return success();
      },
      undefined,
      { mcpReq: { requestState: () => undefined } },
    );
  // Simulate the previous period only for the quote. The actual reservation would use current SQLite time.
  const usage = await stub.snapshot(grant);
  const actual = context.authority;
  context.authority = async () => ({
    grant,
    stub: {
      snapshot: async () => ({ ...usage, resetAt: Date.UTC(2020, 1, 1) }),
    } as unknown as typeof stub,
  });
  const prompt = (await call()) as CallToolResult;
  context.authority = actual;
  const token = (prompt.structuredContent as { confirmationToken: string }).confirmationToken;
  expect(token).toBeTruthy();
  await call({ confirmationToken: token, confirmText: "REPORT" });
  expect(runs).toBe(0);
  expect((await stub.snapshot(grant)).outstanding.calls).toBe(0);
});

it("constructs sandbox Checkout in workerd without following provider redirects", async () => {
  const { adapter } = await import("../src/billing/stripe");
  const requests: Request[] = [];
  const origin = "https://learn-mcp-step-20-staging.example.test";
  const api = adapter({
    STRIPE_TEST_KEY: "rk_test_fixture",
    WORKER_NAME: "learn-mcp-step-20-staging",
    BETTER_AUTH_URL: origin,
  }, async (input, init) => {
    requests.push(new Request(input, init));
    return Response.redirect("https://untrusted.example.test", 307);
  });
  await expect(api.checkout("pro", "original")).rejects.toThrow("Provider unavailable");
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(request.redirect).toBe("manual");
  expect(request.method).toBe("POST");
  expect(request.url).toBe("https://api.stripe.com/v1/checkout/sessions");
  expect(request.headers.get("Content-Type")).toMatch(/^application\/x-www-form-urlencoded/);
  expect(request.headers.get("Idempotency-Key")).toBe("staging-original");
  expect(request.headers.get("Stripe-Version")).toBe("2025-06-30.basil");
  const params = new URLSearchParams(await request.text());
  expect(params.get("line_items[0][price]")).toBe("price_1UlynHHYIPz91wnajBeJrxXs");
  expect(params.get("success_url")).toBe(origin + "/billing/success");
  expect(params.get("cancel_url")).toBe(origin + "/billing/cancel");
});

it("shows the exact non-midnight paid allowance boundary in private and public denials", async () => {
  const {stub, grant} = fixture("pro");
  const end = Date.UTC(new Date().getUTCFullYear()+1, 0, 14, 11, 37, 9);
  const paid = {...grant,validUntil:end,cycle:{key:end,end,start:grant.observed}};
  const usage = await stub.snapshot(paid);
  for (const mode of ["private","chatgpt_public"] as const) {
    const result = limitResult("reports",paid,usage,mode);
    expect(result.structuredContent).toMatchObject({resetAt:new Date(end).toISOString()});
    expect(JSON.stringify(result.content)).toContain("11:37:09 UTC");
  }
});

it("validates both start_sales_report responses and rejects mixed or partial fields",async()=>{
  const {startReportOutput} = await import("../src/tools/sales-report");
  const confirmation = {summary:"Confirm",confirmationRequired:true,confirmationToken:"fixture"};
  const queued = {summary:"Queued",companyId:"company",companyName:"Demo",runId:"report",
    reportYear:2026,status:"queued",currentStep:"queued",nextAction:"Check status"};
  expect(startReportOutput.safeParse(confirmation).success).toBe(true);
  expect(startReportOutput.safeParse(queued).success).toBe(true);
  expect(startReportOutput.safeParse({...queued,...confirmation}).success).toBe(false);
  expect(startReportOutput.safeParse({...queued,runId:undefined}).success).toBe(false);
  expect(startReportOutput.safeParse({summary:"Confirm",confirmationRequired:true}).success).toBe(false);
});
