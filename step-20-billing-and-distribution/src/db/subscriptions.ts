import { latest, verifiedState } from "./billing-checkout.ts";
import type { DatabaseClient } from "./client.ts";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant.ts";
import { forRoutedTenant, type TenantDatabaseBindings } from "./router.ts";
import { catalogueSql, insertCatalogue, verifyCatalogue, plans, planCodes } from "./billing-plans.ts";

const code = z.enum(planCodes);
const instant = z
  .string()
  .transform((value) => Date.parse(value))
  .pipe(z.int().nonnegative());
const subscription = z.object({
  plan_code: code,
  plan_version: z.literal(1),
  status: z.enum(["free", "active", "scheduled", "cancelled"]),
  effective_from: instant,
  paid_through: instant.nullable(),
  next_plan: code.nullable(),
  next_version: z.literal(1).nullable(),
  change_at: instant.nullable(),
  cancelled_at: instant.nullable(),
  revision: z.int().positive(),
  entitlement_version: z.int().positive(),
});
const evidence = subscription.extend({
  periodStart: z.int().nonnegative().nullable().optional(),
  quotaKey: z.int().positive().nullable().optional(),
  quotaEnd: z.int().positive().nullable().optional(),
  operation: z.uuid(),
  session: z.string().regex(/^cs_test_\w+$/),
  customer: z.string().regex(/^cus_\w+$/),
  subscription: z.string().regex(/^sub_\w+$/),
  closed: z.boolean(),
  watermark: z.int().nonnegative(),
  started: z.int().nonnegative(),
});
export type Subscription = z.infer<typeof subscription>;

export function effectiveEntitlement(s: Subscription, now: number) {
  const paid = s.plan_code !== "free";
  const scheduled = s.status === "scheduled";
  if (
    !Number.isSafeInteger(now) ||
    s.effective_from > now ||
    s.entitlement_version > s.revision ||
    paid !== (scheduled || s.status === "active") ||
    paid !== (s.paid_through !== null) ||
    (s.status === "cancelled" ? s.cancelled_at !== s.effective_from : s.cancelled_at !== null) ||
    (s.paid_through !== null && s.paid_through <= s.effective_from) ||
    scheduled !== (s.next_plan !== null) ||
    scheduled !== (s.next_version !== null) ||
    scheduled !== (s.change_at !== null) ||
    (scheduled &&
      (s.change_at! <= s.effective_from ||
        s.change_at! > s.paid_through! ||
        plans[s.next_plan!].cents >= plans[s.plan_code].cents))
  )
    throw Error("Invalid company subscription");

  const expired = paid && now >= s.paid_through!;
  const changed = scheduled && now >= s.change_at!;
  const plan = expired ? "free" : changed ? s.next_plan! : s.plan_code;
  return {
    plan,
    revision: s.revision,
    version: s.entitlement_version,
    phase: expired ? 2 : changed ? 1 : 0,
    validUntil: expired ? null : scheduled && !changed ? s.change_at : s.paid_through,
  };
}
export type Entitlement = ReturnType<typeof effectiveEntitlement> & {
  previousPaidKey?: number;
  cycle?: { key: number; start?: number; end: number; cancels?: boolean };
};

export function getSubscription(bindings: TenantDatabaseBindings, tenant: TenantContext) {
  return forRoutedTenant(bindings, tenant, (client, org) => readSubscription(client, org, true));
}

// Take this transaction lock before reading the subscription and hold through the business write.
export async function lockedEntitlement(client: DatabaseClient, org: string) {
  await lockCompany(client, org);
  const { entitlement, state, document } = await readSubscription(client, org, false);
  return {
    ...entitlement,
    awaitingRenewal: !!document && state.status === "active" && entitlement.phase === 2,
  };
}

export async function readSubscription(
  client: DatabaseClient,
  org: string,
  initialize: boolean,
  config?: { WORKER_NAME?: string; BILLING_LEDGER_SECRET?: string },
) {
  // One consistent read on the normal path. Keep provider identifiers out of the result.
  const read = async () =>
    (
      await client.query(
        `SELECT (${catalogueSql}) AS catalogue,
      (SELECT jsonb_build_object('plan_code',plan_code,'plan_version',plan_version,'status',status,
        'effective_from',effective_from,'paid_through',paid_through,'next_plan',next_plan,
        'next_version',next_version,'change_at',change_at,'cancelled_at',cancelled_at,
        'revision',revision,'entitlement_version',entitlement_version)
       FROM public.company_subscriptions WHERE org_id=$1) AS state,
      clock_timestamp() AS observed`,
        [org],
      )
    ).rows[0];
  let row = await read();
  if (initialize && row.state === null && row.catalogue === null) {
    await insertCatalogue(client, org);
    await client.query(
      "INSERT INTO public.company_subscriptions(org_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [org],
    );
    row = await read();
  }
  verifyCatalogue(row.catalogue);
  const entry = await latest(client, org);
  let document;
  if (entry) {
    const runtime =
      config ??
      ((await import("cloudflare:workers")).env as typeof config & {
        WORKER_NAME?: string;
        BILLING_LEDGER_SECRET?: string;
      });
    const stage =
      runtime.WORKER_NAME === "learn-mcp-step-20"
        ? "production"
        : runtime.WORKER_NAME === "learn-mcp-step-20-staging"
          ? "staging"
          : "";
    document = await verifiedState(entry, org, stage, runtime.BILLING_LEDGER_SECRET ?? "");
    evidence.parse(document);
    if (document.operation !== entry.operation) throw Error("Mismatched billing operation");
    if (document.revision !== entry.revision || document.revision <= row.state.revision)
      throw Error("Conflicting authority");
  }
  const state = subscription.parse(document ?? row.state);
  const observed: number = row.observed.getTime();
  const entitlement: Entitlement = effectiveEntitlement(state, observed);
  if (entitlement.plan === "free" && document?.quotaKey) entitlement.previousPaidKey = document.quotaKey;
  if (entitlement.plan !== "free") {
    const end = state.paid_through!;
    const start = document?.periodStart ?? undefined;
    if (start !== undefined && (start > observed || start >= end))
      throw Error("Invalid paid period");
    // Legacy signed entries prove the end, never infer their start from event time.
    entitlement.cycle = { key: document?.quotaKey ?? end, start, end, cancels: state.status === "scheduled" };
  }
  return { state, document, observed, entitlement };
}

export async function lockCompany(c: DatabaseClient, org: string) {
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,202002))", [org]);
}
