import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import type { TenantEvents } from "../do/company-events.ts";
import type { UserState } from "../do/user-state.ts";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { createWorkersCimdFetch } from "./cimd.ts";
import { logBackgroundAudit } from "../security/audit.ts";
import {
  type AuthRole,
  type BusinessRole,
  type HyperdriveBindingName,
  ORG_ID_CLAIM,
  type TenantContext,
  type TenantTier,
  defaultBindingForTier,
  isConsistentRolePair,
  normalizeAuthRole,
  normalizeBusinessRole,
  normalizeHyperdriveBindingName,
  normalizeTenantTier,
  validateTenantSegment,
} from "./tenant.ts";

export interface AuthEnv {
  DB: D1Database;
  TENANT_SETTINGS?: KVNamespace;
  PURCHASE_ORDER_WORKFLOW?: Workflow<import("../workflows/po-reconciler").PurchaseOrderWorkflowParams>;
  HYPERDRIVE?: Hyperdrive;
  USER_STATE?: DurableObjectNamespace<UserState>;
  TENANT_EVENTS?: DurableObjectNamespace<TenantEvents>;
  EVENTS_QUEUE?: Queue;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  WORKER_NAME?: string;
  REQUEST_STATE_SECRET?: string;
  AUTH_RATE_LIMIT?: RateLimit;
  MCP_RATE_LIMIT?: RateLimit;
}

export interface CreateAuthOverrides {
  fetchClientMetadataResource?: ClientMetadataResourceFetch;
}

export interface UserOrganizationSummary {
  id: string;
  name: string;
  slug: string;
  authRole: AuthRole;
  businessRole: BusinessRole;
  tier: TenantTier;
}

export interface CompanyMemberSummary {
  userId: string;
  name: string;
  email: string;
  authRole: AuthRole;
  businessRole: BusinessRole;
  joinedAt: string;
}

export type ListCompanyMembersResult =
  | {
      ok: true;
      members: CompanyMemberSummary[];
      returned: number;
      totalMembers: number;
      hasMore: boolean;
      nextCursor: string | null;
    }
  | {
      ok: false;
      message: string;
    };

export const AUTH_BASE_PATH = "/api/auth";
export const MCP_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "mcp:tools",
  "tools:read",
  "tools:write",
  "tools:admin",
  "tools:destructive",
] as const;

export const ORGANIZATION_PLUGIN_OPTIONS = {
  creatorRole: "owner" as const,
  allowUserToCreateOrganization: true,
  requireEmailVerificationOnInvitation: true,
};

/**
 * Direct Better Auth organization endpoints disabled so no HTTP caller can bypass
 * application-level 5-role authorization, self-promotion guards, or invitation role checks.
 * `/organization/set-active` remains enabled for OAuth login company selection.
 */
export const DISABLED_AUTH_PATHS = [
  "/token",
  "/organization/create",
  "/organization/update",
  "/organization/delete",
  "/organization/invite-member",
  "/organization/accept-invitation",
  "/organization/reject-invitation",
  "/organization/cancel-invitation",
  "/organization/remove-member",
  "/organization/update-member-role",
  "/organization/leave",
  "/organization/create-role",
  "/organization/update-role",
  "/organization/delete-role",
  "/organization/create-team",
  "/organization/update-team",
  "/organization/remove-team",
] as const;

const MIN_SECRET_LENGTH = 32;
const MAX_COMPANY_NAME_LENGTH = 80;
const CURSOR_REGEX = /^offset:(0|[1-9]\d*)$/;

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "[::1]" ||
    lower.endsWith(".localhost")
  );
}

/**
 * Resolve the canonical server origin. Uses `BETTER_AUTH_URL` whenever configured,
 * and falls back to `requestUrl` ONLY on local/test origins.
 */
export function resolveBaseUrl(
  env: Pick<AuthEnv, "BETTER_AUTH_URL">,
  requestUrl: string
): string {
  const configured = env.BETTER_AUTH_URL?.trim();
  if (configured) {
    const parsed = new URL(configured);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("BETTER_AUTH_URL must use https:// or http://.");
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error("BETTER_AUTH_URL must not contain credentials, query strings, or fragments.");
    }
    if (parsed.protocol === "http:" && !isLocalHostname(parsed.hostname)) {
      throw new Error("BETTER_AUTH_URL may use http:// only on localhost/loopback hosts.");
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  }

  const reqUrl = new URL(requestUrl);
  if (!isLocalHostname(reqUrl.hostname)) {
    throw new Error(
      "BETTER_AUTH_URL is not configured. Refusing to trust request Host header outside local/test origins."
    );
  }
  return reqUrl.origin;
}

