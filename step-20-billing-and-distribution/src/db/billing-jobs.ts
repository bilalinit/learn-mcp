import { transactionOutcome } from "./mutation-status.ts";
import type { DatabaseClient } from "./client.ts";
import { lockCompany, lockedEntitlement } from "./subscriptions.ts";
import type { Grant, Operation } from "../do/company-usage.ts";
import type { TenantContext } from "../auth/tenant.ts";

type Actor = Pick<TenantContext, "orgId" | "userId">;
type Job = "report" | "import";
type Receipt = { op: Operation; grant: Grant; period: string; tenant: Actor };

export async function acceptJob(
  client: DatabaseClient,
  actor: Actor,
  kind: Job,
  id: string,
  receipt: Receipt,
) {
  const { grant, op, period, tenant } = receipt;
  if (
    actor.orgId !== tenant.orgId ||
    actor.userId !== tenant.userId ||
    op.kind !== kind ||
    op.scope !== grant.scope
  )
    throw Error("Job identity mismatch");
  const current = await lockedEntitlement(client, actor.orgId);
  if (
    current.revision !== grant.revision ||
    current.version !== grant.version ||
    current.phase !== grant.phase ||
    current.plan !== grant.plan
  )
    throw Error("Job authority changed");
  await client.query(
    `INSERT INTO public.billing_job_entitlements
    (org_id,operation_id,requester,operation_digest,issued_ms,kind,report_id,import_id,period,entitlement_version,paid)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      actor.orgId,
      op.nonce,
      actor.userId,
      op.digest,
      op.issued,
      kind,
      kind === "report" ? id : null,
      kind === "import" ? id : null,
      // 0020 stores the admission month. The operation nonce links the exact DO period.
      (period.startsWith("paid:") ? new Date(op.issued).toISOString().slice(0, 7) : period) + "-01",
      grant.version,
      grant.plan !== "free",
    ],
  );
}

const predicate = "org_id=$1 AND requester=$2 AND kind=$3 AND COALESCE(report_id,import_id)=$4";
export async function finishJob(
  client: DatabaseClient,
  actor: Actor,
  kind: Job,
  id: string,
  reason?: string,
) {
  await client.query(
    `UPDATE public.billing_job_entitlements SET state=$5,reason=$6,updated_at=clock_timestamp()
    WHERE ${predicate} AND state IN ('accepted','running')`,
    [actor.orgId, actor.userId, kind, id, reason ? "stopped" : "completed", reason ?? null],
  );
}

export async function recordDispatch(
  client: DatabaseClient,
  actor: Actor,
  kind: Job,
  id: string,
  dispatch: "sent" | "uncertain",
) {
  await client.query(
    `UPDATE public.billing_job_entitlements SET dispatch=$5,updated_at=clock_timestamp()
    WHERE ${predicate} AND dispatch='pending'`,
    [actor.orgId, actor.userId, kind, id, dispatch],
  );
}

export class RenewalPending extends Error {}
// Called inside the routed transaction that performs the effect. A refusal must commit.
export async function verifyJobEntitlement(client: DatabaseClient, actor: Actor, kind: Job, id: string) {
  await lockCompany(client, actor.orgId);
  const args = [actor.orgId, actor.userId, kind, id];
  const row = (
    await client.query(
      `SELECT entitlement_version,paid,state FROM public.billing_job_entitlements
    WHERE ${predicate} FOR UPDATE`,
      args,
    )
  ).rows[0];
  if (!row || row.state === "stopped" || row.state === "completed") return false;
  const current = await lockedEntitlement(client, actor.orgId);
  if (row.paid && row.entitlement_version === current.version && current.awaitingRenewal)
    throw new RenewalPending("Awaiting verified renewal");
  if (row.entitlement_version !== current.version || (row.paid && current.plan === "free")) {
    await finishJob(client, actor, kind, id, "entitlement_revoked");
    return false;
  }
  if (row.state === "accepted")
    await client.query(
      `UPDATE public.billing_job_entitlements
    SET state='running',updated_at=clock_timestamp() WHERE ${predicate}`,
      args,
    );
  return true;
}

// Only reconstruct a receipt under the same company and requester.
export async function reportOperation(client: DatabaseClient, actor: Actor, id: string) {
  const row = (
    await client.query(
      `SELECT operation_id,operation_digest,issued_ms,state
    FROM public.billing_job_entitlements WHERE ${predicate}`,
      [actor.orgId, actor.userId, "report", id],
    )
  ).rows[0];
  if (!row) return null;
  return {
    nonce: String(row.operation_id),
    digest: String(row.operation_digest),
    issued: Number(row.issued_ms),
    kind: "report" as const,
    state: String(row.state),
  };
}


type JobEvidence = {
  op: Operation;
  db: string | null;
  xid: string | null;
  reference: string | null;
  tool: string | null;
};

// A committed transaction alone does not prove which job was admitted.
export async function jobOutcome(client: DatabaseClient, actor: Actor, evidence: JobEvidence) {
  const {op, db, xid, reference, tool} = evidence;
  if (op.kind === "call") return "unknown";
  const result = await client.query(
    `SELECT requester, kind, operation_digest, issued_ms, state,
            COALESCE(report_id,import_id) AS job, current_database() AS db
       FROM public.billing_job_entitlements WHERE org_id=$1 AND operation_id=$2`,
    [actor.orgId, op.nonce],
  );
  const row = result.rows[0];
  if (!row) {
    if (db && xid && await transactionOutcome(client,db,xid) === "not_started")
      return "not_started";
    return "unknown";
  }
  if (row.requester !== actor.userId || row.kind !== op.kind || row.operation_digest !== op.digest ||
      Number(row.issued_ms) !== op.issued || !row.job || (db && db !== row.db) ||
      (reference && reference !== row.job)) return "unknown";
  // A Workflow checks access before prompting. Running alone cannot prove consent.
  if (op.kind === "report" && tool !== "report" &&
      row.state !== "completed") return "unknown";
  return "accepted";
}
