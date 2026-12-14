import { billingFailure } from "../billing/diagnostic";
import {
  evaluateConfirmation,
  canonicalArgsHash,
  confirmationNonceConsumer,
  type ConfirmationContextLike,
} from "../security/confirmations";
import { parseReportDate, isLongReportWindow, addReportDays } from "../workflows/report";
import { AsyncLocalStorage } from "node:async_hooks";
import type { CallToolResult, InputRequiredResult } from "@modelcontextprotocol/server";
import type { TenantContext } from "../auth/tenant";
import type { Grant, Operation } from "../do/company-usage";
import { usageStub, operationFor, usageAuthority } from "../do/company-usage-helpers";
import type { Distribution } from "./distribution";
import { plans } from "../db/billing-plans";
import { assertTokenScopes } from "../security/scopes";

export const policies = {
  add_policy_document: "call",
  add_to_draft: "call",
  answer_business_question: "call",
  approve_report: "call",
  bulk_import_orders: "import",
  clear_draft: "call",
  compare_designs: "call",
  create_order: "call",
  describe_schema: "call",
  find_products: "call",
  generate_sales_report: "report",
  get_company_settings: "call",
  get_import_status: "call",
  get_report_status: "call",
  get_sales_insights: "call",
  get_sales_summary: "call",
  invite_member: "call",
  list_company_members: "call",
  list_my_companies: "call",
  list_orders: "call",
  list_recent_events: "call",
  open_order_form: "call",
  remove_member: "call",
  search_sales_policy: "call",
  start_sales_report: "report",
  submit_draft: "call",
  update_company_playbook: "call",
  update_company_settings: "call",
  view_draft: "call",
  who_am_i: "call",
  get_my_plan: "recovery",
  upgrade_plan: "recovery",
} as const;
export type Name = keyof typeof policies;
type Result = CallToolResult | InputRequiredResult;
type Authority = Awaited<ReturnType<typeof usageAuthority>>;
export type BillingContext = {
  tenant: TenantContext;
  scopes: readonly string[];
  env: Env;
  gate?: import("../security/confirmations").ConfirmationGate;
  distribution?: Distribution;
  live: () => Promise<TenantContext | null>;
  authority: (tenant: TenantContext) => Promise<Authority>;
};
const admins = new Set([
  "add_policy_document",
  "approve_report",
  "bulk_import_orders",
  "invite_member",
  "list_company_members",
  "remove_member",
  "update_company_playbook",
  "update_company_settings",
  "upgrade_plan",
]);
const confirmed = new Set([
  "add_policy_document",
  "bulk_import_orders",
  "clear_draft",
  "invite_member",
  "remove_member",
  "submit_draft",
]);
const writes = new Set([
  ...confirmed,
  "add_to_draft",
  "approve_report",
  "create_order",
  "generate_sales_report",
  "start_sales_report",
  "update_company_playbook",
  "update_company_settings",
  "upgrade_plan",
]);
const destructive = new Set([
  "add_policy_document",
  "bulk_import_orders",
  "clear_draft",
  "remove_member",
  "submit_draft",
]);

export function checkPolicy(tool: Name, kind: string) {
  if (!Object.hasOwn(policies, tool) || policies[tool] !== kind)
    throw Error("Invalid billing classification");
}

function error(code: string, text: string, details: Record<string, unknown> = {}): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text }],
    structuredContent: {
      errorType: code.endsWith("_exhausted")
        ? "rate_limited"
        : code === "forbidden"
          ? "forbidden"
          : code === "invalid_request"
            ? "invalid_request"
            : "internal",
      code,
      ...details,
    },
  };
}
const unavailable = () =>
  error("subscription_unavailable", "Company subscription unavailable. Retry later.");
const stale = () => error("stale_entitlement", "Company access changed. Refresh before retrying.");
const uncertain = () => {
  billingFailure(Error("Unresolved"));
  return error(
    "usage_reconciliation_required",
    "This operation may already have run. Check its status before retrying.",
  );
};
const forbidden = (adminTool?: Name): CallToolResult => ({
  isError: true,
  content: [
    {
      type: "text",
      text: adminTool
        ? "Forbidden (403): Only company admins can call " + adminTool + "."
        : "Forbidden (403): Current company membership is required.",
    },
  ],
  structuredContent: { errorType: "forbidden" },
});

