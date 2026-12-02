import { z } from "zod";
import { lookupCompanyMemberContext } from "../auth/auth";
import type { TenantContext } from "../auth/tenant";
import { NOTE_ID_REGEX } from "../notes/schemas";

export type ToolErrorResult = {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
};

export function toolError(text: string): ToolErrorResult {
  return {
    isError: true,
    content: [{ type: "text", text }],
  };
}

export const noteIdInputSchema = z
  .string()
  .trim()
  .regex(
    NOTE_ID_REGEX,
    "Expected a note ID formatted like 'note_a1b2c3d4e5f6'."
  )
  .describe(
    "Unique note identifier (format: note_<12 lowercase alphanumeric characters>), obtained from list_notes or create_note."
  );

/**
 * Re-verify the caller's live company membership and role in D1 before
 * executing privileged or role-sensitive company operations.
 */
export async function resolveLiveTenantForTool(
  db: D1Database,
  tenant: TenantContext
): Promise<{ ok: true; tenant: TenantContext } | { ok: false; result: ToolErrorResult }> {
  let live: TenantContext | null;
  try {
    live = await lookupCompanyMemberContext(db, tenant.userId, tenant.orgId);
  } catch (error) {
    console.error("Failed to verify company membership in D1", error);
    return {
      ok: false,
      result: toolError(
        "Temporary database error while verifying company membership. Please retry in a moment."
      ),
    };
  }

  if (!live) {
    return {
      ok: false,
      result: toolError(
        "Forbidden (403): Your membership in this company is no longer active."
      ),
    };
  }

  return { ok: true, tenant: live };
}

/**
 * Verify live D1 membership and require an active `admin` role before allowing
 * an admin-only tool to execute.
 */
export async function requireLiveAdminForTool(
  db: D1Database,
  tenant: TenantContext,
  toolName: string
): Promise<{ ok: true; tenant: TenantContext } | { ok: false; result: ToolErrorResult }> {
  const resolved = await resolveLiveTenantForTool(db, tenant);
  if (!resolved.ok) {
    return resolved;
  }

  const live = resolved.tenant;
  if (live.role !== "admin") {
    return {
      ok: false,
      result: toolError(
        `Forbidden (403): Only company admins can call ${toolName}. Your current role in "${live.companyName}" is "${live.role}".`
      ),
    };
  }

  return { ok: true, tenant: live };
}
