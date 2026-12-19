import type { Client } from "pg";
export type DbClient = Client;
import { validateTenantSegment, type TenantContext } from "../auth/tenant";
import { canonicalArgsHash } from "../security/confirmations";
import {
  EVENT_PAYLOAD_SCHEMAS,
  type EventDataByName,
  type EventName,
} from "../events/payloads";

export class IdempotencyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdempotencyConflictError";
  }
}

export async function executeIdempotentOperation<T>(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: {
    idempotencyKey?: string;
    operationType: string;
    args: unknown;
    ttlHours?: number;
    authorizeReplay?: () => void;
    run: (operationId: string) => Promise<T>;
  }
): Promise<{ operationId: string; replayed: boolean; result: T }> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeUserId = validateTenantSegment("userId", tenant.userId);
  const key = input.idempotencyKey?.trim();

  if (!key) {
    const operationId = `op_${crypto.randomUUID()}`;
    const result = await input.run(operationId);
    return { operationId, replayed: false, result };
  }

  const prior = await lookupOperation<T>(client, tenant, {...input, idempotencyKey:key});
  if (prior) return prior;

  const operationId = `op_${crypto.randomUUID()}`;
  const result = await input.run(operationId);
  const argsHash = await canonicalArgsHash(input.args);
  const ttlHours = input.ttlHours ?? 24 * 7;

  await client.query(
    `INSERT INTO public.operation_idempotency (
       org_id, idempotency_key, operation_id, actor_user_id, operation_type, args_hash, status, result_json, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, 'committed', $7::jsonb, now() + ($8::int * INTERVAL '1 hour'))`,
    [
      safeOrgId,
      key,
      operationId,
      safeUserId,
      input.operationType,
      argsHash,
      JSON.stringify(result),
      ttlHours,
    ]
  );

  return { operationId, replayed: false, result };
}

export async function appendApprovalHistory(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  entry: {
    entityType: string;
    entityId: string;
    entityVersion: number;
    decision: "approved" | "rejected";
    selfApproved: boolean;
    reason: string;
    snapshot: Record<string, unknown>;
  }
): Promise<string> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeUserId = validateTenantSegment("userId", tenant.userId);
  const id = `apr_${crypto.randomUUID()}`;

  await client.query(
    `INSERT INTO public.approval_history (
       org_id, id, entity_type, entity_id, entity_version, decision, actor_user_id, self_approved, reason, snapshot_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [
      safeOrgId,
      id,
      entry.entityType,
      entry.entityId,
      entry.entityVersion,
      entry.decision,
      safeUserId,
      entry.selfApproved,
      entry.reason,
      JSON.stringify(entry.snapshot),
    ]
  );
  return id;
}

export async function appendBusinessAuditLog(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId" | "businessRole">,
  entry: {
    action: string;
    entityType: string;
    entityId: string;
    reason?: string;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
  }
): Promise<string> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeUserId = validateTenantSegment("userId", tenant.userId);
  const id = `aud_${crypto.randomUUID()}`;

  await client.query(
    `INSERT INTO public.business_audit_log (
       org_id, id, actor_user_id, actor_role, action, entity_type, entity_id, reason, before_json, after_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb)`,
    [
      safeOrgId,
      id,
      safeUserId,
      tenant.businessRole,
      entry.action,
      entry.entityType,
      entry.entityId,
      entry.reason ?? null,
      entry.before ? JSON.stringify(entry.before) : null,
      entry.after ? JSON.stringify(entry.after) : null,
    ]
  );
  return id;
}

export async function enqueueSemanticOutboxEvent<N extends EventName>(
  client: Client,
  orgId: string,
  eventType: N,
  subjectId: string,
  dedupeKey: string,
  payload: EventDataByName[N]
): Promise<number | null> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const validated = EVENT_PAYLOAD_SCHEMAS[eventType].safeParse(payload);
  if (!validated.success) {
    throw new Error(`Invalid outbox payload for ${eventType}.`);
  }

  const res = await client.query<{ seq: number | string }>(
    `INSERT INTO public.event_outbox (
       org_id, event_type, subject_id, dedupe_key, payload
     ) VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (org_id, event_type, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
     RETURNING seq`,
    [safeOrgId, eventType, subjectId, dedupeKey, JSON.stringify(validated.data)]
  );
  const row = res.rows[0];
  return row ? Number(row.seq) : null;
}

export async function upsertWorkflowDispatchState(
  client: Client,
  orgId: string,
  input: {
    workflowType: string;
    entityId: string;
    status: "pending_start" | "started" | "completed" | "failed";
    workflowInstanceId?: string | null;
    lastError?: string | null;
  }
): Promise<void> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  await client.query(
    `INSERT INTO public.workflow_dispatch_state (
       org_id, workflow_type, entity_id, workflow_instance_id, status, last_error, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (org_id, workflow_type, entity_id) DO UPDATE SET
       workflow_instance_id = COALESCE(EXCLUDED.workflow_instance_id, workflow_dispatch_state.workflow_instance_id),
       status = EXCLUDED.status,
       last_error = EXCLUDED.last_error,
       updated_at = now()`,
    [
      safeOrgId,
      input.workflowType,
      input.entityId,
      input.workflowInstanceId ?? null,
      input.status,
      input.lastError ?? null,
    ]
  );
}

// Reconcile a lost response before reviewing state the operation itself changed.
export async function lookupOperation<T>(
  client: Client, tenant: Pick<TenantContext,"orgId"|"userId">,
  input: {idempotencyKey:string; operationType:string; args:unknown; authorizeReplay?:()=>void}
) {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeUserId = validateTenantSegment("userId", tenant.userId);
  const key = input.idempotencyKey;
  // Serialize concurrent requests for the same (org_id, idempotency_key), even when
  // no row exists yet. Released automatically on COMMIT or ROLLBACK.
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [
    safeOrgId,
    key,
  ]);

  const argsHash = await canonicalArgsHash(input.args);
  const existing = await client.query<{
    operation_id: string;
    actor_user_id: string;
    operation_type: string;
    args_hash: string;
    result_json: T;
    expired: boolean;
  }>(
    `SELECT
       operation_id,
       actor_user_id,
       operation_type,
       args_hash,
       result_json,
       (expires_at <= now()) AS expired
     FROM public.operation_idempotency
     WHERE org_id = $1 AND idempotency_key = $2
     FOR UPDATE`,
    [safeOrgId, key]
  );

  const row = existing.rows[0];
  if (row) {
    if (row.actor_user_id !== safeUserId) {
      throw new IdempotencyConflictError(
        `Idempotency key "${key}" belongs to another actor and cannot be replayed or reused.`
      );
    }
    if (row.operation_type !== input.operationType || row.args_hash !== argsHash) {
      throw new IdempotencyConflictError(
        `Idempotency key "${key}" was already used for a different operation or arguments.`
      );
    }
    if (row.expired) {
      throw new IdempotencyConflictError(
        `Idempotency key "${key}" has expired and cannot be replayed or re-executed.`
      );
    }
    input.authorizeReplay?.();
    return {
      operationId: row.operation_id,
      replayed: true,
      result: row.result_json,
    };
  }

  return undefined;
}
