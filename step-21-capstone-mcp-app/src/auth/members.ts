import { canonicalArgsHash } from "../security/confirmations";
import { getOrgAdapter } from "better-auth/plugins/organization";
import {
  type AuthInstance,
  ORGANIZATION_PLUGIN_OPTIONS,
  memberRevocationStatements,
} from "./auth";
import { canManageMemberRole } from "./permissions";
import {
  type AuthRole,
  type BusinessRole,
  type InvitableBusinessRole,
  type TenantContext,
  expectedAuthRoleForBusinessRole,
  isConsistentRolePair,
  normalizeAuthRole,
  normalizeBusinessRole,
  normalizeInvitableBusinessRole,
  validateTenantSegment,
} from "./tenant";

export type InviteMemberResult =
  | {
      ok: true;
      invitationId: string;
      companyId: string;
      companyName: string;
      email: string;
      authRole: AuthRole;
      businessRole: InvitableBusinessRole;
      status: "pending";
      expiresAt: string;
      acceptPath: string;
    }
  | {
      ok: false;
      message: string;
    };

export type RemoveMemberResult =
  | {
      ok: true;
      companyId: string;
      companyName: string;
      removedUserId: string;
      removedEmail: string;
      removedName: string;
      previousBusinessRole: BusinessRole;
    }
  | {
      ok: false;
      message: string;
    };

export type UpdateMemberRoleResult =
  | {
      ok: true;
      companyId: string;
      companyName: string;
      userId: string;
      email: string;
      name: string;
      previousBusinessRole: BusinessRole;
      businessRole: InvitableBusinessRole;
      authRole: AuthRole;
    }
  | {
      ok: false;
      message: string;
    };

export type AcceptInvitationResult =
  | {
      ok: true;
      organizationId: string;
      companyName: string;
      authRole: AuthRole;
      businessRole: BusinessRole;
      alreadyMember: boolean;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      message: string;
    };

async function resolveOrgAdapter(auth: AuthInstance) {
  const authCtx = await auth.$context;
  // PluginContext<ConcreteOptions> is identical at runtime to AuthContext; DBAdapter<T> is invariant on T.
  const orgAdapter = getOrgAdapter(
    authCtx as unknown as Parameters<typeof getOrgAdapter>[0],
    ORGANIZATION_PLUGIN_OPTIONS
  );
  return { authCtx, orgAdapter };
}

async function lookupMemberBusinessRole(
  db: D1Database,
  orgId: string,
  userId: string
): Promise<BusinessRole | null> {
  const row = await db
    .prepare(
      `SELECT "business_role"
       FROM "company_member_roles"
       WHERE "org_id" = ? AND "user_id" = ?
       LIMIT 1`
    )
    .bind(orgId, userId)
    .first<{ business_role: string }>();

  return normalizeBusinessRole(row?.business_role);
}

function assertMembership(db: D1Database, condition: string, ...values: string[]) {
  return db.prepare(`INSERT INTO membership_batch_assertion(ok) SELECT CASE WHEN ${condition} THEN 1 ELSE 0 END`).bind(...values);
}

export async function memberSnapshot(db: D1Database, org: string, email: string) {
  const row = await db.prepare(`SELECT m.id, m.role, r.business_role, r.updated_at
    FROM member m JOIN user u ON u.id=m.userId JOIN company_member_roles r
    ON r.org_id=m.organizationId AND r.user_id=m.userId
    WHERE m.organizationId=? AND lower(u.email)=?`).bind(org,email.trim().toLowerCase()).first();
  return canonicalArgsHash(row);
}