export function resolveAuthSecret(env: Pick<AuthEnv, "BETTER_AUTH_SECRET">): string {
  const secret = env.BETTER_AUTH_SECRET?.trim() ?? "";
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `BETTER_AUTH_SECRET must be configured with at least ${MIN_SECRET_LENGTH} characters.`
    );
  }
  return secret;
}

function sanitizeCompanyName(raw: unknown, fallbackUserName: string): string {
  if (typeof raw === "string") {
    const cleaned = raw
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_COMPANY_NAME_LENGTH);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  const safeUser = fallbackUserName
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return `${safeUser.length > 0 ? safeUser : "Personal"}'s Workspace`;
}

function buildUniqueOrgSlug(companyName: string, userId: string): string {
  const asciiBase = companyName
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const prefix = asciiBase.length > 0 ? asciiBase : "workspace";
  const userPart =
    userId
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")
      .slice(0, 8) || "user";
  const randBytes = new Uint8Array(4);
  crypto.getRandomValues(randBytes);
  const randPart = Array.from(randBytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${userPart}-${randPart}`;
}

function toIsoTimestamp(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
  }
  return new Date(0).toISOString();
}

export async function ensureTenantRecordInDb(
  db: D1Database,
  orgId: string
): Promise<void> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
       VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`
    )
    .bind(safeOrgId, nowIso, nowIso)
    .run();
}

/**
 * Assign initial `owner` business role for a newly created organization.
 * Note: Better Auth's organization creation and this D1 write are not one atomic
 * transaction across the adapter; if this insert fails, `lookupCompanyMemberStatus`
 * fails closed until `recoverInitialOwnerRoleInDb` repairs the sole-owner record.
 */
export async function ensureInitialOwnerRoleInDb(
  db: D1Database,
  orgId: string,
  userId: string
): Promise<void> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const safeUserId = validateTenantSegment("userId", userId);
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT OR IGNORE INTO "company_member_roles" (
         "org_id", "user_id", "business_role", "updated_by", "created_at", "updated_at"
       ) VALUES (?, ?, 'owner', ?, ?, ?)`
    )
    .bind(safeOrgId, safeUserId, safeUserId, nowIso, nowIso)
    .run();
}

/**
 * Idempotent recovery for an organization whose initial `owner` business role
 * assignment failed after Better Auth created the organization.
 * Succeeds ONLY when `company_member_roles` has 0 rows for `orgId` and
 * `member` has exactly 1 row for `orgId` belonging to `userId` with `role = 'owner'`.
 */
export async function recoverInitialOwnerRoleInDb(
  db: D1Database,
  orgId: string,
  userId: string
): Promise<{ recovered: boolean; reason?: string }> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const safeUserId = validateTenantSegment("userId", userId);
  const nowIso = new Date().toISOString();

  const [, roleInsert] = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
         SELECT ?, 'shared', 'HYPERDRIVE', ?, ?
         WHERE (SELECT COUNT(*) FROM "member" WHERE "organizationId" = ?) = 1
           AND EXISTS (
             SELECT 1 FROM "member"
             WHERE "organizationId" = ? AND "userId" = ? AND "role" = 'owner'
           )`
      )
      .bind(safeOrgId, nowIso, nowIso, safeOrgId, safeOrgId, safeUserId),
    db
      .prepare(
        `INSERT OR IGNORE INTO "company_member_roles" (
           "org_id", "user_id", "business_role", "updated_by", "created_at", "updated_at"
         )
         SELECT ?, ?, 'owner', ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM "company_member_roles" WHERE "org_id" = ?
         )
           AND (SELECT COUNT(*) FROM "member" WHERE "organizationId" = ?) = 1
           AND EXISTS (
             SELECT 1 FROM "member"
             WHERE "organizationId" = ? AND "userId" = ? AND "role" = 'owner'
           )`
      )
      .bind(
        safeOrgId,
        safeUserId,
        safeUserId,
        nowIso,
        nowIso,
        safeOrgId,
        safeOrgId,
        safeOrgId,
        safeUserId
      ),
  ]);

  if ((roleInsert?.meta?.changes ?? 0) === 1) {
    logBackgroundAudit({
      orgId: safeOrgId,
      userId: safeUserId,
      service: "auth_recovery",
      action: "initial_owner_recovery",
      outcome: "ok",
    });
    return { recovered: true };
  }

  return {
    recovered: false,
    reason: "Recovery is only permitted for a sole initial owner with no existing business-role rows.",
  };
}

