import {
  type Capability,
  canViewCustomerIdentity,
  canViewSupplierPrices,
  hasCapability,
  redactConfidentialPricing,
} from "../auth/permissions";
import type { TenantContext } from "../auth/tenant";

export class DomainAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainAuthorizationError";
  }
}

export class DomainConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainConflictError";
  }
}

export class DomainNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainNotFoundError";
  }
}

export class DomainValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainValidationError";
  }
}

export function requireCapability(
  tenant: Pick<TenantContext, "businessRole" | "companyName">,
  capability: Capability,
  actionLabel: string
): void {
  if (!hasCapability(tenant, capability)) {
    throw new DomainAuthorizationError(
      `Forbidden: role "${tenant.businessRole}" in "${tenant.companyName}" cannot ${actionLabel} (requires "${capability}").`
    );
  }
}

export function canViewCustomerPhone(tenant: Pick<TenantContext, "businessRole">) {
  return tenant.businessRole === "owner" || tenant.businessRole === "warehouse_supervisor";
}

export function projectCustomerForRole(
  customer: { id: string; name: string; area: string; phone: string; isActive: boolean },
  tenant: Pick<TenantContext, "businessRole">
) {
  if (!canViewCustomerIdentity(tenant)) {
    return {
      id: customer.id,
      isActive: customer.isActive,
    };
  }
  return {
    id: customer.id,
    name: customer.name,
    area: customer.area,
    ...(canViewCustomerPhone(tenant)
      ? { phone: customer.phone }
      : {}),
    isActive: customer.isActive,
  };
}

export function projectPurchasingRecordForRole<T extends Record<string, unknown>>(
  record: T,
  tenant: Pick<TenantContext, "businessRole">
): Partial<T> {
  if (canViewSupplierPrices(tenant)) {
    return record;
  }
  return redactConfidentialPricing(record, tenant);
}