export function limitResult(
  dimension: "calls" | "reports" | "imports",
  grant: Grant,
  snapshot: Awaited<ReturnType<Authority["stub"]["snapshot"]>>,
  mode: Distribution = "private",
  admin = false,
  origin?: string,
) {
  const limit = plans[grant.plan][dimension];
  const date = new Date(snapshot.resetAt).toLocaleDateString("en-US", {
    timeZone: "UTC",
    dateStyle: "long",
  });
  const label = { calls: "tool calls", reports: "reports", imports: "CSV imports" }[dimension];
  const code = { calls: "tool_calls", reports: "reports", imports: "imports" }[dimension] + "_exhausted";
  const privateMode = mode === "private";
  const text =
    (limit === 1 ? "Your company has used or reserved its " : "Your company has used or reserved all ") +
    limit +
    " monthly " +
    (limit === 1 ? label.slice(0, -1) : label) +
    (privateMode ? " on the " + grant.plan[0].toUpperCase() + grant.plan.slice(1) + " plan" : "") +
    (grant.cycle?.cancels ? ". Access changes at " : ". Retry after ") +
    date +
    " at " + new Date(snapshot.resetAt).toISOString().slice(11, 19) + " UTC." +
    (privateMode && grant.cycle?.cancels ? " Remaining Free usage resumes then." : "") +
    (privateMode
      ? admin
        ? grant.plan === "free"
          ? " Check get_my_plan for upgrade options." +
            (origin?.startsWith("https://")
              ? " [Review upgrade options](" + new URL(origin).origin + "/billing/options)"
              : "")
          : " Check get_my_plan for usage and reset details."
        : " Contact your company administrator."
      : "");
  return error(code, text, {
    dimension,
    limit,
    used: snapshot.consumed[dimension],
    held: snapshot.outstanding[dimension],
    remaining: snapshot.remaining[dimension],
    resetAt: new Date(snapshot.resetAt).toISOString(),
    ...(privateMode ? { plan: grant.plan } : {}),
  });
}

type Invocation = {
  context: BillingContext;
  admit: () => Promise<void>;
  receipt?: { op: Operation; grant: Grant; period: string; tenant: TenantContext };
  accepted?: boolean;
  pending?: boolean;
  abandoned?: boolean;
  tool: Name;
  quoted?: { revision: number; phase: number; resetAt: number };
  ambiguous?: boolean;
};
const active = new AsyncLocalStorage<Invocation>();
export async function afterConfirmation() {
  const invocation = active.getStore();
  if (!invocation) throw Error("Billing registration required");
  await invocation.admit();
}
export async function membershipCompleted(reference: string) {
  const invocation = active.getStore();
  if (!invocation?.receipt || !["invite_member", "remove_member"].includes(invocation.tool))
    throw Error("Missing membership operation");
  invocation.accepted = true;
  const { op, tenant } = invocation.receipt;

  const hash = await canonicalArgsHash([op.nonce, reference]);
  await usageStub(invocation.context.env, tenant).completeExternal(op, hash);
}
export function mutationContext() {
  const inv = active.getStore();
  if (!inv?.receipt || inv.receipt.op.kind !== "call") throw Error("Missing mutation context");
  return { env: inv.context.env, ...inv.receipt };
}
export function jobReceipt() {
  const invocation = active.getStore();
  const receipt = invocation?.receipt;
  if (!receipt) throw Error("Job requires a dispatched operation");
  return { ...receipt, env: invocation!.context.env };
}
export function acceptedJob(pending = false) {
  const invocation = active.getStore();
  if (!invocation?.receipt) throw Error("Missing job receipt");
  if (invocation.receipt.op.kind === "call" || (pending && invocation.tool !== "generate_sales_report"))
    throw Error("Invalid job classification");
  invocation.accepted = !pending;
  invocation.pending = pending;
}
export function abandonPendingJob() {
  const invocation = active.getStore();
  if (!invocation?.pending) throw Error("No provisional report");
  invocation.abandoned = true;
}
export function uncertainWrite() {
  const invocation = active.getStore();
  if (invocation) invocation.ambiguous = true;
}
class Denied {
  result: CallToolResult;
  constructor(result: CallToolResult) {
    this.result = result;
  }
}