/**
 * Recover any incomplete organizations where `userId` is the sole `owner` in
 * Better Auth `member` but `company_member_roles` was not yet written.
 */
export async function recoverIncompleteInitialOwnerOrgsForUser(
  db: D1Database,
  userId: string
): Promise<number> {
  const safeUserId = validateTenantSegment("userId", userId);
  const candidates = await db
    .prepare(
      `SELECT m."organizationId" AS orgId
       FROM "member" m
       LEFT JOIN "company_member_roles" r
         ON r."org_id" = m."organizationId" AND r."user_id" = m."userId"
       WHERE m."userId" = ?
         AND m."role" = 'owner'
         AND r."business_role" IS NULL`
    )
    .bind(safeUserId)
    .all<{ orgId: string }>();

  let recoveredCount = 0;
  for (const row of candidates.results ?? []) {
    if (!row.orgId) continue;
    const res = await recoverInitialOwnerRoleInDb(db, row.orgId, safeUserId);
    if (res.recovered) {
      recoveredCount += 1;
    }
  }
  return recoveredCount;
}

export type CompanyMemberLookupStatus =
  | { kind: "active"; tenant: TenantContext }
  | { kind: "not_member" }
  | { kind: "invalid_config"; reason: string };

export type TenantRoutingLookupStatus =
  | { kind: "ok"; tier: TenantTier; dbBindingName: HyperdriveBindingName }
  | { kind: "not_found" }
  | { kind: "invalid_config"; reason: string };

/**
 * Look up the caller's live D1 membership, Better Auth role, business role, and
 * tenant routing on every request. Fails closed on missing or inconsistent roles.
 */
export async function lookupCompanyMemberStatus(
  db: D1Database,
  userId: string,
  orgId: string,
  requestId: string = crypto.randomUUID()
): Promise<CompanyMemberLookupStatus> {
  let safeUserId: string;
  let safeOrgId: string;
  let safeRequestId: string;
  try {
    safeUserId = validateTenantSegment("userId", userId);
    safeOrgId = validateTenantSegment("orgId", orgId);
    safeRequestId = validateTenantSegment("requestId", requestId);
  } catch {
    return { kind: "not_member" };
  }

  const row = await db
    .prepare(
      `SELECT
         m."role" AS authRole,
         r."business_role" AS businessRole,
         u."name" AS userName,
         o."name" AS companyName,
         t."tier" AS tier,
         t."db_binding_name" AS dbBindingName
       FROM "member" m
       JOIN "user" u ON u."id" = m."userId"
       JOIN "organization" o ON o."id" = m."organizationId"
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       LEFT JOIN "company_member_roles" r
         ON r."org_id" = m."organizationId" AND r."user_id" = m."userId"
       WHERE m."userId" = ? AND m."organizationId" = ?
       ORDER BY m."createdAt" DESC, m."id" DESC
       LIMIT 1`
    )
    .bind(safeUserId, safeOrgId)
    .first<{
      authRole: string;
      businessRole: string | null;
      userName: string;
      companyName: string;
      tier: string | null;
      dbBindingName: string | null;
    }>();

  if (!row) {
    return { kind: "not_member" };
  }

  const authRole = normalizeAuthRole(row.authRole);
  if (authRole === null) {
    return {
      kind: "invalid_config",
      reason: `Unrecognized auth role "${row.authRole}" in D1 for company "${safeOrgId}".`,
    };
  }

  const businessRole = normalizeBusinessRole(row.businessRole);
  if (businessRole === null) {
    return {
      kind: "invalid_config",
      reason: `Missing or unrecognized business role in D1 for company "${safeOrgId}".`,
    };
  }

  if (!isConsistentRolePair(authRole, businessRole)) {
    return {
      kind: "invalid_config",
      reason: `Inconsistent authRole "${authRole}" and businessRole "${businessRole}" for company "${safeOrgId}".`,
    };
  }

  let tier: TenantTier = "shared";
  if (row.tier !== null && row.tier !== undefined) {
    const parsedTier = normalizeTenantTier(row.tier);
    if (parsedTier === null) {
      return {
        kind: "invalid_config",
        reason: `Invalid tenant tier "${row.tier}" in D1 for company "${safeOrgId}".`,
      };
    }
    tier = parsedTier;
  }

  let dbBindingName: HyperdriveBindingName = defaultBindingForTier(tier);
  if (row.dbBindingName !== null && row.dbBindingName !== undefined) {
    const parsedBinding = normalizeHyperdriveBindingName(row.dbBindingName);
    if (parsedBinding === null || parsedBinding !== defaultBindingForTier(tier)) {
      return {
        kind: "invalid_config",
        reason: `Tenant binding "${row.dbBindingName}" does not match tier "${tier}" for company "${safeOrgId}".`,
      };
    }
    dbBindingName = parsedBinding;
  }

  return {
    kind: "active",
    tenant: {
      orgId: safeOrgId,
      userId: safeUserId,
      authRole,
      businessRole,
      tier,
      dbBindingName,
      requestId: safeRequestId,
      userName: row.userName,
      companyName: row.companyName,
    },
  };
}

