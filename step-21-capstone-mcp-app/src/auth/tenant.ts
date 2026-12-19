import type { JWTPayload } from "jose";
import { captureTraceOrigin, type TraceOrigin } from "../observability/trace.ts";

export const ORG_ID_CLAIM = "https://stockroom.example/org_id";

/** Better Auth organization roles (authentication/org administration). */
export const AUTH_ROLES = ["owner", "admin", "member"] as const;
export type AuthRole = (typeof AUTH_ROLES)[number];

/** Stockroom Inventory domain roles (business authorization). */
export const BUSINESS_ROLES = [
  "owner",
  "warehouse_supervisor",
  "warehouse_staff",
  "purchasing_officer",
  "administrator",
] as const;
export type BusinessRole = (typeof BUSINESS_ROLES)[number];

/** Roles assignable via company invitations (ownership transfer is excluded). */
export const INVITABLE_BUSINESS_ROLES = [
  "warehouse_supervisor",
  "warehouse_staff",
  "purchasing_officer",
  "administrator",
] as const;
export type InvitableBusinessRole = (typeof INVITABLE_BUSINESS_ROLES)[number];

export const TENANT_TIERS = ["shared"] as const;
export const HYPERDRIVE_BINDING_NAMES = ["HYPERDRIVE"] as const;

export type TenantTier = (typeof TENANT_TIERS)[number];
export type HyperdriveBindingName = (typeof HYPERDRIVE_BINDING_NAMES)[number];

export interface TenantScope {
  orgId: string;
  userId: string;
}

export interface TenantContext extends TenantScope {
  authRole: AuthRole;
  businessRole: BusinessRole;
  tier: TenantTier;
  dbBindingName: HyperdriveBindingName;
  requestId: string;
  userName: string;
  companyName: string;
}

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
  traceOrigin?: TraceOrigin;
}

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const MAX_TENANT_SEGMENT_LENGTH = 128;

/**
 * Validate a tenant identifier or key segment (`orgId`, `userId`, `requestId`, or KV key part)
 * before using it in tenant-scoped lookups, keys, or storage paths.
 */
export function validateTenantSegment(label: string, value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== value ||
    trimmed.length > MAX_TENANT_SEGMENT_LENGTH
  ) {
    throw new TypeError(
      `${label} must be a trimmed string between 1 and ${MAX_TENANT_SEGMENT_LENGTH} characters.`
    );
  }
  if (
    trimmed.includes(":") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /\s/.test(trimmed) ||
    CONTROL_CHAR_REGEX.test(trimmed)
  ) {
    throw new TypeError(
      `${label} contains disallowed delimiter or control characters.`
    );
  }
  return trimmed;
}

/**
 * Parse Better Auth organization role strictly without collapsing `owner` into `admin`.
 */
export function normalizeAuthRole(role: unknown): AuthRole | null {
  if (role === "owner" || role === "admin" || role === "member") {
    return role;
  }
  return null;
}

/**
 * Parse Stockroom Inventory business role strictly.
 */
export function normalizeBusinessRole(role: unknown): BusinessRole | null {
  if (
    role === "owner" ||
    role === "warehouse_supervisor" ||
    role === "warehouse_staff" ||
    role === "purchasing_officer" ||
    role === "administrator"
  ) {
    return role;
  }
  return null;
}

/**
 * Parse an invitable Stockroom Inventory business role (excludes `owner`).
 */
export function normalizeInvitableBusinessRole(
  role: unknown
): InvitableBusinessRole | null {
  if (
    role === "warehouse_supervisor" ||
    role === "warehouse_staff" ||
    role === "purchasing_officer" ||
    role === "administrator"
  ) {
    return role;
  }
  return null;
}

/**
 * Map each business role to its exact required Better Auth organization role.
 * - owner -> owner
 * - administrator -> admin
 * - warehouse_supervisor | warehouse_staff | purchasing_officer -> member
 */
export function expectedAuthRoleForBusinessRole(businessRole: BusinessRole): AuthRole {
  switch (businessRole) {
    case "owner":
      return "owner";
    case "administrator":
      return "admin";
    case "warehouse_supervisor":
    case "warehouse_staff":
    case "purchasing_officer":
      return "member";
  }
}

/**
 * Verify that the Better Auth `member.role` and `company_member_roles.business_role`
 * match the approved mapping. Any discrepancy fails closed.
 */
export function isConsistentRolePair(
  authRole: AuthRole,
  businessRole: BusinessRole
): boolean {
  return expectedAuthRoleForBusinessRole(businessRole) === authRole;
}

export function normalizeTenantTier(tier: unknown): TenantTier | null {
  return tier === "shared" ? "shared" : null;
}

export function normalizeHyperdriveBindingName(
  bindingName: unknown
): HyperdriveBindingName | null {
  return bindingName === "HYPERDRIVE" ? "HYPERDRIVE" : null;
}

export function defaultBindingForTier(_tier: TenantTier): HyperdriveBindingName {
  return "HYPERDRIVE";
}

/**
 * Extract `userId` and `orgId` strictly from verified JWT access-token claims.
 */
export function extractVerifiedTenantClaims(
  claims: JWTPayload
): TenantScope | null {
  try {
    const userId = validateTenantSegment("sub", claims.sub);
    const orgId = validateTenantSegment(ORG_ID_CLAIM, claims[ORG_ID_CLAIM]);
    return { orgId, userId };
  } catch {
    return null;
  }
}

/**
 * Build a strictly company-scoped Workers KV key (`org:<orgId>:<part1>:...`).
 */
export function tenantKey(
  ctx: Pick<TenantScope, "orgId"> | string,
  ...parts: string[]
): string {
  const rawOrgId = typeof ctx === "string" ? ctx : ctx.orgId;
  const safeOrgId = validateTenantSegment("orgId", rawOrgId);
  if (parts.length === 0) {
    throw new TypeError("tenantKey requires at least one key suffix segment.");
  }
  const safeParts = parts.map((part, idx) =>
    validateTenantSegment(`keyPart[${idx}]`, part)
  );
  return `org:${safeOrgId}:${safeParts.join(":")}`;
}

/**
 * Build a strictly tenant-scoped Durable Object name from verified IDs
 * (`org:<orgId>:user:<userId>` for per-user state, or `org:<orgId>` for company-wide state).
 */
export function tenantObjectName(
  ctx: Pick<TenantScope, "orgId"> & Partial<Pick<TenantScope, "userId">>,
  scope: "user" | "company" = "user"
): string {
  const safeOrgId = validateTenantSegment("orgId", ctx.orgId);
  if (scope === "company") {
    return `org:${safeOrgId}`;
  }
  const safeUserId = validateTenantSegment("userId", ctx.userId);
  return `org:${safeOrgId}:user:${safeUserId}`;
}

/**
 * Create the tenant envelope carried by background queue messages, Workflow params,
 * and events so handlers can re-verify live membership before acting.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">
): TenantEnvelope {
  const traceOrigin = captureTraceOrigin();
  return {
    ...(traceOrigin ? { traceOrigin } : {}),
    orgId: validateTenantSegment("orgId", ctx.orgId),
    userId: validateTenantSegment("userId", ctx.userId),
    requestId: validateTenantSegment("requestId", ctx.requestId),
  };
}
