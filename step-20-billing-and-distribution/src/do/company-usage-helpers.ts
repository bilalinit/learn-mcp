import { tenantObjectName, validateTenantSegment, type TenantContext } from "../auth/tenant.ts";
import { canonicalArgsHash } from "../security/confirmations.ts";
import { getSubscription } from "../db/subscriptions.ts";
import type { TenantDatabaseBindings } from "../db/router.ts";
import type { Operation, Grant, Kind } from "./company-usage.ts";


export function usageStub(env: Env, tenant: Pick<TenantContext,"orgId"|"userId">) {
  validateTenantSegment("userId", tenant.userId);
  return env.COMPANY_USAGE.getByName(tenantObjectName(tenant, "company"));
}

// Invoke only after the existing guard, live authorization and any confirmation.
// Input must be validated semantic JSON. Never accept a retry token from tool arguments.
export async function operationFor(env: Env, tenant: TenantContext, tool: string,
  kind: Kind, args: unknown, previous?: Operation): Promise<Operation> {
  const scope = usageStub(env, tenant).id.toString();
  const nonce = previous?.nonce ?? crypto.randomUUID();
  const issued = previous?.issued ?? Date.now();
  const digest = await canonicalArgsHash([scope,tenant.userId,tool,kind,args,nonce,issued]);
  if (previous && (previous.digest !== digest || previous.kind !== kind || previous.scope !== scope))
    throw Error("Operation identity mismatch");
  return {scope, nonce, issued, kind, digest};
}

export async function usageAuthority(env: Env & TenantDatabaseBindings, tenant: TenantContext) {
  const stub = usageStub(env,tenant);
  const {entitlement, observed} = await getSubscription(env,tenant);
  const grant: Grant = {...entitlement, observed, scope: stub.id.toString()};
  return {stub, grant};
}

// Refresh from Neon immediately before the side effect. If the response is lost,
// a second dispatch is rejected and the caller must reconcile the original receipt.
export async function authorizeDispatch(env: Env & TenantDatabaseBindings, tenant: TenantContext,
  tool: string, args: unknown, original: Operation) {
  const op = await operationFor(env,tenant,tool,original.kind,args,original);
  const {stub,grant} = await usageAuthority(env,tenant);
  return stub.reconcile(op,"dispatch",grant);
}

export type AccountingOutcome = "confirmation" | "declined" | "invalid" | "unauthorized" |
  "get_my_plan" | "upgrade_plan" | "preflight_failed" | "success" | "accepted" |
  "failed_after_start" | "redelivery" | "retry" | "unknown";
export const accountingPolicy = {
  confirmation:"free", declined:"free", invalid:"free", unauthorized:"free",
  get_my_plan:"free", upgrade_plan:"free", preflight_failed:"release",
  success:"commit", accepted:"commit", failed_after_start:"commit",
  redelivery:"reuse", retry:"reuse", unknown:"reconcile",
} as const satisfies Record<AccountingOutcome, "free"|"release"|"commit"|"reuse"|"reconcile">;
