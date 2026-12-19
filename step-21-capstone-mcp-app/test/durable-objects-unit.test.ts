import { canonicalArgsHash as receiptKey } from "../src/security/confirmations";
/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  applyD1Migrations,
  env,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type AuthEnv,
  createAuth,
  ensureInitialOwnerRoleInDb,
  listUserOrganizationsFromDb,
  lookupCompanyMemberContext,
  lookupCompanyMemberStatus,
  recoverIncompleteInitialOwnerOrgsForUser,
  recoverInitialOwnerRoleInDb,
} from "../src/auth/auth";
import {
  acceptInvitationForSignedInUser,
  inviteCompanyMemberViaAdapter,
  removeCompanyMemberViaAdapter,
  updateCompanyMemberRoleViaAdapter,
} from "../src/auth/members";
import {
  WRITE_RATE_LIMIT_PER_MINUTE,
  getUserStateObjectName,
  getUserStateStub,
  type UserState,
} from "../src/do/user-state";

function getDoNamespace(): DurableObjectNamespace<UserState> {
  return (env as unknown as { USER_STATE: DurableObjectNamespace<UserState> })
    .USER_STATE;
}

describe("Step 21 UserState & D1 5-role foundation tests (no Neon)", () => {
  beforeAll(async () => {
    const testEnv = env as unknown as {
      DB: D1Database;
      TEST_MIGRATIONS?: D1Migration[];
    };
    if (testEnv.TEST_MIGRATIONS) {
      await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    }
  });

  it("builds tenant-scoped object names for UserState", () => {
    const a = getUserStateObjectName({ orgId: "org_a", userId: "user_1" });
    const b = getUserStateObjectName({ orgId: "org_b", userId: "user_1" });
    expect(a).toBe("org:org_a:user:user_1");
    expect(b).toBe("org:org_b:user:user_1");
    expect(a).not.toBe(b);
  });

  it("admits exactly 20 of 25 simultaneous consumeWriteRateLimit calls and resets after 60s", async () => {
    const stub = getUserStateStub(getDoNamespace(), {
      orgId: "org_ci_rate",
      userId: "user_ci_rate_1",
    });

    const fixedNow = 1_765_000_000_000;
    const results = await Promise.all(
      Array.from({ length: 25 }, () =>
        stub.consumeWriteRateLimit(fixedNow)
      )
    );

    const allowed = results.filter((r) => r.allowed);
    const blocked = results.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(WRITE_RATE_LIMIT_PER_MINUTE);
    expect(blocked).toHaveLength(5);

    const reset = await stub.consumeWriteRateLimit(fixedNow + 60_001);
    expect(reset.allowed).toBe(true);
  });

  it("prunes expired rate-limit events on alarm", async () => {
    const stub = getUserStateStub(getDoNamespace(), {
      orgId: "org_ci_alarm",
      userId: "user_ci_alarm_1",
    });
    await stub.consumeWriteRateLimit(Date.now() - 120_000);
    await runDurableObjectAlarm(stub);
    const status = await stub.getRateLimitStatus(Date.now());
    expect(status.used).toBe(0);
  });

  it("fails closed on missing or mismatched company_member_roles and recovers initial owner safely", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    const now = new Date().toISOString();

    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
           VALUES ('usr_owner_1', 'Ahmed Faisal', 'ahmed@faisaltraders.test', 1, ?, ?)`
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt")
           VALUES ('org_faisal_1', 'Faisal Traders', 'faisal-traders', ?)`
        )
        .bind(now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
           VALUES ('mem_owner_1', 'org_faisal_1', 'usr_owner_1', 'owner', ?)`
        )
        .bind(now),
    ]);

    // Before company_member_roles row exists -> fail closed!
    const missing = await lookupCompanyMemberStatus(db, "usr_owner_1", "org_faisal_1");
    expect(missing).toMatchObject({ kind: "invalid_config" });
    expect(await lookupCompanyMemberContext(db, "usr_owner_1", "org_faisal_1", "req_1")).toBeNull();

    // Recover missing initial owner role, then verify idempotency
    const recovered = await recoverInitialOwnerRoleInDb(db, "org_faisal_1", "usr_owner_1");
    expect(recovered).toEqual({ recovered: true });
    await ensureInitialOwnerRoleInDb(db, "org_faisal_1", "usr_owner_1");
    const alreadyAssigned = await recoverInitialOwnerRoleInDb(db, "org_faisal_1", "usr_owner_1");
    expect(alreadyAssigned.recovered).toBe(false);

    const active = await lookupCompanyMemberStatus(db, "usr_owner_1", "org_faisal_1");
    expect(active).toMatchObject({
      kind: "active",
      tenant: {
        authRole: "owner",
        businessRole: "owner",
        tier: "shared",
        dbBindingName: "HYPERDRIVE",
      },
    });

    // Tamper business_role into an inconsistent pair (member-level role with authRole=owner) -> fail closed!
    await db
      .prepare(
        `UPDATE "company_member_roles"
         SET "business_role" = 'warehouse_staff'
         WHERE "org_id" = 'org_faisal_1' AND "user_id" = 'usr_owner_1'`
      )
      .run();
    const inconsistent = await lookupCompanyMemberStatus(db, "usr_owner_1", "org_faisal_1");
    expect(inconsistent).toMatchObject({ kind: "invalid_config" });
    expect(await lookupCompanyMemberContext(db, "usr_owner_1", "org_faisal_1", "req_2")).toBeNull();
  });

  it("handles concurrent, unauthorized, multi-member, and automatic login-path owner recovery safely", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    const now = new Date().toISOString();

    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
           VALUES ('usr_rec_1', 'Rec Owner', 'rec@faisal.test', 1, ?, ?),
                  ('usr_rec_attacker', 'Attacker', 'att@faisal.test', 1, ?, ?)`
        )
        .bind(now, now, now, now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt")
           VALUES ('org_rec_partial', 'Partial Org', 'partial-org', ?),
                  ('org_rec_multi', 'Multi Org', 'multi-org', ?)`
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
           VALUES ('mem_rec_1', 'org_rec_partial', 'usr_rec_1', 'owner', ?),
                  ('mem_rec_m1', 'org_rec_multi', 'usr_rec_1', 'owner', ?),
                  ('mem_rec_m2', 'org_rec_multi', 'usr_rec_attacker', 'member', ?)`
        )
        .bind(now, now, now),
    ]);

    // Unauthorized user cannot claim ownership
    const unauth = await recoverInitialOwnerRoleInDb(db, "org_rec_partial", "usr_rec_attacker");
    expect(unauth.recovered).toBe(false);

    // Multi-member org cannot be auto-recovered
    const multi = await recoverInitialOwnerRoleInDb(db, "org_rec_multi", "usr_rec_1");
    expect(multi.recovered).toBe(false);

    // Concurrent recovery on partial org: exactly one succeeds
    const [r1, r2] = await Promise.all([
      recoverInitialOwnerRoleInDb(db, "org_rec_partial", "usr_rec_1"),
      recoverInitialOwnerRoleInDb(db, "org_rec_partial", "usr_rec_1"),
    ]);
    expect([r1.recovered, r2.recovered].filter(Boolean)).toHaveLength(1);

    // Subsequent login-path recovery finds 0 remaining and lists the recovered org without duplicating
    expect(await recoverIncompleteInitialOwnerOrgsForUser(db, "usr_rec_1")).toBe(0);
    const orgs = await listUserOrganizationsFromDb(db, "usr_rec_1");
    expect(orgs.map((o) => o.id)).toEqual(["org_rec_partial"]);
  });

  it("enforces atomic invitation acceptance, concurrent safety, role protection, and escalation blocks", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    const authEnv = env as unknown as AuthEnv;
    const auth = createAuth(authEnv, "http://localhost");
    const now = new Date().toISOString();

    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
           VALUES ('usr_inv_owner', 'Owner', 'inv-owner@faisal.test', 1, ?, ?),
                  ('usr_inv_admin', 'Admin', 'inv-admin@faisal.test', 1, ?, ?),
                  ('usr_inv_staff', 'Staff', 'inv-staff@faisal.test', 1, ?, ?),
                  ('usr_inv_wrong', 'Wrong', 'inv-wrong@faisal.test', 1, ?, ?),
                  ('usr_inv_existing', 'Existing', 'inv-existing@faisal.test', 1, ?, ?)`
        )
        .bind(now, now, now, now, now, now, now, now, now, now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt")
           VALUES ('org_inv_1', 'Faisal Inv Co', 'faisal-inv-co', ?)`
        )
        .bind(now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
           VALUES ('org_inv_1', 'shared', 'HYPERDRIVE', ?, ?)`
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
           VALUES ('mem_inv_owner', 'org_inv_1', 'usr_inv_owner', 'owner', ?),
                  ('mem_inv_admin', 'org_inv_1', 'usr_inv_admin', 'admin', ?),
                  ('mem_inv_existing', 'org_inv_1', 'usr_inv_existing', 'member', ?)`
        )
        .bind(now, now, now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "company_member_roles" ("org_id", "user_id", "business_role", "updated_by", "created_at", "updated_at")
           VALUES ('org_inv_1', 'usr_inv_owner', 'owner', 'usr_inv_owner', ?, ?),
                  ('org_inv_1', 'usr_inv_admin', 'administrator', 'usr_inv_owner', ?, ?),
                  ('org_inv_1', 'usr_inv_existing', 'warehouse_staff', 'usr_inv_owner', ?, ?)`
        )
        .bind(now, now, now, now, now, now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId", "activeOrganizationId")
           VALUES ('sess_inv_staff', ?, 'tok_sess_staff', ?, ?, 'usr_inv_staff', NULL)`
        )
        .bind(new Date(Date.now() + 3600_000).toISOString(), now, now),
    ]);

    const ownerCtx = {
      orgId: "org_inv_1",
      userId: "usr_inv_owner",
      authRole: "owner" as const,
      businessRole: "owner" as const,
      tier: "shared" as const,
      dbBindingName: "HYPERDRIVE" as const,
      requestId: "req_inv",
      userName: "Owner",
      companyName: "Faisal Inv Co",
    };
    const adminCtx = {
      ...ownerCtx,
      userId: "usr_inv_admin",
      authRole: "admin" as const,
      businessRole: "administrator" as const,
      userName: "Admin",
    };

    // Administrator cannot invite privileged role
    const esc = await inviteCompanyMemberViaAdapter(auth, db, adminCtx, {
      email: "inv-staff@faisal.test",
      businessRole: "purchasing_officer",
    });
    expect(esc.ok).toBe(false);

    // Owner invites staff as purchasing_officer
    const inv = await inviteCompanyMemberViaAdapter(auth, db, ownerCtx, {
      idempotencyKey: "test-invite",
      email: "inv-staff@faisal.test",
      businessRole: "purchasing_officer",
    });
    expect(await inviteCompanyMemberViaAdapter(auth, db, ownerCtx, {
      idempotencyKey: "test-invite",
      email: "inv-staff@faisal.test",
      businessRole: "purchasing_officer",
    })).toEqual(inv);
    expect(inv.ok).toBe(true);
    if (!inv.ok) return;

    // Wrong account rejected (403)
    const wrongUser = await acceptInvitationForSignedInUser(
      auth,
      db,
      { user: { id: "usr_inv_wrong", email: "inv-wrong@faisal.test", emailVerified: true } },
      inv.invitationId
    );
    expect(wrongUser).toMatchObject({ ok: false, status: 403 });

    // Concurrent acceptance: exactly 1 succeeds, 1 returns 409
    const [a1, a2] = await Promise.all([
      acceptInvitationForSignedInUser(
        auth,
        db,
        {
          sessionId: "sess_inv_staff",
          user: { id: "usr_inv_staff", email: "inv-staff@faisal.test", emailVerified: true },
        },
        inv.invitationId
      ),
      acceptInvitationForSignedInUser(
        auth,
        db,
        {
          sessionId: "sess_inv_staff",
          user: { id: "usr_inv_staff", email: "inv-staff@faisal.test", emailVerified: true },
        },
        inv.invitationId
      ),
    ]);
    const okCount = [a1, a2].filter((r) => r.ok).length;
    const conflictCount = [a1, a2].filter((r) => !r.ok && r.status === 409).length;
    expect(okCount).toBe(1);
    expect(conflictCount).toBe(1);

    // Missing invitation_business_roles fails closed and does not activate session
    const badInvId = "inv_missing_role";
    await db.batch([
      db
        .prepare(
          `INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "inviterId", "createdAt")
           VALUES (?, 'org_inv_1', 'inv-wrong@faisal.test', 'member', 'pending', ?, 'usr_inv_owner', ?)`
        )
        .bind(badInvId, new Date(Date.now() + 3600_000).toISOString(), now),
    ]);
    const missingRoleAccept = await acceptInvitationForSignedInUser(
      auth,
      db,
      { user: { id: "usr_inv_wrong", email: "inv-wrong@faisal.test", emailVerified: true } },
      badInvId
    );
    expect(missingRoleAccept).toMatchObject({ ok: false, status: 409 });

    // Existing member with different role keeps existing role (not overwritten)
    const dupInvId = "inv_existing_diff_role";
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    await db.batch([
      db
        .prepare(
          `INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "inviterId", "createdAt")
           VALUES (?, 'org_inv_1', 'inv-existing@faisal.test', 'member', 'pending', ?, 'usr_inv_owner', ?)`
        )
        .bind(dupInvId, futureIso, now),
      db
        .prepare(
          `INSERT INTO "invitation_business_roles" ("invitation_id", "org_id", "business_role", "assigned_by", "created_at")
           VALUES (?, 'org_inv_1', 'purchasing_officer', 'usr_inv_owner', ?)`
        )
        .bind(dupInvId, now),
    ]);
    const existingRes = await acceptInvitationForSignedInUser(
      auth,
      db,
      { user: { id: "usr_inv_existing", email: "inv-existing@faisal.test", emailVerified: true } },
      dupInvId
    );
    expect(existingRes).toMatchObject({
      ok: true,
      alreadyMember: true,
      businessRole: "warehouse_staff",
    });

    // Role update & atomic member removal
    const upd = await updateCompanyMemberRoleViaAdapter(auth, db, ownerCtx, {
      idempotencyKey: "test-role",
      email: "inv-staff@faisal.test",
      businessRole: "warehouse_supervisor",
    });
    expect(await updateCompanyMemberRoleViaAdapter(auth, db, ownerCtx, {
      idempotencyKey: "test-role",
      email: "inv-staff@faisal.test",
      businessRole: "warehouse_supervisor",
    })).toEqual(upd);
    expect(upd).toMatchObject({ ok: true, businessRole: "warehouse_supervisor" });

    // Simulate a lost target update after authorization. The assertion must roll back the receipt.
    await db.prepare(`CREATE TRIGGER skip_role_change BEFORE UPDATE ON company_member_roles
      WHEN OLD.user_id='usr_inv_staff' BEGIN SELECT RAISE(IGNORE); END`).run();
    try {
      const skipped = await updateCompanyMemberRoleViaAdapter(auth, db, ownerCtx, {
        email: "inv-staff@faisal.test", businessRole: "warehouse_staff", idempotencyKey: "skip-role",
      });
      expect(skipped.ok).toBe(false);
      expect(await db.prepare("SELECT 1 FROM membership_receipts WHERE operation_key=?").bind(await receiptKey("skip-role")).first()).toBeNull();
    } finally {
      await db.prepare("DROP TRIGGER skip_role_change").run();
    }

    const rem = await removeCompanyMemberViaAdapter(auth, db, ownerCtx, {
      idempotencyKey: "test-remove",
      email: "inv-staff@faisal.test",
    });
    expect(await removeCompanyMemberViaAdapter(auth, db, ownerCtx, {
      idempotencyKey: "test-remove",
      email: "inv-staff@faisal.test",
    })).toEqual(rem);
    const stored = await db.prepare("SELECT result_json FROM membership_receipts WHERE operation_key=?").bind(await receiptKey("test-remove")).first<{result_json:string}>();
    expect(stored?.result_json).not.toContain("@");
    expect(stored?.result_json).not.toContain("removedName");
    await db.prepare("UPDATE membership_receipts SET replay_until=1 WHERE operation_key=?").bind(await receiptKey("test-remove")).run();
    expect(await removeCompanyMemberViaAdapter(auth,db,ownerCtx,{
      email:"inv-staff@faisal.test",idempotencyKey:"test-remove",
    })).toMatchObject({ok:false,message:expect.stringContaining("expired")});
    expect(rem).toMatchObject({ ok: true, previousBusinessRole: "warehouse_supervisor" });
  });

  it("protects privileged pending invitations from administrator replacement and handles missing metadata", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    const authEnv = env as unknown as AuthEnv;
    const auth = createAuth(authEnv, "http://localhost");

    const ownerCtx = {
      orgId: "org_inv_1",
      userId: "usr_inv_owner",
      authRole: "owner" as const,
      businessRole: "owner" as const,
      tier: "shared" as const,
      dbBindingName: "HYPERDRIVE" as const,
      requestId: "req_inv_rep",
      userName: "Owner",
      companyName: "Faisal Inv Co",
    };
    const adminCtx = {
      ...ownerCtx,
      userId: "usr_inv_admin",
      authRole: "admin" as const,
      businessRole: "administrator" as const,
      userName: "Admin",
    };

    // 1. Admin replaces a permitted warehouse_staff invitation
    const staff1 = await inviteCompanyMemberViaAdapter(auth, db, adminCtx, {
      email: "rep-staff@faisal.test",
      businessRole: "warehouse_staff",
    });
    expect(staff1.ok).toBe(true);
    const staff2 = await inviteCompanyMemberViaAdapter(auth, db, adminCtx, {
      email: "rep-staff@faisal.test",
      businessRole: "warehouse_staff",
    });
    expect(staff2.ok).toBe(true);
    if (staff1.ok) {
      const row = await db
        .prepare(`SELECT "status" FROM "invitation" WHERE "id" = ?`)
        .bind(staff1.invitationId)
        .first<{ status: string }>();
      expect(row?.status).toBe("canceled");
    }

    // 2. Admin CANNOT replace purchasing_officer, warehouse_supervisor, or administrator invitations
    for (const [idx, privRole] of (
      ["purchasing_officer", "warehouse_supervisor", "administrator"] as const
    ).entries()) {
      const email = `priv-${idx}@faisal.test`;
      const privInv = await inviteCompanyMemberViaAdapter(auth, db, ownerCtx, {
        email,
        businessRole: privRole,
      });
      expect(privInv.ok).toBe(true);
      if (!privInv.ok) continue;

      const adminAttempt = await inviteCompanyMemberViaAdapter(auth, db, adminCtx, {
        email,
        businessRole: "warehouse_staff",
      });
      expect(adminAttempt.ok).toBe(false);

      // Original privileged invitation MUST remain pending
      const row = await db
        .prepare(`SELECT "status" FROM "invitation" WHERE "id" = ?`)
        .bind(privInv.invitationId)
        .first<{ status: string }>();
      expect(row?.status).toBe("pending");
    }

    // 3. Owner CAN replace a purchasing_officer invitation
    const ownerReplace = await inviteCompanyMemberViaAdapter(auth, db, ownerCtx, {
      email: "priv-0@faisal.test",
      businessRole: "warehouse_supervisor",
    });
    expect(ownerReplace.ok).toBe(true);

    // 4. Missing invitation_business_roles metadata fails closed and preserves pending row
    const orphanId = "inv_orphan_meta";
    await db
      .prepare(
        `INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "inviterId", "createdAt")
         VALUES (?, 'org_inv_1', 'orphan@faisal.test', 'member', 'pending', ?, 'usr_inv_owner', ?)`
      )
      .bind(orphanId, new Date(Date.now() + 3600_000).toISOString(), new Date().toISOString())
      .run();
    const orphanAttempt = await inviteCompanyMemberViaAdapter(auth, db, ownerCtx, {
      email: "orphan@faisal.test",
      businessRole: "warehouse_staff",
    });
    expect(orphanAttempt.ok).toBe(false);
    const orphanRow = await db
      .prepare(`SELECT "status" FROM "invitation" WHERE "id" = ?`)
      .bind(orphanId)
      .first<{ status: string }>();
    expect(orphanRow?.status).toBe("pending");

    // 5. Two simultaneous permitted replacements: at most one pending invitation remains
    const [sim1, sim2] = await Promise.all([
      inviteCompanyMemberViaAdapter(auth, db, ownerCtx, {
        email: "sim-replace@faisal.test",
        businessRole: "warehouse_staff",
      }),
      inviteCompanyMemberViaAdapter(auth, db, ownerCtx, {
        email: "sim-replace@faisal.test",
        businessRole: "purchasing_officer",
      }),
    ]);
    const simPending = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM "invitation"
         WHERE "organizationId" = 'org_inv_1' AND LOWER("email") = 'sim-replace@faisal.test' AND "status" = 'pending'`
      )
      .first<{ cnt: number }>();
    expect(Number(simPending?.cnt ?? 0)).toBe(1);
    expect([sim1.ok, sim2.ok].some(Boolean)).toBe(true);

    // 6. Simultaneous Owner + Administrator replacement attempts on a staff invite
    const baseStaff = await inviteCompanyMemberViaAdapter(auth, db, ownerCtx, {
      email: "race-oa@faisal.test",
      businessRole: "warehouse_staff",
    });
    expect(baseStaff.ok).toBe(true);
    const [ownerRace, adminRace] = await Promise.all([
      inviteCompanyMemberViaAdapter(auth, db, ownerCtx, {
        email: "race-oa@faisal.test",
        businessRole: "purchasing_officer",
      }),
      inviteCompanyMemberViaAdapter(auth, db, db ? adminCtx : adminCtx, {
        email: "race-oa@faisal.test",
        businessRole: "warehouse_staff",
      }),
    ]);
    const racePending = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM "invitation"
         WHERE "organizationId" = 'org_inv_1' AND LOWER("email") = 'race-oa@faisal.test' AND "status" = 'pending'`
      )
      .first<{ cnt: number }>();
    expect(Number(racePending?.cnt ?? 0)).toBe(1);
    expect([ownerRace.ok, adminRace.ok].some(Boolean)).toBe(true);

    // 7. Stale invitation acceptance after replacement is rejected (409)
    if (staff1.ok) {
      const staleAccept = await acceptInvitationForSignedInUser(
        auth,
        db,
        { user: { id: "usr_inv_staff", email: "rep-staff@faisal.test", emailVerified: true } },
        staff1.invitationId
      );
      expect(staleAccept).toMatchObject({ ok: false, status: 409 });
    }

    // 8. Cross-company invitations using the same email do not interfere
    const now = new Date().toISOString();
    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt")
           VALUES ('org_inv_2', 'Decoy Co', 'decoy-co', ?)`
        )
        .bind(now),
      db
        .prepare(
          `INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
           VALUES ('mem_inv2_owner', 'org_inv_2', 'usr_inv_owner', 'owner', ?)`
        )
        .bind(now),
    ]);
    const otherOrgCtx = { ...ownerCtx, orgId: "org_inv_2", companyName: "Decoy Co" };
    await expect(inviteCompanyMemberViaAdapter(auth, db, otherOrgCtx, {
      email: "rep-staff@faisal.test", businessRole: "purchasing_officer",
    })).rejects.toThrow(/CHECK constraint/);
    await db.prepare(`INSERT INTO company_member_roles
      (org_id,user_id,business_role,updated_by,created_at,updated_at)
      VALUES ('org_inv_2','usr_inv_owner','owner','usr_inv_owner',?,?)`).bind(now,now).run();
    const crossOrgInv = await inviteCompanyMemberViaAdapter(auth, db, otherOrgCtx, {
      email: "rep-staff@faisal.test",
      businessRole: "purchasing_officer",
    });
    expect(crossOrgInv.ok).toBe(true);
    if (staff2.ok) {
      const stillPending = await db
        .prepare(`SELECT "status" FROM "invitation" WHERE "id" = ?`)
        .bind(staff2.invitationId)
        .first<{ status: string }>();
      expect(stillPending?.status).toBe("pending");
    }
  });
});
it("runs the scheduled Worker with local D1, expires receipt bodies and queues directory work",async()=>{
  const worker=(await import("../src/index")).default;
  const db=(env as unknown as AuthEnv).DB;
  await applyD1Migrations(db,(env as unknown as {TEST_MIGRATIONS:D1Migration[]}).TEST_MIGRATIONS);
  const now=Date.now();
  await db.prepare("INSERT INTO organization(id,name,slug,createdAt) VALUES ('org_test','Test','test-scheduler',?)").bind(now).run();
  await db.prepare("INSERT INTO membership_receipts VALUES ('org_test','expired','actor','owner','remove','hash','{}',1)").run();
  await db.prepare("INSERT INTO membership_receipts VALUES ('org_test','live','actor','owner','remove','hash','{}',?)").bind(now+60000).run();
  const messages:unknown[]=[];
  await worker.scheduled({scheduledTime:now} as ScheduledController,{
    DB:db,EVENTS_QUEUE:{sendBatch:async(batch:unknown[])=>messages.push(...batch),send:async()=>{}},
  } as unknown as AuthEnv);
  const organizations = await db.prepare("SELECT id FROM organization ORDER BY id LIMIT 25").all<{id:string}>();
  expect(messages).toEqual(organizations.results.map(({id}) => ({
    body:expect.objectContaining({kind:"daily-tenant",tenantEnvelope:expect.objectContaining({orgId:id})}),
  })));
  expect(await db.prepare("SELECT replay_until FROM membership_receipts WHERE operation_key='expired'").first("replay_until")).toBe(0);
  expect(await db.prepare("SELECT replay_until FROM membership_receipts WHERE operation_key='live'").first("replay_until")).toBe(now+60000);
});
