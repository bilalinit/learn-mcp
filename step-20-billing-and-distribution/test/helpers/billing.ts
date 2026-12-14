import { withPgClient, forTenantOnClient, type DatabaseClient } from "../../src/db/client";
import { insertCatalogue } from "../../src/db/billing-plans";

// Existing delivery suites exercise multiple jobs in one company. Give their
// synthetic tenants real paid capacity, without bypassing runtime enforcement.
export async function paidFixture(url: string, ...orgs: string[]) {
  await withPgClient(url, async (c) => {
    for (const org of orgs)
      await forTenantOnClient(c, org, async () => {
        await insertCatalogue(c, org);
        await c.query(
          `INSERT INTO public.company_subscriptions
        (org_id,plan_code,status,paid_through,stripe_customer_id,stripe_subscription_id)
        VALUES ($1,'pro','active',now()+interval '1 day',$1,$1)`,
          [org],
        );
      });
  });
}
export async function clearBilling(c: DatabaseClient, org: string) {
  await c.query("DELETE FROM public.company_subscriptions WHERE org_id=$1", [org]);
  await c.query("DELETE FROM public.billing_plans WHERE org_id=$1", [org]);
}
export async function reportFixture(c: DatabaseClient, org: string, id: string, user: string) {
  await c.query(
    `INSERT INTO public.billing_job_entitlements
    (org_id,operation_id,requester,operation_digest,issued_ms,kind,report_id,period,entitlement_version,paid)
    SELECT org_id,gen_random_uuid(),$2,repeat('a',64),1,'report',$3,date_trunc('month',now())::date,
    entitlement_version,plan_code<>'free' FROM public.company_subscriptions WHERE org_id=$1
    ON CONFLICT DO NOTHING`,
    [org, user, id],
  );
}

import { enforceBilling } from "../../src/billing/enforce";
import { usageAuthority } from "../../src/do/company-usage-helpers";
import type { TenantContext } from "../../src/auth/tenant";

export async function billedReport<T>(
  env: Env,
  tenant: TenantContext,
  tool: "start_sales_report" | "generate_sales_report",
  work: () => Promise<T>,
  args: unknown = { reportYear: 2026 },
) {
  let outcome: { value: T } | undefined;
  const response = await enforceBilling(
    {
      tenant,
      env,
      scopes: ["tools:write"],
      live: async () => tenant,
      authority: (t) => usageAuthority(env, t),
    },
    tool,
    "report",
    args,
    async () => {
      outcome = { value: await work() };
      return { content: [] };
    },
  );
  if (!outcome || response.isError) throw Error("Report billing failed");
  return outcome.value;
}

export async function cancelFixture(url: string, org: string) {
  await withPgClient(url, (c) =>
    forTenantOnClient(c, org, async () => {
      const result = await c.query(
        "UPDATE public.company_subscriptions SET plan_code='free',status='cancelled',effective_from=now(),cancelled_at=now(),paid_through=NULL,stripe_customer_id=NULL,stripe_subscription_id=NULL,revision=revision+1,entitlement_version=entitlement_version+1 WHERE org_id=$1 AND status='active'",
        [org],
      );
      if (result.rowCount !== 1) throw Error("Missing paid fixture");
    }),
  );
}
