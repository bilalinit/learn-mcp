import type { Client } from "pg";
import { type TenantContext, validateTenantSegment } from "../auth/tenant";
import { SALES_REPORT_STEPS } from "../workflows/report";

function safeOrgId(tenant: Pick<TenantContext, "orgId">): string {
  return validateTenantSegment("orgId", tenant.orgId);
}

function safeRunId(runId: string): string {
  return validateTenantSegment("runId", runId);
}

/**
 * Persist the elicitation a long report is waiting on. The request is stored
 * server-side (never taken from the client) so `tasks/get` can surface it and
 * `tasks/update` can match the answer to the exact outstanding key.
 */
export async function saveInputRequest(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; key: string; request: Record<string, unknown> }
): Promise<string | null> {
  const result = await client.query<{ current_step: string }>(
    `UPDATE public.sales_reports
     SET input_request_key = $3,
         input_request_json = $4::jsonb,
         input_response_json = NULL,
         current_step = $5,
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
       AND status IN ('queued', 'running')
     RETURNING current_step`,
    [
      safeOrgId(tenant),
      safeRunId(input.runId),
      validateTenantSegment("input request key", input.key),
      JSON.stringify(input.request),
      SALES_REPORT_STEPS.awaitingConfirmation,
    ]
  );
  return result.rows[0]?.current_step ?? null;
}

/**
 * Record the user's answer to the outstanding input request. The key must
 * match and an answer can be recorded only once, so a duplicate tasks/update
 * is a no-op.
 */
export async function recordInputResponse(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; key: string; response: Record<string, unknown> }
): Promise<string | null> {
  const result = await client.query<{ input_request_key: string }>(
    `UPDATE public.sales_reports
     SET input_response_json = $4::jsonb,
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
       AND input_request_key = $3
       AND input_response_json IS NULL
       AND status IN ('queued', 'running')
       AND current_step = 'awaiting_confirmation'
     RETURNING input_request_key`,
    [
      safeOrgId(tenant),
      safeRunId(input.runId),
      validateTenantSegment("input request key", input.key),
      JSON.stringify(input.response),
    ]
  );
  return result.rows[0]?.input_request_key ?? null;
}

/**
 * Release a claimed answer when the Workflow notification failed, so the
 * client's retry can claim it again. Scoped to the same key and company.
 */
export async function clearInputResponse(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; key: string }
): Promise<void> {
  await client.query(
    `UPDATE public.sales_reports
     SET input_response_json = NULL,
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
       AND input_request_key = $3
       AND input_response_json IS NOT NULL`,
    [
      safeOrgId(tenant),
      safeRunId(input.runId),
      validateTenantSegment("input request key", input.key),
    ]
  );
}

/**
 * Mark a task cancelled. Terminal runs are never overwritten, so a cancel
 * that races a publish cannot resurrect or hide the published report.
 */
export async function cancelSalesReport(
  client: Client,
  tenant: Pick<TenantContext, "orgId">,
  input: { runId: string; reason: string }
): Promise<string | null> {
  const reason = input.reason.trim().slice(0, 500);
  if (reason.length === 0) {
    throw new Error("A cancellation reason is required.");
  }
  const result = await client.query<{ status: string }>(
    `UPDATE public.sales_reports
     SET status = 'cancelled',
         cancel_reason = $3,
         current_step = $4,
         updated_at = now()
     WHERE org_id = $1 AND run_id = $2
       AND status NOT IN ('published', 'refused', 'failed', 'timed_out', 'cancelled')
     RETURNING status`,
    [safeOrgId(tenant), safeRunId(input.runId), reason, SALES_REPORT_STEPS.cancelled]
  );
  return result.rows[0]?.status ?? null;
}
