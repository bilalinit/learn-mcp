import type { Client } from "pg";
import {
  embed,
  type EmbedEnvLike,
  EmbeddingError,
  isTestEmbedderEnabled,
} from "../ai/embed";
import { lookupCompanyMemberContext } from "../auth/auth";
import type { TenantContext } from "../auth/tenant";
import {
  ClientSafeDatabaseError,
  DatabaseConfigurationError,
  redactConnectionStrings,
} from "../db/client";
import { logTenantError } from "../db/redact";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";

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

/**
 * Convert Postgres configuration or query errors into safe, recoverable MCP tool
 * errors without leaking credentials, connection strings, or raw SQL internals.
 */
export function databaseToolError(
  error: unknown,
  action: string,
  options?: { transientRetryHint?: string }
): ToolErrorResult {
  if (error instanceof DatabaseConfigurationError) {
    console.error(
      `Database configuration error while ${action}:`,
      redactConnectionStrings(error.message)
    );
    return toolError(
      `Database configuration is missing or invalid while ${action}. Configure the HYPERDRIVE binding and retry.`
    );
  }

  if (error instanceof ClientSafeDatabaseError) {
    const safeMessage = redactConnectionStrings(error.message);
    console.error(`Database state error while ${action}:`, safeMessage);
    return toolError(safeMessage);
  }

  const pgCode =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
  const sanitizedForLog = redactConnectionStrings(error);
  console.error(
    `Postgres error while ${action}${pgCode ? ` [${pgCode}]` : ""}:`,
    sanitizedForLog
  );

  const guidance = options?.transientRetryHint ?? "Please retry in a moment.";
  return toolError(`Temporary database error while ${action}. ${guidance}`);
}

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
    live = await lookupCompanyMemberContext(
      db,
      tenant.userId,
      tenant.orgId,
      tenant.requestId
    );
  } catch (error) {
    logTenantError(
      "Failed to verify company membership in D1:",
      {
        orgId: tenant.orgId,
        userId: tenant.userId,
        requestId: tenant.requestId,
        tier: tenant.tier,
      },
      error
    );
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

export async function embedTextsForTool(
  texts: readonly string[],
  aiEnv: EmbedEnvLike,
  action: string
): Promise<{ ok: true; vectors: number[][] } | { ok: false; result: ToolErrorResult }> {
  try {
    const useTestEmbedder = isTestEmbedderEnabled(aiEnv);
    const vectors = await embed(texts, {
      ai: aiEnv.AI,
      useTestEmbedder,
    });
    return { ok: true, vectors };
  } catch (error) {
    if (error instanceof EmbeddingError) {
      return {
        ok: false,
        result: toolError(`Embedding failed while ${action}: ${error.message}`),
      };
    }
    return {
      ok: false,
      result: toolError(`Temporary AI embedding error while ${action}. Please retry in a moment.`),
    };
  }
}

/**
 * Re-verify live D1 company membership BEFORE routing to the tenant's Hyperdrive
 * database via `forRoutedTenant`, and wrap DB/config failures safely via `databaseToolError`.
 */
export async function executeForLiveTenantInPostgres<T>(
  db: D1Database,
  bindings: TenantDatabaseBindings,
  tenant: TenantContext,
  action: string,
  fn: (client: Client, liveTenant: TenantContext) => Promise<T>,
  options?: { transientRetryHint?: string }
): Promise<
  | { ok: true; tenant: TenantContext; data: T }
  | { ok: false; result: ToolErrorResult }
> {
  const authorized = await resolveLiveTenantForTool(db, tenant);
  if (!authorized.ok) {
    return authorized;
  }

  try {
    const data = await forRoutedTenant(bindings, authorized.tenant, (client) =>
      fn(client, authorized.tenant)
    );
    return { ok: true, tenant: authorized.tenant, data };
  } catch (error) {
    return {
      ok: false,
      result: databaseToolError(error, action, options),
    };
  }
}
