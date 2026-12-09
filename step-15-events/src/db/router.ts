import type { Client } from "pg";
import {
  defaultBindingForTier,
  type HyperdriveBindingName,
  type TenantContext,
  type TenantTier,
} from "../auth/tenant.ts";
import {
  DatabaseConfigurationError,
  forTenant,
  type PgClientOptions,
} from "./client.ts";

export interface TenantDatabaseBindings {
  HYPERDRIVE?: Pick<Hyperdrive, "connectionString">;
  HYPERDRIVE_ENTERPRISE?: Pick<Hyperdrive, "connectionString">;
}

/**
 * Resolve the single authorized Hyperdrive binding for the verified tenant's tier.
 * Fails closed if the binding name does not match the tier or the binding is missing.
 */
export function resolveTenantHyperdrive(
  bindings: TenantDatabaseBindings,
  tenant: Pick<TenantContext, "tier" | "dbBindingName">
): Pick<Hyperdrive, "connectionString"> {
  const expectedBinding: HyperdriveBindingName = defaultBindingForTier(
    tenant.tier as TenantTier
  );
  if (tenant.dbBindingName !== expectedBinding) {
    throw new DatabaseConfigurationError(
      `Tenant database binding mismatch for tier "${tenant.tier}".`
    );
  }

  const target =
    expectedBinding === "HYPERDRIVE_ENTERPRISE"
      ? bindings.HYPERDRIVE_ENTERPRISE
      : bindings.HYPERDRIVE;

  if (!target?.connectionString?.trim()) {
    throw new DatabaseConfigurationError(
      `Neon Postgres ${expectedBinding} is not configured.`
    );
  }

  return target;
}

/**
 * Route a tenant-scoped Postgres transaction to the shared or dedicated Hyperdrive
 * database behind one interface so tool handlers never branch on tenant tier.
 */
export async function forRoutedTenant<T>(
  bindings: TenantDatabaseBindings,
  tenant: Pick<TenantContext, "orgId" | "tier" | "dbBindingName">,
  fn: (client: Client, safeOrgId: string) => Promise<T>,
  options?: PgClientOptions
): Promise<T> {
  const hyperdrive = resolveTenantHyperdrive(bindings, tenant);
  return forTenant(hyperdrive, tenant, fn, options);
}
