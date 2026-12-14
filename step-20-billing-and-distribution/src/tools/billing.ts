import { billingFailure } from "../billing/diagnostic";
import { recoverMutations } from "../billing/mutations";
import { checkoutOrigin } from "../billing/checkout";
import { inputRequired, requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { registerBilledTool } from "../billing/register";
import type { BillingContext } from "../billing/enforce";
import { checkout } from "../billing/checkout";
import { getSubscription } from "../db/subscriptions";
import { plans } from "../db/billing-plans";
import { usageStub } from "../do/company-usage-helpers";
import { toolError, enforceWriteRateLimit } from "./errors";
import { BILLING_RESOURCE_URI } from "../widgets/resources";
const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
export function registerBillingTools(server: McpServer, context: BillingContext) {
  const { tenant, env } = context,
    privateMode = context.distribution === "private";
  const meter = z.object({
    label: z.string(),
    used: z.number(),
    reserved: z.number(),
    remaining: z.number(),
    total: z.number(),
  });
  const info = registerBilledTool(
    server,
    "get_my_plan",
    "recovery",
    {
      title: "Company usage",
      description: "Check your company's current monthly usage, remaining capacity and UTC reset time.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        company: z.string(),
        meters: z.array(meter),
        reset: z.string(),
        periodStart: z.string().optional(),
        asOf: z.string(),
        action: z.string(),
        ...(privateMode
          ? {
              plan: z.string(),
              status: z.string(),
              monthlyUSD: z.number(),
              currency: z.literal("USD"),
              change: z.string(),
              renewal: z.string().optional(),
              cancellation: z.string().optional(),
              options: z.array(z.string()),
              checkoutOrigin: z.string(),
            }
          : {}),
      }),
      annotations,
      ...(privateMode ? { _meta: { ui: { resourceUri: BILLING_RESOURCE_URI } } } : {}),
    },
    async () => {
      const current = await context.live();
      if (!current) return toolError("Membership required.", "forbidden");
      await recoverMutations(env, current);
      const { state, entitlement, observed, document } = await getSubscription(env, current);
      const { plan } = entitlement,
        limits = plans[plan],
        stub = usageStub(env, current);
      const usage = await stub.snapshot({ ...entitlement, observed, scope: stub.id.toString() });
      const meters = (["calls", "reports", "imports"] as const).map((k) => ({
        label: { calls: "Tool calls", reports: "Reports", imports: "CSV imports" }[k],
        used: usage.consumed[k],
        reserved: usage.outstanding[k],
        remaining: usage.remaining[k],
        total: limits[k],
      }));
      const reset = new Date(usage.resetAt).toISOString();
      const asOf = new Date(observed).toISOString();
      const start = entitlement.cycle?.start;
      const periodStart = entitlement.cycle
        ? start === undefined ? null : new Date(start).toISOString()
        : usage.period + "-01T00:00:00.000Z";
      const cancellation = state.change_at && state.change_at > observed
        ? new Date(state.change_at).toISOString() : null;
      const renewal = plan !== "free" && !cancellation ? reset : null;
      const options =
        privateMode &&
        current.role === "admin" &&
        state.plan_code === "free" &&
        (!document || document.closed)
          ? ["pro", "business"]
          : [];
      const action = options.length
        ? "Choose a monthly plan to increase capacity."
        : privateMode
          ? current.role === "admin"
            ? plan !== "free" ? "" : "Check payment status before starting another Checkout."
            : "Contact your company administrator for changes."
          : "Refresh to check remaining capacity.";
      const change =
        state.change_at && state.change_at > observed
          ? state.next_plan + " from " + new Date(state.change_at).toISOString()
          : "";
      const status = entitlement.phase
        ? state.status === "active"
          ? "awaiting verified renewal"
          : "cancelled"
        : document && !document.closed && plan === "free"
          ? "payment unverified"
          : state.status;
      const summary = [
        current.companyName,
        privateMode ? plan + " · " + status + " · USD " + limits.cents / 100 + "/month " + change : "",
        ...meters.map(
          (m) =>
            m.label +
            " " +
            m.used +
            "/" +
            m.total +
            " used, " +
            m.reserved +
            " reserved, " +
            m.remaining +
            " left",
        ),
        periodStart ? "Period starts " + periodStart : "",
        privateMode && cancellation ? "Paid access ends " + cancellation + ". Free usage resumes."
          : "Next allowance reset " + reset,
        privateMode && renewal ? "Renewal subject to verified payment at " + renewal : "",
        action,
      ]
        .filter(Boolean)
        .join("\n");
      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          company: current.companyName,
          meters,
          reset,
          ...(periodStart ? {periodStart} : {}),
          asOf,
          action,
          ...(privateMode
            ? {
                plan,
                status,
                monthlyUSD: limits.cents / 100,
                currency: "USD",
                change,
                ...(renewal ? {renewal} : {}),
                ...(cancellation ? {cancellation} : {}),
                options,
                checkoutOrigin,
              }
            : {}),
        },
      };
    },
    privateMode,
  );
  info.update({ scopeChallenge: requireScopes("tools:read") });
  if (!privateMode) return;
  registerBilledTool(
    server,
    "upgrade_plan",
    "recovery",
    {
      title: "Upgrade company plan",
      description:
        "Admin only. Open external test Checkout from Free for Pro (USD 19/month) or Business (USD 49/month). Confirm there. Keep payment information out of chat.",
      inputSchema: z.strictObject({
        plan: z
          .enum(["pro", "business"])
          .describe("Monthly plan selected by the company administrator for external Checkout."),
      }),
      outputSchema: z.object({ summary: z.string(), url: z.string().optional() }),
      annotations: { ...annotations, readOnlyHint: false, idempotentHint: false, openWorldHint: true },
      scopeChallenge: requireScopes("tools:write", "tools:admin"),
    },
    async ({ plan }, ctx) => {
      if (Object.keys(ctx.mcpReq.inputResponses ?? {}).length) {
        const summary = "Check get_my_plan for verified changes.";
        return { content: [{ type: "text", text: summary }], structuredContent: { summary } };
      }
      const rate = await enforceWriteRateLimit(env.USER_STATE, tenant);
      if (!rate.ok) return rate.result;
      await getSubscription(env, tenant);
      try {
        const { url } = await checkout(env, tenant, plan);
        const message =
          "Review " +
          plan +
          " at USD " +
          plans[plan].cents / 100 +
          " per month on the external test page.";
        if (
          [ctx.mcpReq.envelope, ctx.mcpReq._meta].some(
            (m) =>
              (m as Record<string, { elicitation?: { url?: unknown } }> | undefined)?.[
                "io.modelcontextprotocol/clientCapabilities"
              ]?.elicitation?.url,
          )
        )
          return inputRequired({ inputRequests: { checkout: inputRequired.elicitUrl({ message, url }) } });
        return {
          content: [{ type: "text", text: message + " " + url }],
          structuredContent: { summary: message, url },
        };
      } catch (error) {
        billingFailure(error);
        return toolError(
          "Unable to start Checkout. Check get_my_plan and resolve pending or existing subscriptions before retrying.",
        );
      }
    },
  );
}