async function membershipOperation<T>(
  db: D1Database, actor: TenantContext, action: string, suppliedKey: string | undefined, args: {email:string; snapshot?:string}
) {
  const rawKey = suppliedKey ?? crypto.randomUUID();
  const key = await canonicalArgsHash(rawKey);
  const { snapshot, ...payload } = args;
  const hash = await canonicalArgsHash(payload);
  const actorGuard = assertMembership(db, `EXISTS (
    SELECT 1 FROM member m JOIN company_member_roles r
    ON r.org_id=m.organizationId AND r.user_id=m.userId
    WHERE m.organizationId=? AND m.userId=? AND m.role=? AND r.business_role=?
  )`, actor.orgId, actor.userId, actor.authRole, actor.businessRole);
  async function replay(): Promise<T | undefined> {
    const [, rows] = await db.batch([actorGuard, db.prepare(
      "SELECT actor_id,actor_role,action,payload_hash,result_json,replay_until FROM membership_receipts WHERE org_id=? AND operation_key IN (?,?)"
    ).bind(actor.orgId,key,rawKey)]);
    const row = rows!.results[0] as Record<string,string> | undefined;
    if (!row) return undefined;
    if (row.actor_id !== actor.userId || row.actor_role !== actor.businessRole || row.action !== action || row.payload_hash !== hash) {
      throw new Error("Membership operation reference conflicts with an existing operation.");
    }
    if (Number(row.replay_until) <= Date.now()) {
      return {ok:false,message:"Receipt expired. Review current membership before starting a new operation."} as T;
    }
    const result = JSON.parse(String(row.result_json));
    result.companyName = actor.companyName;
    if (action === "remove_member") result.removedEmail = args.email;
    else result.email = args.email;
    if (action !== "invite_member") {
      const user = await db.prepare("SELECT name FROM user WHERE id=?")
        .bind(result.removedUserId ?? result.userId).first<{name:string}>();
      result[action === "remove_member" ? "removedName" : "name"] = user?.name ?? args.email;
    }
    return result as T;
  }
  async function commit(result: T, statements: D1PreparedStatement[]): Promise<T> {
    const compact = JSON.stringify(result, (field,value) =>
      ["name","email","companyName","removedName","removedEmail"].includes(field) ? undefined : value);
    try {
      await db.batch([actorGuard, db.prepare(
        "INSERT INTO membership_receipts VALUES (?,?,?,?,?,?,?,?)"
      ).bind(actor.orgId,key,actor.userId,actor.businessRole,action,hash,compact,Date.now()+7*86400000), ...statements]);
      return result;
    } catch (error) {
      const existing = await replay();
      if (existing) return existing;
      if (/UNIQUE constraint failed|CHECK constraint failed/i.test(String(error))) {
        return { ok:false, message:"Concurrent membership change. Refresh and retry." } as T;
      }
      throw error;
    }
  }
  return { replay, commit };
}

/**
 * Create a pending organization invitation via Better Auth's organization DB adapter
 * and record its explicit business role in D1 `invitation_business_roles`.
 */