export async function lookupCompanyMemberContext(
  db: D1Database,
  userId: string,
  orgId: string,
  requestId: string = crypto.randomUUID()
): Promise<TenantContext | null> {
  const status = await lookupCompanyMemberStatus(db, userId, orgId, requestId);
  return status.kind === "active" ? status.tenant : null;
}

export async function lookupTenantRoutingStatusInDb(
  db: D1Database,
  orgId: string
): Promise<TenantRoutingLookupStatus> {
  let safeOrgId: string;
  try {
    safeOrgId = validateTenantSegment("orgId", orgId);
  } catch {
    return { kind: "not_found" };
  }

  const row = await db
    .prepare(
      `SELECT o."id" AS orgId, t."tier" AS tier, t."db_binding_name" AS dbBindingName
       FROM "organization" o
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE o."id" = ?
       LIMIT 1`
    )
    .bind(safeOrgId)
    .first<{
      orgId: string;
      tier: string | null;
      dbBindingName: string | null;
    }>();

  if (!row) {
    return { kind: "not_found" };
  }

  let tier: TenantTier = "shared";
  if (row.tier !== null && row.tier !== undefined) {
    const parsedTier = normalizeTenantTier(row.tier);
    if (parsedTier === null) {
      return {
        kind: "invalid_config",
        reason: `Invalid tenant tier "${row.tier}" in D1 for company "${safeOrgId}".`,
      };
    }
    tier = parsedTier;
  }

  let dbBindingName: HyperdriveBindingName = defaultBindingForTier(tier);
  if (row.dbBindingName !== null && row.dbBindingName !== undefined) {
    const parsedBinding = normalizeHyperdriveBindingName(row.dbBindingName);
    if (parsedBinding === null || parsedBinding !== defaultBindingForTier(tier)) {
      return {
        kind: "invalid_config",
        reason: `Tenant binding "${row.dbBindingName}" does not match tier "${tier}" for company "${safeOrgId}".`,
      };
    }
    dbBindingName = parsedBinding;
  }

  return { kind: "ok", tier, dbBindingName };
}

export async function lookupTenantRoutingInDb(
  db: D1Database,
  orgId: string
): Promise<{ tier: TenantTier; dbBindingName: HyperdriveBindingName } | null> {
  const status = await lookupTenantRoutingStatusInDb(db, orgId);
  return status.kind === "ok"
    ? { tier: status.tier, dbBindingName: status.dbBindingName }
    : null;
}

/**
 * List organizations where the caller holds a valid, consistent auth + business role.
 */