export async function enforceBilling(
  context: BillingContext,
  tool: Name,
  kind: (typeof policies)[Name],
  args: unknown,
  handler: () => Promise<Result>,
  retry?: Operation | { identity?: Promise<Operation> },
  ctx?: ConfirmationContextLike,
): Promise<Result> {
  checkPolicy(tool, kind);
  const { tenant, env } = context;
  assertTokenScopes(
    context.scopes ?? [],
    [
      writes.has(tool) ? "tools:write" : "tools:read",
      ...(admins.has(tool) ? ["tools:admin"] : []),
      ...(destructive.has(tool) ? ["tools:destructive"] : []),
    ],
    tool,
  );
  const live = async () => {
    const t = await context.live();
    if (
      !t ||
      t.orgId !== tenant.orgId ||
      t.userId !== tenant.userId ||
      t.dbBindingName !== tenant.dbBindingName ||
      t.tier !== tenant.tier
    )
      throw new Denied(forbidden());
    if (admins.has(tool) && t.role !== "admin") throw new Denied(forbidden(tool));
    return t;
  };
  let initial: Authority | undefined;
  let stub: Authority["stub"] | undefined;
  try {
    const current = await live();
    if (kind === "recovery") {
      if (tool === "upgrade_plan" && context.distribution !== "private") return forbidden();
      return await handler();
    }
    if (tool === "generate_sales_report") {
      const { reportYear, startDate, endDate } = args as {
        reportYear?: number;
        startDate?: string;
        endDate?: string;
      };
      if (reportYear !== undefined && (startDate || endDate))
        return error("invalid_request", "Provide either reportYear or startDate and endDate, not both.");
      if (reportYear === undefined) {
        if (!startDate || !endDate)
          return error(
            "invalid_request",
            startDate || endDate
              ? "startDate and endDate must be provided together."
              : "Provide reportYear, or startDate and endDate for a custom window.",
          );
        if (!parseReportDate(startDate) || !parseReportDate(endDate))
          return error("invalid_request", "startDate and endDate must be real YYYY-MM-DD dates.");
        if (endDate < startDate) return error("invalid_request", "endDate must be on or after startDate.");
      }
    }
    if (!confirmed.has(tool)) initial = await context.authority(current);
    if (kind === "report" && context.gate && initial) {
      if (!ctx) return forbidden();
      const { confirmationToken, confirmText, ...semantic } = args as {
        confirmationToken?: string;
        confirmText?: string;
        startDate?: string;
        endDate?: string;
        reportYear?: number;
      };
      const large =
        semantic.startDate &&
        semantic.endDate &&
        isLongReportWindow(semantic.startDate, addReportDays(semantic.endDate, 1));
      if (
        !large &&
        (initial.grant.plan === "free" || confirmationToken || confirmText || ctx.mcpReq.inputResponses)
      ) {
        const { grant, stub } = initial,
          usage = await stub.snapshot(grant);
        for (const d of ["calls", "reports"] as const)
          if (!usage.remaining[d])
            return limitResult(
              d,
              grant,
              usage,
              context.distribution,
              current.role === "admin",
              env.BETTER_AUTH_URL,
            );
        const gate = await evaluateConfirmation({
          ctx,
          gate: context.gate,
          tool,
          semantic,
          argsHash: await canonicalArgsHash([
            semantic,
            grant.revision,
            grant.phase,
            usage.resetAt,
            usage.remaining,
          ]),
          expectedText: "REPORT",
          message:
            costMessage("reports", plans[grant.plan].reports, usage.remaining.reports) +
            usageSummary(usage, "reports", grant),
          fallbackToken: confirmationToken,
          confirmTextArg: confirmText,
          consumeNonce: confirmationNonceConsumer(env.USER_STATE, current),
        });
        if (gate.status === "required") return gate.result;
        if (gate.status === "refused") return error("confirmation_refused", gate.message);
      }
    }
  } catch (e) {
    if (!(e instanceof Denied)) billingFailure(e);
    return e instanceof Denied ? e.result : unavailable();
  }

  let charged: Operation | undefined;
  const invocation: Invocation = {
    context,
    tool,
    admit: async () => {
      if (charged || invocation.receipt) throw new Denied(uncertain());
      const authority = initial ?? (await context.authority(await live()));
      stub = authority.stub;
      const { grant } = authority;
      if (
        invocation.quoted &&
        (grant.revision !== invocation.quoted.revision ||
          grant.phase !== invocation.quoted.phase ||
          Date.now() >= invocation.quoted.resetAt)
      )
        throw new Denied(stale());
      const mint = (prior?: Operation) => operationFor(env, tenant, tool, kind, args, prior);
      let op: Operation;
      if (retry && !("nonce" in retry)) {
        op = retry.identity ? await mint(await retry.identity) : await (retry.identity = mint());
      } else op = await mint(retry);
      const result = await stub.reserve(grant, op);
      if (!result.ok)
        throw new Denied(
          result.exhausted === "capacity"
            ? uncertain()
            : limitResult(
                result.exhausted,
                grant,
                await stub.snapshot(grant),
                context.distribution,
                tenant.role === "admin",
                env.BETTER_AUTH_URL,
              ),
        );
      if (result.replay || result.state !== "held") {
        switch (result.state) {
          case "expired":
          case "released":
            throw new Denied(stale());
          case "committed":
          case "held":
          case "dispatched":
            throw new Denied(uncertain());
          default:
            throw new Denied(uncertain());
        }
      }
      charged = op;
      const current = await live();
      let latest = grant;
      if (writes.has(tool)) {
        try {
          latest = (await context.authority(current)).grant;
        } catch (error) {
          billingFailure(error);
          throw new Denied(unavailable());
        }
      }
      if ((await stub.reconcile(op, "dispatch", latest)) !== "dispatched") throw new Denied(stale());
      if (kind === "call" && writes.has(tool)) {
        const { confirmationToken, confirmText, ...semantic } = args as Record<string, unknown>;
        const fingerprint = await canonicalArgsHash([tenant.userId, tool, semantic]);
        if (!(await stub.beginMutation(op, tool, fingerprint))) {
          await stub.reconcile(op, "not_started");
          charged = undefined;
          throw new Denied(uncertain());
        }
      }
      invocation.receipt = { op, grant: latest, period: result.period, tenant: current };
    },
  };
  let result: Result;
  try {
    if (!confirmed.has(tool)) await invocation.admit();
    result = await active.run(invocation, handler);
  } catch (e) {
    if (!(e instanceof Denied)) billingFailure(e);
    if (invocation.receipt && charged && stub) {
      try {
        if (invocation.accepted) await stub.commit(charged);
        else await stub.reconcile(charged, "unknown");
      } catch (error) {
        billingFailure(error);
        return uncertain();
      }
      return uncertain();
    }
    if (charged && stub) {
      try {
        await stub.reconcile(charged, "not_started");
      } catch (error) {
        billingFailure(error);
        return uncertain();
      }
    }
    return e instanceof Denied ? e.result : charged ? stale() : unavailable();
  }
  const failed = "isError" in result && result.isError === true;
  if (!charged || !stub || !invocation.receipt) {
    if (
      failed ||
      "inputRequests" in result ||
      ("structuredContent" in result &&
        (result.structuredContent as Record<string, unknown> | undefined)?.confirmationRequired === true)
    )
      return result;
    return unavailable();
  }
  try {
    if (invocation.pending) {
      if (invocation.abandoned) await stub.reconcile(charged, "abandoned");
      return result; // Otherwise the Workflow resolves the original dispatched receipt.
    }
    // Only an existing draft order, confirmed by the server-side database result, is a duplicate.
    if (
      tool === "submit_draft" &&
      !failed &&
      "structuredContent" in result &&
      (result.structuredContent as Record<string, unknown> | undefined)?.deduplicated === true
    )
      await stub.reconcile(charged, "not_started");
    else if (invocation.accepted || !failed) await stub.commit(charged);
    else if (
      invocation.ambiguous ||
      (writes.has(tool) &&
        (result.structuredContent as Record<string, unknown> | undefined)?.errorType === "internal")
    ) {
      await stub.reconcile(charged, "unknown");
      return uncertain();
    } else await stub.reconcile(charged, "not_started");
    return result;
  } catch (error) {
    billingFailure(error);
    return uncertain();
  }
}