export async function inviteCompanyMemberViaAdapter(
  auth: AuthInstance,
  db: D1Database,
  liveActor: TenantContext,
  input: { snapshot?: string; idempotencyKey?: string; email: string; businessRole: InvitableBusinessRole }
): Promise<InviteMemberResult> {
  const safeOrgId = validateTenantSegment("orgId", liveActor.orgId);
  const safeInviterId = validateTenantSegment("userId", liveActor.userId);
  const normalizedEmail = input.email.trim().toLowerCase();
  const operation = await membershipOperation<InviteMemberResult>(db, liveActor, "invite_member", input.idempotencyKey, { ...input, email: normalizedEmail });
  const replay = await operation.replay();
  if (replay) return replay;


  const targetBusinessRole = normalizeInvitableBusinessRole(input.businessRole);
  if (!targetBusinessRole) {
    return {
      ok: false,
      message: `Invalid invitable business role "${input.businessRole}".`,
    };
  }

  const permission = canManageMemberRole({
    actorBusinessRole: liveActor.businessRole,
    targetNewRole: targetBusinessRole,
    isSelf: false,
  });
  if (!permission.allowed) {
    return {
      ok: false,
      message: permission.reason,
    };
  }

  const targetAuthRole = expectedAuthRoleForBusinessRole(targetBusinessRole);
  const { authCtx, orgAdapter } = await resolveOrgAdapter(auth);

  const existingMember = await orgAdapter.findMemberByEmail({
    email: normalizedEmail,
    organizationId: safeOrgId,
  });
  if (existingMember) {
    return {
      ok: false,
      message: `A user with email "${normalizedEmail}" is already a member of "${liveActor.companyName}".`,
    };
  }

  const inviterUser = await authCtx.adapter.findOne<{
    id: string;
    name: string;
    email: string;
    emailVerified: boolean;
    createdAt: Date;
    updatedAt: Date;
  }>({
    model: "user",
    where: [{ field: "id", value: safeInviterId }],
  });

  if (!inviterUser) {
    return {
      ok: false,
      message: "Inviter account could not be found in D1.",
    };
  }

  const pendingRows = await db
    .prepare(
      `SELECT i."id" AS id, i."role" AS authRole, r."business_role" AS businessRole
       FROM "invitation" i
       LEFT JOIN "invitation_business_roles" r
         ON r."invitation_id" = i."id" AND r."org_id" = i."organizationId"
       WHERE i."organizationId" = ?
         AND LOWER(i."email") = ?
         AND i."status" = 'pending'`
    )
    .bind(safeOrgId, normalizedEmail)
    .all<{ id: string; authRole: string; businessRole: string | null }>();

  const pendingInvitations = pendingRows.results ?? [];

  // Authorize replacement of every existing pending invitation BEFORE mutating D1,
  // failing closed if role metadata is missing or inconsistent.
  for (const pending of pendingInvitations) {
    const pendingBusinessRole = normalizeInvitableBusinessRole(pending.businessRole);
    const pendingAuthRole = normalizeAuthRole(pending.authRole);
    if (
      !pendingBusinessRole ||
      !pendingAuthRole ||
      !isConsistentRolePair(pendingAuthRole, pendingBusinessRole)
    ) {
      return {
        ok: false,
        message:
          "Cannot replace an existing pending invitation because its business role metadata is missing or inconsistent.",
      };
    }

    const replaceCheck = canManageMemberRole({
      actorBusinessRole: liveActor.businessRole,
      targetCurrentRole: pendingBusinessRole,
      targetNewRole: targetBusinessRole,
      isSelf: false,
    });
    if (!replaceCheck.allowed) {
      return {
        ok: false,
        message: replaceCheck.reason,
      };
    }
  }

  const newInvitationId = crypto.randomUUID();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + 48 * 60 * 60 * 1000).toISOString();

  const statements: D1PreparedStatement[] = [
    assertMembership(db, `NOT EXISTS (SELECT 1 FROM member m JOIN user u ON m.userId=u.id WHERE m.organizationId=? AND LOWER(u.email)=?)`,safeOrgId,normalizedEmail),
    ...pendingInvitations.flatMap((pending) => [
      db
        .prepare(
          `UPDATE "invitation"
           SET "status" = 'canceled'
           WHERE "id" = ? AND "organizationId" = ? AND "status" = 'pending' AND role=? AND EXISTS (SELECT 1 FROM invitation_business_roles WHERE invitation_id=? AND org_id=? AND business_role=?)`
        )
        .bind(pending.id, safeOrgId,pending.authRole,pending.id,safeOrgId,pending.businessRole!),
      assertMembership(db,"changes()=1"),
    ]),
    db
      .prepare(
        `INSERT INTO "invitation"
           ("id", "organizationId", "email", "role", "status", "expiresAt", "inviterId", "createdAt")
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
      )
      .bind(
        newInvitationId,
        safeOrgId,
        normalizedEmail,
        targetAuthRole,
        expiresAtIso,
        safeInviterId,
        nowIso
      ),
    db
      .prepare(
        `INSERT INTO "invitation_business_roles"
           ("invitation_id", "org_id", "business_role", "assigned_by", "created_at")
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(newInvitationId, safeOrgId, targetBusinessRole, safeInviterId, nowIso),
  ];

  return operation.commit({
    ok: true,
    invitationId: newInvitationId,
    companyId: safeOrgId,
    companyName: liveActor.companyName,
    email: normalizedEmail,
    authRole: targetAuthRole,
    businessRole: targetBusinessRole,
    status: "pending",
    expiresAt: expiresAtIso,
    acceptPath: `/accept-invitation?id=${encodeURIComponent(newInvitationId)}`,
  }, statements);
}

