import { billingFailure } from "../billing/diagnostic";
import type { Operation } from "../do/company-usage";
import type { DatabaseClient } from "../db/client";
import { transactionEvidence, transactionOutcome } from "../db/mutation-status";
import { jobOutcome } from "../db/billing-jobs";
import { jobReceipt, mutationContext } from "./enforce";
import { usageStub } from "../do/company-usage-helpers";
import { forRoutedTenant } from "../db/router";
import type { TenantContext } from "../auth/tenant";

// Record only after the write succeeded, while loss of this RPC still forces rollback.
export async function recordMutation<T>(client: DatabaseClient, work: Promise<T>, order = false) {
  const value = await work;
  const result = value as { ok?: boolean; data?: { alreadyExisted?: boolean; orderId: string } };
  if (order && (!result.ok || result.data?.alreadyExisted)) return value;
  const { op, tenant, env } = mutationContext();
  const { db, xid } = await transactionEvidence(client);
  await usageStub(env, tenant).evidence(op, db, xid, order ? result.data!.orderId : "");
  return value;
}
export async function recordJobEvidence(client: DatabaseClient, id: string, provisional: boolean) {
  const { op, tenant, env } = jobReceipt();
  const { db, xid } = await transactionEvidence(client);
  await usageStub(env, tenant).recordJob(op, db, xid, id, provisional);
}

export async function recoverMutations(bindings: Env, tenant: TenantContext) {
  const stub = usageStub(bindings, tenant);
  const pending = await stub.pending();
  const jobs = await stub.pendingJobs();
  if (!pending.length && !jobs.length) return;
  const outcomes = await forRoutedTenant(bindings, tenant, async (client) => {
    const results: {
      op: Operation;
      status: Awaited<ReturnType<typeof transactionOutcome>>;
    }[] = [];
    for (const { db, xid, op } of pending)
      results.push({ op, status: await transactionOutcome(client, db, xid) });
    for (const job of jobs) results.push({ op: job.op, status: await jobOutcome(client, tenant, job) });
    return results;
  });
  if (outcomes.some((result) => result.status === "unknown")) billingFailure(Error("Unresolved"));
  for (const { op, status } of outcomes) if (status !== "unknown") await stub.reconcile(op, status);
}
