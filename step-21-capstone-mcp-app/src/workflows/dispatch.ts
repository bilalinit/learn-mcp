import type { DbClient } from "../db/governance";
import { forSharedTenant, type TenantDatabaseBindings } from "../db/router";
import { poWorkflowInstanceId } from "./po-reconciler";

// Each committed PO mutation gets one durable intent. The Workflow always rereads PostgreSQL.
export async function recordPoIntent(client: DbClient, org: string, po: string, operationId: string) {
  await client.query(`INSERT INTO public.workflow_dispatch_state
    (org_id, workflow_type, entity_id, workflow_instance_id, status)
    VALUES ($1,'po_change',$2,$3,'pending_start')`, [org, operationId, po]);
}

export async function dispatchPoChanges(bindings: TenantDatabaseBindings, org: string) {
  const workflow = bindings.PURCHASE_ORDER_WORKFLOW;
  if (!workflow) return 0;
  const intents = await forSharedTenant(bindings, org, async client =>
    (await client.query<{entity_id:string; workflow_instance_id:string; lease:string}>(`WITH pending AS (
      SELECT entity_id FROM public.workflow_dispatch_state WHERE org_id=$1 AND workflow_type='po_change'
        AND (status='pending_start' OR (status IN ('failed','started') AND updated_at < now()-interval '5 minutes'))
      ORDER BY updated_at, entity_id LIMIT 3 FOR UPDATE SKIP LOCKED
    )
    UPDATE public.workflow_dispatch_state d SET status='started',updated_at=now()
    FROM pending WHERE d.org_id=$1 AND d.workflow_type='po_change' AND d.entity_id=pending.entity_id
    RETURNING d.entity_id,d.workflow_instance_id,d.updated_at::text AS lease`, [org])).rows);
  for (const intent of intents) {
    const po = intent.workflow_instance_id;
    const id = poWorkflowInstanceId(org, po);
    let status = "failed";
    try {
      await workflow.createBatch([{ id, params: { orgId: org, purchaseOrderId: po, triggeredByUserId: "system_reconciler" } }]);
      const instance = await workflow.get(id);
      const state = await instance.status();
      if (state.status === "errored" || state.status === "terminated") {
        await instance.restart();
      }
      if (state.status !== "complete") {
        await instance.sendEvent({ type: "po-changed", payload: { operationId: intent.entity_id } });
      }
      status = "completed";
    } catch {
      // A failed dispatch rotates behind outstanding work and is retried by reconciliation.
    }
    await forSharedTenant(bindings, org, client => client.query(`UPDATE public.workflow_dispatch_state
      SET status=$3, updated_at=now() WHERE org_id=$1 AND entity_id=$2
      AND workflow_type='po_change' AND status='started' AND updated_at=$4::timestamptz`, [org,intent.entity_id,status,intent.lease]));
  }
  return intents.length;
}