function usageSummary(
  usage: Awaited<ReturnType<Authority["stub"]["snapshot"]>>,
  dimension: "reports" | "imports",
  grant: Grant,
) {
  return (
    " Currently " +
    usage.consumed[dimension] +
    " used, " +
    usage.outstanding[dimension] +
    " reserved, " +
    usage.remaining[dimension] +
    " available. " +
    usage.remaining.calls +
    " calls available before this action. " +
    (grant.cycle?.cancels ? "Access changes at " : "Next reset (UTC) ") +
    new Date(usage.resetAt).toISOString() +
    "."
  );
}
export function costMessage(label: "reports" | "imports", total: number, remaining: number) {
  return (
    "This action uses one tool call and 1 of " +
    total +
    " monthly " +
    label +
    " (" +
    (100 / total).toFixed(0) +
    "%). " +
    Math.max(0, remaining - 1) +
    " " +
    label +
    " will remain."
  );
}
export async function importCost() {
  const inv = active.getStore();
  if (!inv) throw Error("No context");
  const { stub, grant } = await inv.context.authority(inv.context.tenant);
  const usage = await stub.snapshot(grant);
  for (const d of ["calls", "imports"] as const)
    if (!usage.remaining[d])
      throw new Denied(
        limitResult(
          d,
          grant,
          usage,
          inv.context.distribution,
          inv.context.tenant.role === "admin",
          inv.context.env.BETTER_AUTH_URL,
        ),
      );
  inv.quoted = { revision: grant.revision, phase: grant.phase, resetAt: usage.resetAt };
  return {
    message:
      costMessage("imports", plans[grant.plan].imports, usage.remaining.imports) +
      usageSummary(usage, "imports", grant),
    quote: [grant.revision, grant.phase, usage.resetAt, usage.remaining],
  };
}
