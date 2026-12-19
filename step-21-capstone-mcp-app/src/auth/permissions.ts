import type { BusinessRole, TenantContext } from "./tenant.ts";

/**
 * Definitive Stage 1B capability set for Stockroom Inventory.
 * Business authorization is checked against live D1 `businessRole`,
 * completely independent of Better Auth `authRole` and OAuth token scopes.
 */
export const CAPABILITIES = [
  "inventory:read",
  "supplier_prices:read",
  "budgets:read",
  "customers:read_summary",
  "customers:write",
  "products_packs:write",
  "suppliers:write",
  "suppliers:establish",
  "reservations:read",
  "reservations:write",
  "dispatches:write",
  "receipts:write",
  "quarantine:flag",
  "quarantine:dispose",
  "adjustments:request",
  "adjustments:approve",
  "purchase_orders:read",
  "purchase_orders:create_routine",
  "purchase_orders:cancel_routine",
  "purchase_orders:cancel_approved_or_partial",
  "purchase_orders:approve_exception",
  "price_revisions:propose",
  "price_revisions:approve",
  "purchasing_policy:write",
  "imports:opening_inventory",
  "audit_events:read",
  "company_data:export",
  "members:read",
  "members:manage_staff",
  "members:manage_privileged",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

const ROLE_CAPABILITY_MAP: Record<BusinessRole, ReadonlySet<Capability>> = {
  owner: new Set<Capability>(CAPABILITIES),

  warehouse_supervisor: new Set<Capability>([
    "inventory:read",
    "customers:read_summary",
    "customers:write",
    "reservations:read",
    "reservations:write",
    "dispatches:write",
    "receipts:write",
    "quarantine:flag",
    "adjustments:request",
    "purchase_orders:read",
    "audit_events:read",
  ]),

  warehouse_staff: new Set<Capability>([
    "inventory:read",
    "reservations:read",
    "dispatches:write",
    "receipts:write",
    "quarantine:flag",
    "purchase_orders:read",
    "audit_events:read",
  ]),

  purchasing_officer: new Set<Capability>([
    "inventory:read",
    "supplier_prices:read",
    "budgets:read",
    "products_packs:write",
    "suppliers:write",
    "purchase_orders:read",
    "purchase_orders:create_routine",
    "purchase_orders:cancel_routine",
    "price_revisions:propose",
    "audit_events:read",
  ]),

  administrator: new Set<Capability>([
    "inventory:read",
    "customers:read_summary", // Read-only: Administrator cannot modify customers.
    "products_packs:write",
    "adjustments:request",
    "imports:opening_inventory",
    "audit_events:read",
    "company_data:export",
    "members:read",
    "members:manage_staff", // Strictly warehouse_staff only; never privileged roles.
  ]),
};

export function roleHasCapability(
  businessRole: BusinessRole,
  capability: Capability
): boolean {
  return ROLE_CAPABILITY_MAP[businessRole].has(capability);
}

export function hasCapability(
  tenant: Pick<TenantContext, "businessRole">,
  capability: Capability
): boolean {
  return roleHasCapability(tenant.businessRole, capability);
}

export function canViewSupplierPrices(
  tenant: Pick<TenantContext, "businessRole">
): boolean {
  return hasCapability(tenant, "supplier_prices:read");
}

export function canViewCustomerIdentity(
  tenant: Pick<TenantContext, "businessRole">
): boolean {
  return hasCapability(tenant, "customers:read_summary");
}

export type RoleManagementCheck =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Enforce privilege-escalation, self-promotion, and ownership boundaries for
 * member invitations, role updates, and member removals.
 *
 * - Ownership transfer is excluded: nobody may assign or remove `owner` via member tools.
 * - Self-modification is blocked for all roles.
 * - Only `owner` may grant, modify, or remove privileged roles
 *   (`administrator`, `purchasing_officer`, `warehouse_supervisor`).
 * - `administrator` may only manage `warehouse_staff`.
 */
export function canManageMemberRole(input: {
  actorBusinessRole: BusinessRole;
  targetCurrentRole?: BusinessRole;
  targetNewRole?: BusinessRole;
  isSelf: boolean;
}): RoleManagementCheck {
  if (input.isSelf) {
    return {
      allowed: false,
      reason: "Forbidden: you cannot modify or remove your own role or membership.",
    };
  }

  if (input.targetCurrentRole === "owner" || input.targetNewRole === "owner") {
    return {
      allowed: false,
      reason:
        "Forbidden: company ownership changes and owner removals are excluded from member management.",
    };
  }

  if (input.actorBusinessRole === "owner") {
    return { allowed: true };
  }

  if (input.actorBusinessRole === "administrator") {
    if (
      (input.targetCurrentRole !== undefined &&
        input.targetCurrentRole !== "warehouse_staff") ||
      (input.targetNewRole !== undefined &&
        input.targetNewRole !== "warehouse_staff")
    ) {
      return {
        allowed: false,
        reason:
          "Forbidden: administrators may only invite, update, or remove warehouse_staff members. Only the company owner can manage privileged roles.",
      };
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: `Forbidden: role "${input.actorBusinessRole}" cannot manage company members.`,
  };
}

const CONFIDENTIAL_PRICE_KEYS = new Set<string>([
  "unitCostPaisa",
  "unit_cost_paisa",
  "lastUnitCostPaisa",
  "last_unit_cost_paisa",
  "revisedUnitCostPaisa",
  "revised_unit_cost_paisa",
  "lineTotalPaisa",
  "line_total_paisa",
  "totalPaisa",
  "total_paisa",
  "committedPaisa",
  "committed_paisa",
  "spentPaisa",
  "spent_paisa",
  "monthlyBudgetPaisa",
  "monthly_budget_paisa",
  "routinePoLimitPaisa",
  "routine_po_limit_paisa",
]);

const CONFIDENTIAL_PRICE_KEY_RE =
  /(?:cost|price|budget|paisa|committed|spent|po_limit|margin|discount)(?:_?paisa)?$/i;

function isConfidentialPriceKey(key: string, extraBlocked?: ReadonlySet<string>): boolean {
  return (
    CONFIDENTIAL_PRICE_KEYS.has(key) ||
    CONFIDENTIAL_PRICE_KEY_RE.test(key) ||
    (extraBlocked?.has(key) ?? false)
  );
}

function redactRecursive(
  value: unknown,
  extraBlocked: ReadonlySet<string> | undefined,
  depth: number
): unknown {
  if (depth > 16) return null; // Never pass an uninspected subtree through.
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, extraBlocked, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!isConfidentialPriceKey(key, extraBlocked)) {
      out[key] = redactRecursive(entry, extraBlocked, depth + 1);
    }
  }
  return out;
}