export async function listUserOrganizationsFromDb(
  db: D1Database,
  userId: string
): Promise<UserOrganizationSummary[]> {
  const safeUserId = validateTenantSegment("userId", userId);
  const result = await db
    .prepare(
      `SELECT
         o."id" AS id,
         o."name" AS name,
         o."slug" AS slug,
         m."role" AS authRole,
         r."business_role" AS businessRole,
         t."tier" AS tier
       FROM "member" m
       JOIN "organization" o ON o."id" = m."organizationId"
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       LEFT JOIN "company_member_roles" r
         ON r."org_id" = m."organizationId" AND r."user_id" = m."userId"
       WHERE m."userId" = ?
       ORDER BY m."createdAt" ASC, o."id" ASC`
    )
    .bind(safeUserId)
    .all<{
      id: string;
      name: string;
      slug: string;
      authRole: string;
      businessRole: string | null;
      tier: string | null;
    }>();

  const rows = result.results ?? [];
  const orgs: UserOrganizationSummary[] = [];
  for (const row of rows) {
    const authRole = normalizeAuthRole(row.authRole);
    const businessRole = normalizeBusinessRole(row.businessRole);
    const tier =
      row.tier === null || row.tier === undefined
        ? "shared"
        : normalizeTenantTier(row.tier);
    if (
      authRole !== null &&
      businessRole !== null &&
      isConsistentRolePair(authRole, businessRole) &&
      tier !== null
    ) {
      orgs.push({
        id: row.id,
        name: row.name,
        slug: row.slug,
        authRole,
        businessRole,
        tier,
      });
    }
  }
  return orgs;
}

export function memberRevocationStatements(
  db: D1Database,
  userId: string,
  orgId: string
): D1PreparedStatement[] {
  const safeUserId = validateTenantSegment("userId", userId);
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const nowIso = new Date().toISOString();

  return [
    db
      .prepare(
        `UPDATE "oauthAccessToken"
         SET "revoked" = ?
         WHERE "userId" = ? AND "referenceId" = ? AND "revoked" IS NULL`
      )
      .bind(nowIso, safeUserId, safeOrgId),
    db
      .prepare(
        `UPDATE "oauthRefreshToken"
         SET "revoked" = ?
         WHERE "userId" = ? AND "referenceId" = ? AND "revoked" IS NULL`
      )
      .bind(nowIso, safeUserId, safeOrgId),
    db
      .prepare(
        `DELETE FROM "oauthConsent"
         WHERE "userId" = ? AND "referenceId" = ?`
      )
      .bind(safeUserId, safeOrgId),
    db
      .prepare(
        `UPDATE "session"
         SET "activeOrganizationId" = NULL
         WHERE "userId" = ? AND "activeOrganizationId" = ?`
      )
      .bind(safeUserId, safeOrgId),
  ];
}

export async function revokeMemberAccessInDb(
  db: D1Database,
  userId: string,
  orgId: string
): Promise<void> {
  await db.batch(memberRevocationStatements(db, userId, orgId));
}

