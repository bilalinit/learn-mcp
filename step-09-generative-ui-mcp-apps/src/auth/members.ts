import { getOrgAdapter } from "better-auth/plugins/organization";
import {
  type AuthInstance,
  ORGANIZATION_PLUGIN_OPTIONS,
  revokeMemberAccessInDb,
} from "./auth";
import {
  type CompanyRole,
  type TenantContext,
  normalizeCompanyRole,
  validateTenantSegment,
} from "./tenant";

export type InviteMemberResult =
  | {
      ok: true;
      invitationId: string;
      companyId: string;
      companyName: string;
      email: string;
      role: CompanyRole;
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
      previousRole: CompanyRole;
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
      role: CompanyRole;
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

/**
 * Create a pending organization invitation via Better Auth's organization DB adapter
 * inside a verified live-admin tenant context.
 */
export async function inviteCompanyMemberViaAdapter(
  auth: AuthInstance,
  liveAdmin: TenantContext,
  input: { email: string; role: CompanyRole }
): Promise<InviteMemberResult> {
  const safeOrgId = validateTenantSegment("orgId", liveAdmin.orgId);
  const safeInviterId = validateTenantSegment("userId", liveAdmin.userId);
  const normalizedEmail = input.email.trim().toLowerCase();

  const { authCtx, orgAdapter } = await resolveOrgAdapter(auth);

  const existingMember = await orgAdapter.findMemberByEmail({
    email: normalizedEmail,
    organizationId: safeOrgId,
  });
  if (existingMember) {
    return {
      ok: false,
      message: `A user with email "${normalizedEmail}" is already a member of "${liveAdmin.companyName}".`,
    };
  }

  const pendingInvitations = await orgAdapter.findPendingInvitation({
    email: normalizedEmail,
    organizationId: safeOrgId,
  });
  for (const pending of pendingInvitations) {
    await orgAdapter.updateInvitation({
      invitationId: pending.id,
      status: "canceled",
      fromStatus: "pending",
    });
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

  const created = await orgAdapter.createInvitation({
    invitation: {
      email: normalizedEmail,
      role: input.role,
      organizationId: safeOrgId,
      teamIds: [],
    },
    user: inviterUser,
  });

  const expiresAtIso =
    created.expiresAt instanceof Date
      ? created.expiresAt.toISOString()
      : new Date(created.expiresAt).toISOString();

  return {
    ok: true,
    invitationId: created.id,
    companyId: safeOrgId,
    companyName: liveAdmin.companyName,
    email: normalizedEmail,
    role: normalizeCompanyRole(created.role) ?? input.role,
    status: "pending",
    expiresAt: expiresAtIso,
    acceptPath: `/accept-invitation?id=${encodeURIComponent(created.id)}`,
  };
}

/**
 * Remove a member from the verified admin's company via Better Auth's organization DB adapter
 * and immediately revoke their OAuth tokens and active session org for that company.
 */
export async function removeCompanyMemberViaAdapter(
  auth: AuthInstance,
  db: D1Database,
  liveAdmin: TenantContext,
  input: { email: string }
): Promise<RemoveMemberResult> {
  const safeOrgId = validateTenantSegment("orgId", liveAdmin.orgId);
  const normalizedEmail = input.email.trim().toLowerCase();

  const { orgAdapter } = await resolveOrgAdapter(auth);

  const target = await orgAdapter.findMemberByEmail({
    email: normalizedEmail,
    organizationId: safeOrgId,
  });

  if (!target) {
    return {
      ok: false,
      message: `No member with email "${normalizedEmail}" was found in "${liveAdmin.companyName}".`,
    };
  }

  if (target.userId === liveAdmin.userId) {
    return {
      ok: false,
      message:
        "You cannot remove yourself via remove_member. Have another company admin remove your membership instead.",
    };
  }

  const targetRole = normalizeCompanyRole(target.role) ?? "member";
  if (targetRole === "admin") {
    const { members } = await orgAdapter.listMembers({
      organizationId: safeOrgId,
    });
    const adminCount = members.filter(
      (m) => normalizeCompanyRole(m.role) === "admin"
    ).length;
    if (adminCount <= 1) {
      return {
        ok: false,
        message: `Cannot remove "${normalizedEmail}" because they are the last remaining admin of "${liveAdmin.companyName}".`,
      };
    }
  }

  // Revoke tokens, consents, and active org session BEFORE deleting the member row
  // so a transient D1 revocation error cannot leave live tokens without a member.
  await revokeMemberAccessInDb(db, target.userId, safeOrgId);

  await orgAdapter.deleteMember({
    memberId: target.id,
    organizationId: safeOrgId,
    userId: target.userId,
  });

  return {
    ok: true,
    companyId: safeOrgId,
    companyName: liveAdmin.companyName,
    removedUserId: target.userId,
    removedEmail: target.user.email,
    removedName: target.user.name,
    previousRole: targetRole,
  };
}

/**
 * Inspect an invitation for the `/accept-invitation` page, enforcing verified-email
 * and exact case-insensitive email match before revealing company details.
 */
export async function inspectInvitationForSignedInUser(
  auth: AuthInstance,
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
        role: CompanyRole;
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
      message: "This invitation has expired. Ask a company admin for a new invitation.",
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

  return {
    ok: true,
    invitation: {
      id: invitation.id,
      organizationId: invitation.organizationId,
      companyName: org.name,
      email: invitation.email,
      role: normalizeCompanyRole(invitation.role) ?? "member",
      expiresAt: new Date(expiresAtMs).toISOString(),
    },
  };
}

/**
 * Accept a pending company invitation for a signed-in user whose verified email matches.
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

  const transitioned = await orgAdapter.updateInvitation({
    invitationId: inv.id,
    status: "accepted",
    fromStatus: "pending",
  });
  if (!transitioned) {
    return {
      ok: false,
      status: 409,
      message: "This invitation was already processed.",
    };
  }

  let alreadyMember = false;
  let assignedRole = inv.role;

  if (existingMember) {
    alreadyMember = true;
    assignedRole = normalizeCompanyRole(existingMember.role) ?? inv.role;
  } else {
    await orgAdapter.createMember({
      organizationId: inv.organizationId,
      userId: session.user.id,
      role: inv.role,
      createdAt: new Date(),
    });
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
    role: assignedRole,
    alreadyMember,
  };
}
