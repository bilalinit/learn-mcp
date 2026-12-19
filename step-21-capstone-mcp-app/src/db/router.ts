import {
  type DatabaseClient,
  forTenant,
} from "./client";
import type { TenantContext } from "../auth/tenant";

export interface TenantDatabaseBindings {
  PURCHASE_ORDER_WORKFLOW?: Workflow<import("../workflows/po-reconciler").PurchaseOrderWorkflowParams>;
  EVENTS_QUEUE?: Queue;
  HYPERDRIVE?: Pick<Hyperdrive, "connectionString">;
}

/**
 * Route a tenant-scoped Postgres operation to the shared Neon database (`HYPERDRIVE`).
 * Sets `app.tenant_id` inside a transaction so PostgreSQL forced RLS enforces tenant isolation.
 */
export async function forSharedTenant<T>(
  bindings: TenantDatabaseBindings,
  tenant: Pick<TenantContext, "orgId"> | string,
  fn: (client: DatabaseClient) => Promise<T>
): Promise<T> {
  return forTenant(bindings.HYPERDRIVE, tenant, (client) => fn(client));
}