export async function listCompanyMembersFromDb(
  db: D1Database,
  orgId: string,
  input: { limit: number; cursor?: string }
): Promise<ListCompanyMembersResult> {
  const safeOrgId = validateTenantSegment("orgId", orgId);

  let offset = 0;
  if (input.cursor !== undefined) {
    const match = CURSOR_REGEX.exec(input.cursor);
    const parsedOffset = match ? Number(match[1]) : Number.NaN;
    if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0) {
      return {
        ok: false,
        message: `Invalid pagination cursor "${input.cursor}". Omit cursor to start from the first page of list_company_members.`,
      };
    }
    offset = parsedOffset;
  }

  try {
    const countRow = await db
      .prepare(`SELECT COUNT(*) AS total FROM "member" WHERE "organizationId" = ?`)
      .bind(safeOrgId)
      .first<{ total: number }>();
    const totalMembers = Number(countRow?.total ?? 0);

    if (offset > 0 && offset >= totalMembers) {
      return {
        ok: false,
        message: `Pagination cursor "${input.cursor}" is past the end of the results (${totalMembers} member(s)). Omit cursor to start from the first page of list_company_members.`,
      };
    }

    const pageRows = await db
      .prepare(
        `SELECT
           m."userId" AS userId,
           u."name" AS name,
           u."email" AS email,
           m."role" AS authRole,
           r."business_role" AS businessRole,
           m."createdAt" AS joinedAt
         FROM "member" m
         JOIN "user" u ON u."id" = m."userId"
         LEFT JOIN "company_member_roles" r
           ON r."org_id" = m."organizationId" AND r."user_id" = m."userId"
         WHERE m."organizationId" = ?
         ORDER BY m."createdAt" ASC, m."userId" ASC
         LIMIT ? OFFSET ?`
      )
      .bind(safeOrgId, input.limit, offset)
      .all<{
        userId: string;
        name: string;
        email: string;
        authRole: string;
        businessRole: string | null;
        joinedAt: string | number;
      }>();

    const members: CompanyMemberSummary[] = [];
    for (const row of pageRows.results ?? []) {
      const authRole = normalizeAuthRole(row.authRole);
      const businessRole = normalizeBusinessRole(row.businessRole);
      if (
        authRole === null ||
        businessRole === null ||
        !isConsistentRolePair(authRole, businessRole)
      ) {
        return {
          ok: false,
          message: "Encountered an inconsistent or unrecognized company member role in D1.",
        };
      }
      members.push({
        userId: row.userId,
        name: row.name,
        email: row.email,
        authRole,
        businessRole,
        joinedAt: toIsoTimestamp(row.joinedAt),
      });
    }

    const nextOffset = offset + members.length;
    const hasMore = nextOffset < totalMembers;

    return {
      ok: true,
      members,
      returned: members.length,
      totalMembers,
      hasMore,
      nextCursor: hasMore ? `offset:${nextOffset}` : null,
    };
  } catch {
    console.error("Failed to query company members from D1.");
    return {
      ok: false,
      message: "Temporary database error while listing company members. Please retry in a moment.",
    };
  }
}

async function setSessionActiveOrgInDb(
  db: D1Database,
  sessionId: string,
  orgId: string
): Promise<void> {
  await db
    .prepare(`UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?`)
    .bind(orgId, sessionId)
    .run();
}

