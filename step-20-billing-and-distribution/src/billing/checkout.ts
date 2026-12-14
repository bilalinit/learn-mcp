export { checkoutOrigin } from "./stripe";
import { adapter, type Paid, type Settings } from "./stripe";
import { publishRoute, routeReady } from "../db/billing-routing";
import { beginSession, findSession, saveSession } from "../db/billing-checkout";
import { lockCompany, readSubscription } from "../db/subscriptions";
import { forRoutedTenant } from "../db/router";
import { lookupCompanyMemberContext } from "../auth/auth";
import type { TenantContext } from "../auth/tenant";
export async function checkout(env: Env & Settings, t: TenantContext, plan: Paid) {
  const api = adapter(env),
    stage = api.stage;
  if (!routeReady(env) || (env.BILLING_LEDGER_SECRET?.length ?? 0) < 32)
    throw Error("Missing billing configuration");
  const live = await lookupCompanyMemberContext(env.DB, t.userId, t.orgId, t.requestId);
  if (live?.role !== "admin" || live.dbBindingName !== t.dbBindingName) throw Error("Forbidden");
  const intent = await forRoutedTenant(env, live, async (c, org) => {
    await lockCompany(c, org);
    const current = await readSubscription(c, org, false, env);
    if (
      current.entitlement.plan !== "free" ||
      current.state.plan_code !== "free" ||
      (current.document && !current.document.closed)
    )
      throw Error("Existing subscription");
    const row = await findSession(c, org, stage);
    if (row && row.operation !== current.document?.operation) {
      if (!row.session_id && Date.now() - row.created_at.getTime() > 23 * 3600000)
        throw Error("Inspect pending operation");
      if (!row.session_id || row.expires_at.getTime() > Date.now()) {
        if (row.intended !== plan) throw Error("Pending checkout");
        return { op: row.operation, id: row.session_id };
      }
      const old = await api.checkout(row.intended, row.operation, row.session_id);
      if (old.status !== "expired") throw Error("Awaiting reconciliation");
    }
    return { op: await beginSession(c, org, stage, plan), id: undefined };
  });
  const current = await lookupCompanyMemberContext(env.DB, t.userId, t.orgId, t.requestId);
  if (current?.role !== "admin" || current.dbBindingName !== live.dbBindingName) throw Error("Forbidden");
  const session = await api.checkout(plan, intent.op, intent.id);
  if (session.status !== "open" || !session.url) throw Error("Awaiting verification");
  await forRoutedTenant(env, live, (c, org) =>
    saveSession(c, org, stage, intent.op, session.id, session.expires_at),
  );
  await publishRoute(env, stage, session.id, live.orgId);
  return { url: session.url, operation: intent.op };
}