/**
 * Update an existing member's business role (and corresponding Better Auth role)
 * while enforcing privilege-escalation, self-modification, and owner-protection rules.
 */
export async function updateCompanyMemberRoleViaAdapter(
  auth: AuthInstance,
  db: D1Database,
  liveActor: TenantContext,
  input: { snapshot?: string; idempotencyKey?: string; email: string; businessRole: InvitableBusinessRole }
): Promise<UpdateMemberRoleResult> {
  const safeOrgId = validateTenantSegment("orgId", liveActor.orgId);
  const safeActorId = validateTenantSegment("userId", liveActor.userId);
  const normalizedEmail = input.email.trim().toLowerCase();
  const operation = await membershipOperation<UpdateMemberRoleResult>(db, liveActor, "update_member_role", input.idempotencyKey, { ...input, email: normalizedEmail });
  const replay = await operation.replay();
  if (replay) return replay;


  const targetNewRole = normalizeInvitableBusinessRole(input.businessRole);
  if (!targetNewRole) {
    return {
      ok: false,
      message: `Invalid business role "${input.businessRole}".`,
    };
  }

  const { orgAdapter } = await resolveOrgAdapter(auth);
  const target = await orgAdapter.findMemberByEmail({
    email: normalizedEmail,
    organizationId: safeOrgId,
  });

  if (!target) {
    return {
      ok: false,
      message: `No member with email "${normalizedEmail}" was found in "${liveActor.companyName}".`,
    };
  }

  const targetAuthRole = normalizeAuthRole(target.role);
  const targetCurrentBusinessRole = await lookupMemberBusinessRole(
    db,
    safeOrgId,
    target.userId
  );
  if (!targetAuthRole || !targetCurrentBusinessRole || !isConsistentRolePair(targetAuthRole,targetCurrentBusinessRole)) {
    return {
      ok: false,
      message: `Cannot update "${normalizedEmail}" because their current role record is missing or invalid.`,
    };
  }

  const permission = canManageMemberRole({
    actorBusinessRole: liveActor.businessRole,
    targetCurrentRole: targetCurrentBusinessRole,
    targetNewRole,
    isSelf: target.userId === safeActorId,
  });
  if (!permission.allowed) {
    return {
      ok: false,
      message: permission.reason,
    };
  }

  if (input.snapshot && input.snapshot !== await memberSnapshot(db,safeOrgId,normalizedEmail)) {
    return {ok:false,message:"Membership changed. Review and confirm again."};
  }
  const newAuthRole = expectedAuthRoleForBusinessRole(targetNewRole);
  const nowIso = new Date().toISOString();

  // Revoke tokens before updating roles so stale elevated tokens cannot be reused.
  const statements = [
    ...(targetCurrentBusinessRole === targetNewRole ? [] : memberRevocationStatements(db,target.userId,safeOrgId)),
    db
      .prepare(`UPDATE "member" SET "role" = ? WHERE "id" = ? AND "organizationId" = ? AND "role"=? AND "userId"=?`)
      .bind(newAuthRole, target.id, safeOrgId,targetAuthRole,target.userId),
    assertMembership(db,"changes()=1"),
    db
      .prepare(
        `UPDATE "company_member_roles"
         SET "business_role" = ?, "updated_by" = ?, "updated_at" = ?
         WHERE "org_id" = ? AND "user_id" = ? AND business_role=?`
      )
      .bind(targetNewRole, safeActorId, nowIso, safeOrgId, target.userId,targetCurrentBusinessRole),
    assertMembership(db,"changes()=1"),
  ];

  return operation.commit({
    ok: true,
    companyId: safeOrgId,
    companyName: liveActor.companyName,
    userId: target.userId,
    email: target.user.email,
    name: target.user.name,
    previousBusinessRole: targetCurrentBusinessRole,
    businessRole: targetNewRole,
    authRole: newAuthRole,
  }, statements);
}

