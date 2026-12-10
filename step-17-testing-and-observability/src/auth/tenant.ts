import type { JWTPayload } from "jose";
import { captureTraceOrigin, type TraceOrigin } from "../observability/trace.ts";

export const ORG_ID_CLAIM = "https://stockroom.example/org_id";
export const COMPANY_ROLES = ["admin", "member"] as const;
export const TENANT_TIERS = ["shared", "enterprise"] as const;
export const HYPERDRIVE_BINDING_NAMES = [
  "HYPERDRIVE",
  "HYPERDRIVE_ENTERPRISE",
] as const;

export type CompanyRole = (typeof COMPANY_ROLES)[number];
export type TenantTier = (typeof TENANT_TIERS)[number];
export type HyperdriveBindingName = (typeof HYPERDRIVE_BINDING_NAMES)[number];

export interface TenantScope {
  orgId: string;
  userId: string;
}

export interface TenantContext extends TenantScope {
  role: CompanyRole;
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
 * Rejects empty values, colons, path separators, whitespace, and control characters
 * so an untrusted ID can never cross tenant boundaries.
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

export function normalizeCompanyRole(role: unknown): CompanyRole | null {
  if (role === "admin" || role === "owner") {
    return "admin";
  }
  if (role === "member") {
    return "member";
  }
  return null;
}

export function normalizeTenantTier(tier: unknown): TenantTier | null {
  if (tier === "shared" || tier === "enterprise") {
    return tier;
  }
  return null;
}

export function normalizeHyperdriveBindingName(
  bindingName: unknown
): HyperdriveBindingName | null {
  if (bindingName === "HYPERDRIVE" || bindingName === "HYPERDRIVE_ENTERPRISE") {
    return bindingName;
  }
  return null;
}

export function defaultBindingForTier(tier: TenantTier): HyperdriveBindingName {
  return tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
}

/**
 * Extract `userId` and `orgId` strictly from verified JWT access-token claims.
 * Returns `null` if either claim is missing or violates tenant segment rules.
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
 * Rejects empty parts or delimiter injection so two companies can never share an entry.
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
 * tasks, and events so handlers can re-verify live membership before acting.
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