/**
 * Strip confidential purchasing pricing fields (including nested objects and arrays)
 * when returning records or events to roles without `supplier_prices:read`.
 */
export function redactConfidentialPricing<T extends Record<string, unknown>>(
  record: T,
  tenant: Pick<TenantContext, "businessRole">,
  priceKeys?: readonly string[]
): Partial<T> {
  if (canViewSupplierPrices(tenant)) {
    return record;
  }
  const extraBlocked = priceKeys ? new Set(priceKeys) : undefined;
  return redactRecursive(record, extraBlocked, 0) as Partial<T>;
}

const EVENT_REQUIRED_CAPABILITY = {
  "stock.shortage_risk": "inventory:read",
  "delivery.discrepancy": "inventory:read",
  "delivery.overdue": "purchase_orders:read",
  "po.approval_required": "budgets:read",
  "adjustment.approval_required": "adjustments:request",
} as const satisfies Record<string, Capability>;

/**
 * Authorize whether a caller/subscriber with `tenant.businessRole` is allowed
 * to subscribe to, poll, or receive webhooks for a specific MCP event type.
 */
export function canReceiveEvent(
  tenant: Pick<TenantContext, "businessRole">,
  eventName: string
): boolean {
  if (!Object.hasOwn(EVENT_REQUIRED_CAPABILITY, eventName)) {
    return false;
  }
  const required =
    EVENT_REQUIRED_CAPABILITY[eventName as keyof typeof EVENT_REQUIRED_CAPABILITY];
  return hasCapability(tenant, required);
}
