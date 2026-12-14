import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router.ts";
import { historicalSubscription, attest, findSession, saveEvent, seen } from "../db/billing-checkout.ts";
import { lockCompany, readSubscription } from "../db/subscriptions.ts";
import type { adapter, Settings } from "./stripe.ts";
import type { TenantContext } from "../auth/tenant.ts";
export type Notice = { id: string; created: number; ref: string };
export async function reconcileSubscription(
  env: TenantDatabaseBindings & Settings,
  tenant: Pick<TenantContext, "orgId" | "tier" | "dbBindingName">,
  notice: Notice,
  api: ReturnType<typeof adapter>,
) {
  const { stage } = api;
  return forRoutedTenant(env, tenant, async (c, org) => {
    await lockCompany(c, org);
    const { document: old, state, observed } = await readSubscription(c, org, false, env);
    const initial = notice.ref.startsWith("cs_test_");
    const id = initial ? notice.ref : old?.session;
    if (!initial && old?.subscription !== notice.ref) {
      if (
        old &&
        (await historicalSubscription(c, org, stage, notice.ref, env.BILLING_LEDGER_SECRET ?? ""))
      )
        return;
      throw Error("Awaiting session");
    }
    const row = await findSession(c, org, stage, id);
    if (!row) throw Error("Missing mapping");
    if (await seen(c, org, stage, notice.id))
      return old?.operation === row.operation ? (old.subscription as string) : undefined;
    if (old && old.operation !== row.operation && (!old.closed || row.created_at.getTime() <= old.started))
      return;
    if (old?.operation === row.operation && (old.closed || notice.created < old.watermark))
      return old.subscription as string;
    const session = await api.checkout(row.intended, row.operation, id);
    const { subscription, customer } = session;
    if (
      session.id !== id ||
      session.status !== "complete" ||
      !subscription ||
      !customer ||
      (!initial && subscription !== notice.ref) ||
      (old?.operation === row.operation &&
        (customer !== old.customer || subscription !== old.subscription))
    )
      throw Error("Unverified mapping");
    const sub = await api.subscription(subscription, customer, row.intended);
    const until = Math.min(sub.end, sub.cancel ?? sub.end) * 1000;
    if (sub.paid && (sub.start === undefined || sub.start >= sub.end || sub.start * 1000 > observed))
      throw Error("Coverage not yet verified");
    const paid = !sub.deleted && sub.paid && session.payment_status === "paid" && until > observed;
    const scheduled = paid && sub.cancel !== null && sub.cancel <= sub.end;
    const iso = (time: number) => new Date(time).toISOString();
    const revision = state.revision + 1;
    const same =
      old?.subscription === subscription &&
      old.operation === row.operation &&
      state.plan_code === row.intended;
    const scheduledEnd = state.change_at !== null && state.change_at <= observed;
    // Keep the previous proof intact during processing. Its own expiry still gates execution.
    if (same && sub.pending && !scheduledEnd && until > observed && !sub.deleted) {
      if ((sub.cancel === null && state.change_at === null) ||
          (sub.cancel !== null && state.change_at === Math.min(until,state.paid_through!)))
        return subscription;
      // A pending renewal never extends existing paid coverage. Preserve an earlier cancellation boundary.
      if (state.paid_through! > observed) {
        const change = Math.min(until, state.paid_through!);
        const pendingDoc = JSON.stringify({
          ...old,
          watermark: notice.created,
          revision,
          status: sub.cancel === null ? "active" : "scheduled",
          change_at: sub.cancel === null ? null : iso(change),
          next_plan: sub.cancel === null ? null : "free",
          next_version: sub.cancel === null ? null : 1,
        });
        const signature = await attest(env.BILLING_LEDGER_SECRET ?? "", [
          org,
          stage,
          row.operation,
          notice.id,
          revision,
          pendingDoc,
        ]);
        await saveEvent(c, org, stage, row.operation, notice.id, revision, pendingDoc, signature);
        return subscription;
      }
    }
    const continuous =
      same && !scheduledEnd && sub.start !== undefined && sub.start * 1000 <= state.paid_through!;
    const revoked = state.plan_code !== "free" && (!paid || !continuous);
    // Keep the last purchased interval through failures and cancellation. A replacement
    // overlapping that interval shares the same budget, even with a new operation ID.
    if (old && !state.paid_through && old.quotaKey === undefined)
      throw Error("Missing historical coverage");
    const previousEnd = old?.quotaEnd ?? (old ? state.paid_through : null);
    const previousKey = old?.quotaKey ?? previousEnd;
    const startMs = paid ? sub.start! * 1000 : null;
    const endMs = paid ? sub.end * 1000 : null;
    if (paid && previousEnd && endMs! < previousEnd && old?.operation === row.operation)
      throw Error("Regressive provider period");
    const fresh = paid && (!previousEnd || startMs! >= previousEnd);
    const doc = JSON.stringify({
      periodStart: startMs,
      quotaKey: fresh ? endMs : previousKey,
      quotaEnd: paid ? Math.max(previousEnd ?? 0, endMs!) : previousEnd,
      session: id,
      operation: row.operation,
      started: row.created_at.getTime(),
      customer,
      subscription,
      closed: sub.deleted,
      watermark: notice.created,
      plan_code: paid ? row.intended : "free",
      plan_version: 1,
      status: paid ? (scheduled ? "scheduled" : "active") : "cancelled",
      effective_from: iso(observed),
      paid_through: paid ? iso(sub.end * 1000) : null,
      next_plan: scheduled ? "free" : null,
      next_version: scheduled ? 1 : null,
      change_at: scheduled ? iso(until) : null,
      cancelled_at: paid ? null : iso(observed),
      revision,
      entitlement_version: state.entitlement_version + Number(revoked),
    });
    const proof = await attest(env.BILLING_LEDGER_SECRET ?? "", [
      org,
      stage,
      row.operation,
      notice.id,
      revision,
      doc,
    ]);
    await saveEvent(c, org, stage, row.operation, notice.id, revision, doc, proof);
    return subscription;
  });
}
