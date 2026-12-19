import { screenText } from "./screen-text";
import { hasCapability, canViewSupplierPrices, type Capability } from "../auth/permissions";
import type { TenantContext } from "../auth/tenant";
import { viewKey } from "../tools/runtime";
import { screenSchema, type Screen } from "./contracts";

const requirements: Record<string, [Capability, string?]> = {
  create: ["purchase_orders:create_routine"],
  receive: ["receipts:write"],
  review: ["purchase_orders:approve_exception", "tools:admin"],
  cancel: ["purchase_orders:cancel_routine", "tools:destructive"],
  cancelException: ["purchase_orders:cancel_approved_or_partial", "tools:destructive"],
  revision: ["price_revisions:approve", "tools:admin"],
};

export async function present(
  screen: Screen["screen"],
  live: TenantContext,
  scopes: readonly string[] | undefined,
  filters: object,
  data: object,
  text: string,
) {
  const actions = Object.entries(requirements)
    .filter(
      ([, [cap, scope]]) =>
        hasCapability(live, cap) &&
        scopes?.includes("tools:write") &&
        (!scope || scopes.includes(scope)),
    )
    .map(([key]) => key);
  const empty = "totalCount" in data && data.totalCount === 0;
  const meta = {
    companyName: live.companyName,
    role: live.businessRole,
    contextKey: await viewKey(live),
    redactedFinancials: !canViewSupplierPrices(live),
    actions,
    filters,
    uiState: empty ? "empty" : "ready",
  };
  const structuredContent = screenSchema.parse({ ...data, screen, meta });
  const applied = Object.entries(filters)
    .map(([key, value]) => key + "=" + JSON.stringify(value))
    .join(", ");
  return {
    structuredContent,
    text: [live.companyName + " · " + live.businessRole, applied, text, screenText(structuredContent)]
      .filter(Boolean)
      .join("\n"),
  };
}