/**
 * Remove a member from the verified actor's company via Better Auth's organization DB adapter
 * and immediately revoke their OAuth tokens, active session org, and business role row.
 */
export async function removeCompanyMemberViaAdapter(
  auth: AuthInstance,
  db: D1Database,
  liveActor: TenantContext,
  input: { snapshot?: string; idempotencyKey?: string; email: string }
): Promise<RemoveMemberResult> {
  const safeOrgId = validateTenantSegment("orgId", liveActor.orgId);
  const normalizedEmail = input.email.trim().toLowerCase();
  const operation = await membershipOperation<RemoveMemberResult>(db, liveActor, "remove_member", input.idempotencyKey, { ...input, email: normalizedEmail });
  const replay = await operation.replay();
  if (replay) return replay;


  const { orgAdapter } = await resolveOrgAdapter(auth);

  const target = await orgAdapter.findMemberByEmail({
    email: normalizedEmail,
    organizationId: safeOrgId,
  });

  if (!target) {
    return {
      ok: false,
      message: `No member with email "${normalizedEmail}" was found in "${liveActor.companyName}".`,
    };
  }

  const targetAuthRole = normalizeAuthRole(target.role);
  const targetBusinessRole = await lookupMemberBusinessRole(
    db,
    safeOrgId,
    target.userId
  );

  // Fail closed if role data is missing, and never allow owner removal even if role rows diverged.
  const effectiveCurrentRole: BusinessRole | undefined =
    targetBusinessRole ?? (targetAuthRole === "owner" ? "owner" : undefined);
  if (!effectiveCurrentRole || !targetBusinessRole || !targetAuthRole || !isConsistentRolePair(targetAuthRole,targetBusinessRole)) {
    return {
      ok: false,
      message: `Cannot remove "${normalizedEmail}" because their business role record is missing or invalid.`,
    };
  }

  const permission = canManageMemberRole({
    actorBusinessRole: liveActor.businessRole,
    targetCurrentRole: effectiveCurrentRole,
    isSelf: target.userId === liveActor.userId,
  });
  if (!permission.allowed) {
    return {
      ok: false,
      message: permission.reason,
    };
  }

  // Defense in depth: protect the last owner even if role checks are refactored later.
  if (effectiveCurrentRole === "owner" || targetAuthRole === "owner") {
    const ownerRow = await db
      .prepare(
        `SELECT COUNT(*) AS "owner_count"
         FROM "company_member_roles"
         WHERE "org_id" = ? AND "business_role" = 'owner'`
      )
      .bind(safeOrgId)
      .first<{ owner_count: number }>();
    if ((ownerRow?.owner_count ?? 0) <= 1) {
      return {
        ok: false,
        message: `Cannot remove "${normalizedEmail}" because they are the last remaining owner of "${liveActor.companyName}".`,
      };
    }
  }

  if (input.snapshot && input.snapshot !== await memberSnapshot(db,safeOrgId,normalizedEmail)) {
    return {ok:false,message:"Membership changed. Review and confirm again."};
  }
  // Revoke tokens, consents, and active org session BEFORE deleting the member row.
  const statements = [
    ...memberRevocationStatements(db,target.userId,safeOrgId),
    db
      .prepare(`DELETE FROM "company_member_roles" WHERE "org_id" = ? AND "user_id" = ? AND business_role=?`)
      .bind(safeOrgId, target.userId,effectiveCurrentRole),
    assertMembership(db,"changes()=1"),
    db
      .prepare(`DELETE FROM "member" WHERE "id" = ? AND "organizationId" = ? AND "userId" = ? AND role=?`)
      .bind(target.id, safeOrgId, target.userId,targetAuthRole!),
    assertMembership(db,"changes()=1"),
  ];

  return operation.commit({
    ok: true,
    companyId: safeOrgId,
    companyName: liveActor.companyName,
    removedUserId: target.userId,
    removedEmail: target.user.email,
    removedName: target.user.name,
    previousBusinessRole: effectiveCurrentRole,
  }, statements);
}

