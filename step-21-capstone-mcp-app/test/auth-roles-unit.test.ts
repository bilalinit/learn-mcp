import { describe, expect, it } from "vitest";
import { DISABLED_AUTH_PATHS, ORGANIZATION_PLUGIN_OPTIONS } from "../src/auth/auth";
import {
  canManageMemberRole,
  canReceiveEvent,
  canViewCustomerIdentity,
  canViewSupplierPrices,
  hasCapability,
  redactConfidentialPricing,
} from "../src/auth/permissions";
import {
  BUSINESS_ROLES,
  INVITABLE_BUSINESS_ROLES,
  expectedAuthRoleForBusinessRole,
  isConsistentRolePair,
  normalizeAuthRole,
  normalizeBusinessRole,
  normalizeInvitableBusinessRole,
} from "../src/auth/tenant";

describe("Step 21 5-role authorization & privilege-escalation boundaries", () => {
  it("maps the 5 business roles to 3 Better Auth organization roles without collapsing owner into admin", () => {
    expect(expectedAuthRoleForBusinessRole("owner")).toBe("owner");
    expect(expectedAuthRoleForBusinessRole("administrator")).toBe("admin");
    expect(expectedAuthRoleForBusinessRole("warehouse_supervisor")).toBe("member");
    expect(expectedAuthRoleForBusinessRole("warehouse_staff")).toBe("member");
    expect(expectedAuthRoleForBusinessRole("purchasing_officer")).toBe("member");

    expect(ORGANIZATION_PLUGIN_OPTIONS.creatorRole).toBe("owner");
    expect(normalizeAuthRole("owner")).toBe("owner");
    expect(normalizeAuthRole("admin")).toBe("admin");
    expect(normalizeBusinessRole("owner")).toBe("owner");
    expect(normalizeInvitableBusinessRole("owner")).toBeNull();
    expect(INVITABLE_BUSINESS_ROLES).not.toContain("owner");
  });

  it("fails closed on mismatched authRole / businessRole pairs", () => {
    for (const role of BUSINESS_ROLES) {
      expect(isConsistentRolePair(expectedAuthRoleForBusinessRole(role), role)).toBe(true);
    }
    expect(isConsistentRolePair("admin", "owner")).toBe(false);
    expect(isConsistentRolePair("member", "administrator")).toBe(false);
    expect(isConsistentRolePair("admin", "purchasing_officer")).toBe(false);
    expect(isConsistentRolePair("owner", "administrator")).toBe(false);
  });

  it("prevents self-modification, owner changes, and administrator privilege escalation", () => {
    expect(
      canManageMemberRole({
        actorBusinessRole: "owner",
        targetCurrentRole: "administrator",
        targetNewRole: "warehouse_staff",
        isSelf: true,
      }).allowed
    ).toBe(false);

    expect(
      canManageMemberRole({
        actorBusinessRole: "owner",
        targetCurrentRole: "warehouse_staff",
        targetNewRole: "owner",
        isSelf: false,
      }).allowed
    ).toBe(false);

    expect(
      canManageMemberRole({
        actorBusinessRole: "owner",
        targetCurrentRole: "owner",
        isSelf: false,
      }).allowed
    ).toBe(false);

    // Administrator cannot invite or promote purchasing_officer, warehouse_supervisor, or administrator
    for (const privileged of ["purchasing_officer", "warehouse_supervisor", "administrator"] as const) {
      expect(
        canManageMemberRole({
          actorBusinessRole: "administrator",
          targetNewRole: privileged,
          isSelf: false,
        }).allowed
      ).toBe(false);
      expect(
        canManageMemberRole({
          actorBusinessRole: "administrator",
          targetCurrentRole: "warehouse_staff",
          targetNewRole: privileged,
          isSelf: false,
        }).allowed
      ).toBe(false);
    }

    // Administrator CAN invite and remove warehouse_staff
    expect(
      canManageMemberRole({
        actorBusinessRole: "administrator",
        targetNewRole: "warehouse_staff",
        isSelf: false,
      }).allowed
    ).toBe(true);
    expect(
      canManageMemberRole({
        actorBusinessRole: "administrator",
        targetCurrentRole: "warehouse_staff",
        isSelf: false,
      }).allowed
    ).toBe(true);

    // Owner CAN manage non-owner privileged roles
    expect(
      canManageMemberRole({
        actorBusinessRole: "owner",
        targetCurrentRole: "warehouse_staff",
        targetNewRole: "purchasing_officer",
        isSelf: false,
      }).allowed
    ).toBe(true);
  });

  it("enforces confidential supplier pricing and customer identity boundaries", () => {
    expect(canViewSupplierPrices({ businessRole: "owner" })).toBe(true);
    expect(canViewSupplierPrices({ businessRole: "purchasing_officer" })).toBe(true);
    expect(canViewSupplierPrices({ businessRole: "warehouse_supervisor" })).toBe(false);
    expect(canViewSupplierPrices({ businessRole: "warehouse_staff" })).toBe(false);
    expect(canViewSupplierPrices({ businessRole: "administrator" })).toBe(false);

    expect(canViewCustomerIdentity({ businessRole: "warehouse_staff" })).toBe(false);
    expect(canViewCustomerIdentity({ businessRole: "administrator" })).toBe(true);
    expect(hasCapability({ businessRole: "administrator" }, "customers:write")).toBe(false);

    const sample = {
      purchaseOrderId: "po_1",
      supplierName: "Lahore Mills",
      totalPaisa: 12_000_000,
      unitCostPaisa: 120_000,
    };
    const staffView = redactConfidentialPricing(sample, { businessRole: "warehouse_staff" });
    expect(staffView.totalPaisa).toBeUndefined();
    expect(staffView.unitCostPaisa).toBeUndefined();
    expect(staffView.purchaseOrderId).toBe("po_1");

    const ownerView = redactConfidentialPricing(sample, { businessRole: "owner" });
    expect(ownerView.totalPaisa).toBe(12_000_000);

    // Recursive redaction across nested objects and arrays
    const nested = {
      purchaseOrderId: "po_2",
      lines: [
        { sku: "OIL-5L", qty: 10, unitCostPaisa: 45_000, nestedMeta: { lineTotalPaisa: 450_000 } },
      ],
      budgetSummary: { monthlyBudgetPaisa: 300_000_000, remainingAmountPaisa: 120_000_000 },
    };
    const redactedNested = redactConfidentialPricing(nested, { businessRole: "administrator" }) as {
      lines: Array<Record<string, unknown>>;
      budgetSummary: Record<string, unknown>;
    };
    expect(redactedNested.lines[0]?.sku).toBe("OIL-5L");
    expect(redactedNested.lines[0]?.unitCostPaisa).toBeUndefined();
    expect((redactedNested.lines[0]?.nestedMeta as Record<string, unknown>)?.lineTotalPaisa).toBeUndefined();
    expect(redactedNested.budgetSummary.monthlyBudgetPaisa).toBeUndefined();
    expect(redactedNested.budgetSummary.remainingAmountPaisa).toBeUndefined();
  });

  it("enforces role-based event authorization across all 5 roles", () => {
    expect(canReceiveEvent({ businessRole: "owner" }, "po.approval_required")).toBe(true);
    expect(canReceiveEvent({ businessRole: "purchasing_officer" }, "po.approval_required")).toBe(true);
    expect(canReceiveEvent({ businessRole: "administrator" }, "po.approval_required")).toBe(false);
    expect(canReceiveEvent({ businessRole: "warehouse_supervisor" }, "po.approval_required")).toBe(false);
    expect(canReceiveEvent({ businessRole: "warehouse_staff" }, "po.approval_required")).toBe(false);

    expect(canReceiveEvent({ businessRole: "warehouse_supervisor" }, "adjustment.approval_required")).toBe(true);
    expect(canReceiveEvent({ businessRole: "administrator" }, "adjustment.approval_required")).toBe(true);
    expect(canReceiveEvent({ businessRole: "warehouse_staff" }, "adjustment.approval_required")).toBe(false);
    expect(canReceiveEvent({ businessRole: "purchasing_officer" }, "adjustment.approval_required")).toBe(false);

    expect(canReceiveEvent({ businessRole: "warehouse_staff" }, "stock.shortage_risk")).toBe(true);
    expect(canReceiveEvent({ businessRole: "warehouse_staff" }, "delivery.discrepancy")).toBe(true);
  });

  it("blocks direct Better Auth organization mutation endpoints", () => {
    expect(DISABLED_AUTH_PATHS).toContain("/organization/create");
    expect(DISABLED_AUTH_PATHS).toContain("/organization/invite-member");
    expect(DISABLED_AUTH_PATHS).toContain("/organization/update-member-role");
    expect(DISABLED_AUTH_PATHS).toContain("/organization/remove-member");
    expect(DISABLED_AUTH_PATHS).toContain("/organization/accept-invitation");
    expect(DISABLED_AUTH_PATHS).toContain("/organization/leave");
    expect(DISABLED_AUTH_PATHS).toContain("/token");
  });
});
