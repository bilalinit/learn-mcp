import { registerBilledTool } from "../billing/register";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import {
  getCompanySettingsForTenant,
  readCachedCompanySettings,
  writeCachedCompanySettings,
} from "../db/settings";
import {
  executeForLiveTenantInPostgres,
  resolveLiveTenantForTool,
} from "./errors";

/**
 * Register the read-only `get_company_settings` tool backed by Workers KV (`TENANT_SETTINGS`)
 * and Neon Postgres (`public.company_settings` with RLS).
 */
export function registerGetCompanySettingsTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  kv: KVNamespace | undefined,
  tenant: TenantContext
): void {
  registerBilledTool(server, "get_company_settings", "call",
    {
      title: "Get Company Settings",
      description:
        "Read the signed-in user's active company settings (currency, fiscal year start month, and sales alert threshold). Checks the company-scoped Workers KV cache first and falls back to PostgreSQL with row-level security; use update_company_settings (admin only) to change settings.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        currency: z.string(),
        fiscalYearStart: z.number().int().min(1).max(12),
        salesThreshold: z.number().min(0),
        configured: z.boolean(),
        source: z.enum(["kv_cache", "database", "default"]),
        updatedBy: z.string().optional(),
        updatedAt: z.string().optional(),
      }),
      scopeChallenge: requireScopes("tools:read"),
      annotations: {
        title: "Get Company Settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const liveAuth = await resolveLiveTenantForTool(db, tenant);
      if (!liveAuth.ok) {
        return liveAuth.result;
      }
      const live = liveAuth.tenant;

      const cached = await readCachedCompanySettings(kv, live);
      if (cached !== null) {
        const output = {
          companyId: live.orgId,
          companyName: live.companyName,
          ...cached,
          source: "kv_cache" as const,
        };
        return {
          content: [
            {
              type: "text",
              text: `Settings for "${live.companyName}" (${live.orgId}, from KV cache): currency=${output.currency}, fiscalYearStart=month ${output.fiscalYearStart}, salesThreshold=${output.salesThreshold.toFixed(2)}.`,
            },
          ],
          structuredContent: output,
        };
      }

      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        live,
        "reading company settings",
        (client, verifiedLive) => getCompanySettingsForTenant(client, verifiedLive)
      );
      if (!outcome.ok) {
        return outcome.result;
      }

      const settings = outcome.data;
      await writeCachedCompanySettings(kv, outcome.tenant, settings);

      const output = {
        companyId: outcome.tenant.orgId,
        companyName: outcome.tenant.companyName,
        ...settings,
        source: settings.configured ? ("database" as const) : ("default" as const),
      };

      return {
        content: [
          {
            type: "text",
            text: `Settings for "${outcome.tenant.companyName}" (${outcome.tenant.orgId}, ${output.source}): currency=${output.currency}, fiscalYearStart=month ${output.fiscalYearStart}, salesThreshold=${output.salesThreshold.toFixed(2)}.`,
          },
        ],
        structuredContent: output,
      };
    }
  );
}
