import type { JWTPayload } from "jose";

export const ORG_ID_CLAIM = "https://stockroom.example/org_id";
export const COMPANY_ROLES = ["admin", "member"] as const;

export type CompanyRole = (typeof COMPANY_ROLES)[number];

export interface TenantScope {
  orgId: string;
  userId: string;
}

export interface TenantContext extends TenantScope {
  role: CompanyRole;
  userName: string;
  companyName: string;
}

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const MAX_TENANT_SEGMENT_LENGTH = 128;

/**
 * Validate a tenant identifier segment (`orgId` or `userId`) before using it in
 * tenant-scoped lookups, keys, or storage paths.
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
    throw new TypeError(`${label} must be a trimmed string between 1 and ${MAX_TENANT_SEGMENT_LENGTH} characters.`);
  }
  if (
    trimmed.includes(":") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /\s/.test(trimmed) ||
    CONTROL_CHAR_REGEX.test(trimmed)
  ) {
    throw new TypeError(`${label} contains disallowed delimiter or control characters.`);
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

/**
 * Extract `userId` and `orgId` strictly from verified JWT access-token claims.
 * Returns `null` if either claim is missing or violates tenant segment rules.
 */
export function extractVerifiedTenantClaims(claims: JWTPayload): TenantScope | null {
  try {
    const userId = validateTenantSegment("sub", claims.sub);
    const orgId = validateTenantSegment(ORG_ID_CLAIM, claims[ORG_ID_CLAIM]);
    return { orgId, userId };
  } catch {
    return null;
  }
}