/**
 * Inspect an invitation for the `/accept-invitation` page, enforcing verified-email,
 * exact case-insensitive email match, and a valid `invitation_business_roles` record.
 */
export async function inspectInvitationForSignedInUser(
  auth: AuthInstance,
  db: D1Database,
  sessionUser: { id: string; email: string; emailVerified: boolean },
  invitationId: string
): Promise<
  | {
      ok: true;
      invitation: {
        id: string;
        organizationId: string;
        companyName: string;
        email: string;
        authRole: AuthRole;
        businessRole: InvitableBusinessRole;
        assignedBy: string;
        expiresAt: string;
      };
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      message: string;
    }
> {
  if (!sessionUser.emailVerified) {
    return {
      ok: false,
      status: 403,
      message:
        "A verified email address is required to accept a company invitation because this server does not send verification emails.",
    };
  }

  const trimmedId = invitationId.trim();
  if (!trimmedId) {
    return {
      ok: false,
      status: 400,
      message: "Missing invitation ID.",
    };
  }

  const { orgAdapter } = await resolveOrgAdapter(auth);
  const invitation = await orgAdapter.findInvitationById(trimmedId);

  if (!invitation) {
    return {
      ok: false,
      status: 404,
      message: "Invitation not found.",
    };
  }

  if (
    sessionUser.email.trim().toLowerCase() !==
    invitation.email.trim().toLowerCase()
  ) {
    return {
      ok: false,
      status: 403,
      message:
        "This invitation belongs to a different email address than the signed-in account.",
    };
  }

  if (invitation.status !== "pending") {
    return {
      ok: false,
      status: 409,
      message: `This invitation is no longer pending (status: ${invitation.status}).`,
    };
  }

  const expiresAtMs = new Date(invitation.expiresAt).getTime();
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    return {
      ok: false,
      status: 400,
      message: "This invitation has expired. Ask a company owner or administrator for a new invitation.",
    };
  }

  const org = await orgAdapter.findOrganizationById(invitation.organizationId);
  if (!org) {
    return {
      ok: false,
      status: 404,
      message: "Target company no longer exists.",
    };
  }

  const roleRow = await db
    .prepare(
      `SELECT "business_role", "assigned_by"
       FROM "invitation_business_roles"
       WHERE "invitation_id" = ? AND "org_id" = ?
       LIMIT 1`
    )
    .bind(invitation.id, invitation.organizationId)
    .first<{ business_role: string; assigned_by: string }>();

  const businessRole = normalizeInvitableBusinessRole(roleRow?.business_role);
  const authRole = normalizeAuthRole(invitation.role);

  if (!businessRole || !authRole || !isConsistentRolePair(authRole, businessRole)) {
    return {
      ok: false,
      status: 409,
      message:
        "This invitation is missing a valid business role assignment. Ask the company owner to send a new invitation.",
    };
  }

  return {
    ok: true,
    invitation: {
      id: invitation.id,
      organizationId: invitation.organizationId,
      companyName: org.name,
      email: invitation.email,
      authRole,
      businessRole,
      assignedBy: roleRow?.assigned_by ?? invitation.inviterId,
      expiresAt: new Date(expiresAtMs).toISOString(),
    },
  };
}

/**
 * Accept a pending company invitation for a signed-in user whose verified email matches,
 * writing both the Better Auth membership and `company_member_roles` row.
 */