export function createAuth(
  env: AuthEnv,
  baseURL: string,
  overrides?: CreateAuthOverrides
) {
  const secret = resolveAuthSecret(env);
  const resource = `${baseURL}/mcp`;
  const fetchClientMetadataResource =
    overrides?.fetchClientMetadataResource ?? createWorkersCimdFetch();

  let authInstance: ReturnType<typeof buildAuth>;

  async function ensurePersonalOrganizationForUser(
    user: { id: string; name: string },
    rawCompanyName?: unknown
  ): Promise<UserOrganizationSummary> {
    await recoverIncompleteInitialOwnerOrgsForUser(env.DB, user.id);
    const existing = await listUserOrganizationsFromDb(env.DB, user.id);
    if (existing.length > 0) {
      return existing[0]!;
    }

    const companyName = sanitizeCompanyName(rawCompanyName, user.name);
    const slug = buildUniqueOrgSlug(companyName, user.id);

    const created = await authInstance.api.createOrganization({
      body: {
        name: companyName,
        slug,
        userId: user.id,
      },
    });

    if (!created) {
      throw new Error("Failed to create personal organization on first sign-in.");
    }

    await ensureTenantRecordInDb(env.DB, created.id);
    await ensureInitialOwnerRoleInDb(env.DB, created.id, user.id);

    await env.DB.prepare(
      `UPDATE "session"
       SET "activeOrganizationId" = ?
       WHERE "userId" = ? AND "activeOrganizationId" IS NULL`
    )
      .bind(created.id, user.id)
      .run();

    return {
      id: created.id,
      name: created.name,
      slug: created.slug,
      authRole: "owner",
      businessRole: "owner",
      tier: "shared",
    };
  }

  function buildAuth() {
    return betterAuth({
      database: env.DB,
      secret,
      baseURL,
      basePath: AUTH_BASE_PATH,
      trustedOrigins: [baseURL],
      logger: { level: "error", log: () => console.error("Authentication operation error.") },
      disabledPaths: [...DISABLED_AUTH_PATHS],
      onAPIError: {
        errorURL: "/auth-error",
      },
      emailAndPassword: {
        enabled: true,
      },
      advanced: {
        ipAddress: {
          ipAddressHeaders: ["cf-connecting-ip"],
        },
      },
      databaseHooks: {
        user: {
          create: {
            after: async (user, ctx) => {
              const bodyCompany = (ctx?.body as Record<string, unknown> | undefined)
                ?.companyName;
              await ensurePersonalOrganizationForUser(user, bodyCompany);
            },
          },
        },
        session: {
          create: {
            before: async (session) => {
              if (session.activeOrganizationId) {
                return;
              }
              await recoverIncompleteInitialOwnerOrgsForUser(env.DB, session.userId);
              const orgs = await listUserOrganizationsFromDb(env.DB, session.userId);
              if (orgs.length === 0) {
                return;
              }
              return {
                data: {
                  ...session,
                  activeOrganizationId: orgs[0]!.id,
                },
              };
            },
          },
        },
      },
      plugins: [
        jwt({
          disableSettingJwtHeader: true,
        }),
        organization({
          ...ORGANIZATION_PLUGIN_OPTIONS,
          organizationHooks: {
            afterCreateOrganization: async ({ organization: createdOrg, user }) => {
              await ensureTenantRecordInDb(env.DB, createdOrg.id);
              await ensureInitialOwnerRoleInDb(env.DB, createdOrg.id, user.id);
            },
            afterRemoveMember: async ({ member }) => {
              await revokeMemberAccessInDb(
                env.DB,
                member.userId,
                member.organizationId
              );
              await env.DB
                .prepare(`DELETE FROM "company_member_roles" WHERE "org_id" = ? AND "user_id" = ?`)
                .bind(member.organizationId, member.userId)
                .run();
            },
          },
        }),
        mcp({
          loginPage: "/sign-in",
          consentPage: "/consent",
          resource,
          scopes: [...MCP_SCOPES],
          accessTokenExpiresIn: 900,
          refreshTokenReuseInterval: 30,
          allowDynamicClientRegistration: true,
          allowUnauthenticatedClientRegistration: true,
          clientRegistrationDefaultApplicationType: "infer",
          postLogin: {
            page: "/select-organization",
            shouldRedirect: async ({ user, session, isContinuation }) => {
              await recoverIncompleteInitialOwnerOrgsForUser(env.DB, user.id);
              let orgs = await listUserOrganizationsFromDb(env.DB, user.id);
              if (orgs.length === 0) {
                const personal = await ensurePersonalOrganizationForUser(user);
                orgs = [personal];
              }

              const activeOrgId =
                typeof session.activeOrganizationId === "string"
                  ? session.activeOrganizationId
                  : null;
              const hasValidActive = orgs.some((org) => org.id === activeOrgId);

              if (orgs.length === 1) {
                const onlyOrg = orgs[0]!;
                if (activeOrgId !== onlyOrg.id) {
                  await setSessionActiveOrgInDb(env.DB, session.id, onlyOrg.id);
                  session.activeOrganizationId = onlyOrg.id;
                }
                return false;
              }

              if (!hasValidActive) {
                return true;
              }
              return !isContinuation;
            },
            consentReferenceId: async ({ user, session }) => {
              const activeOrgId =
                typeof session.activeOrganizationId === "string"
                  ? session.activeOrganizationId
                  : null;
              if (!activeOrgId) {
                throw new APIError("BAD_REQUEST", {
                  error: "invalid_request",
                  error_description: "No active company selected for OAuth consent.",
                });
              }
              const membership = await lookupCompanyMemberContext(
                env.DB,
                user.id,
                activeOrgId
              );
              if (!membership) {
                throw new APIError("FORBIDDEN", {
                  error: "access_denied",
                  error_description: "User is no longer a member of the selected company.",
                });
              }
              return activeOrgId;
            },
          },
          customAccessTokenClaims: async ({ user, referenceId }) => {
            if (!user || !referenceId) {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_grant",
                error_description: "An authorized company context is required.",
              });
            }
            const membership = await lookupCompanyMemberContext(
              env.DB,
              user.id,
              referenceId
            );
            if (!membership) {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_grant",
                error_description: "User is no longer a member of the authorized company.",
              });
            }
            return {
              [ORG_ID_CLAIM]: membership.orgId,
            };
          },
        }),
        cimd({
          fetchClientMetadataResource,
          metadataProfile: "mcp-2026-07-28",
        }),
      ],
    });
  }

  authInstance = buildAuth();
  return authInstance;
}

export type AuthInstance = ReturnType<typeof createAuth>;