export async function acceptInvitationForSignedInUser(
  auth: AuthInstance,
  db: D1Database,
  session: {
    sessionId?: string;
    user: { id: string; email: string; emailVerified: boolean };
  },
  invitationId: string
): Promise<AcceptInvitationResult> {
  const inspected = await inspectInvitationForSignedInUser(
    auth,
    db,
    session.user,
    invitationId
  );
  if (!inspected.ok) {
    return inspected;
  }

  const inv = inspected.invitation;
  const { orgAdapter } = await resolveOrgAdapter(auth);

  const existingMember = await orgAdapter.findMemberByOrgId({
    userId: session.user.id,
    organizationId: inv.organizationId,
  });

  let alreadyMember = false;
  let assignedAuthRole: AuthRole = inv.authRole;
  let assignedBusinessRole: BusinessRole = inv.businessRole;

  if (existingMember) {
    alreadyMember = true;
    const existingAuthRole = normalizeAuthRole(existingMember.role);
    const existingBusinessRole = await lookupMemberBusinessRole(
      db,
      inv.organizationId,
      session.user.id
    );
    if (
      !existingAuthRole ||
      !existingBusinessRole ||
      !isConsistentRolePair(existingAuthRole, existingBusinessRole)
    ) {
      return {
        ok: false,
        status: 409,
        message:
          "Existing company membership role record is missing or inconsistent. Cannot accept invitation.",
      };
    }

    const markAccepted = await db
      .prepare(
        `UPDATE "invitation"
         SET "status" = 'accepted'
         WHERE "id" = ? AND "status" = 'pending'`
      )
      .bind(inv.id)
      .run();
    if ((markAccepted.meta?.changes ?? 0) !== 1) {
      return {
        ok: false,
        status: 409,
        message: "This invitation was already processed.",
      };
    }

    assignedAuthRole = existingAuthRole;
    assignedBusinessRole = existingBusinessRole;
  } else {
    const memberId = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    const [, , inviteUpdate] = await db.batch([
      db
        .prepare(
          `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM "invitation"
             WHERE "id" = ? AND "status" = 'pending'
           )
             AND NOT EXISTS (
               SELECT 1 FROM "member"
               WHERE "organizationId" = ? AND "userId" = ?
             )`
        )
        .bind(
          memberId,
          inv.organizationId,
          session.user.id,
          inv.authRole,
          nowIso,
          inv.id,
          inv.organizationId,
          session.user.id
        ),
      db
        .prepare(
          `INSERT INTO "company_member_roles"
             ("org_id", "user_id", "business_role", "updated_by", "created_at", "updated_at")
           SELECT ?, ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM "member"
             WHERE "organizationId" = ? AND "userId" = ?
           )
             AND NOT EXISTS (
               SELECT 1 FROM "company_member_roles"
               WHERE "org_id" = ? AND "user_id" = ?
             )`
        )
        .bind(
          inv.organizationId,
          session.user.id,
          inv.businessRole,
          inv.assignedBy,
          nowIso,
          nowIso,
          inv.organizationId,
          session.user.id,
          inv.organizationId,
          session.user.id
        ),
      db
        .prepare(
          `UPDATE "invitation"
           SET "status" = 'accepted'
           WHERE "id" = ?
             AND "status" = 'pending'
             AND EXISTS (
               SELECT 1 FROM "member"
               WHERE "organizationId" = ? AND "userId" = ?
             )
             AND EXISTS (
               SELECT 1 FROM "company_member_roles"
               WHERE "org_id" = ? AND "user_id" = ?
             )`
        )
        .bind(
          inv.id,
          inv.organizationId,
          session.user.id,
          inv.organizationId,
          session.user.id
        ),
    ]);

    if ((inviteUpdate?.meta?.changes ?? 0) !== 1) {
      return {
        ok: false,
        status: 409,
        message: "This invitation was already processed.",
      };
    }
  }

  if (session.sessionId) {
    await db
      .prepare(`UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?`)
      .bind(inv.organizationId, session.sessionId)
      .run();
  }

  return {
    ok: true,
    organizationId: inv.organizationId,
    companyName: inv.companyName,
    authRole: assignedAuthRole,
    businessRole: assignedBusinessRole,
    alreadyMember,
  };
}
