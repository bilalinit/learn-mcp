import {recordMutation} from "../billing/mutations";
import { registerBilledTool } from "../billing/register";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";
import type { UserState } from "../do/user-state";
import {
  clearCachedCompanySettings,
  upsertCompanySettingsForTenant,
} from "../db/settings";
import {
  databaseToolError,
  enforceWriteRateLimit,
  requireLiveAdminForTool,
  toolError,
} from "./errors";

/**
 * Register the admin-only `update_company_settings` tool that writes to Neon
 * under forced RLS and clears the company's KV cache entry.
 */
export function registerUpdateCompanySettingsTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  kv: KVNamespace | undefined,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
): void {
  registerBilledTool(server, "update_company_settings", "call",
    {
      title: "Update Company Settings",
      description:
        "Update the signed-in user's active company settings (currency, fiscal year start month, and sales alert threshold) in PostgreSQL with row-level security and clear the company-scoped KV cache. Admin role required; returns a forbidden error when called by a regular member.",
      inputSchema: z.strictObject({
        currency: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter ISO code (for example USD, PKR, EUR).")
          .optional()
          .describe("Optional 3-letter ISO currency code such as USD, EUR, or PKR."),
        fiscalYearStart: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("Optional fiscal year start month (integer 1 to 12)."),
        salesThreshold: z
          .number()
          .min(0)
          .max(1_000_000_000)
          .optional()
          .describe("Optional non-negative sales threshold amount in company currency."),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        currency: z.string(),
        fiscalYearStart: z.number().int().min(1).max(12),
        salesThreshold: z.number().min(0),
        configured: z.boolean(),
        cacheCleared: z.boolean(),
        updatedBy: z.string().optional(),
        updatedAt: z.string().optional(),
      }),
      scopeChallenge: requireScopes("tools:write", "tools:admin"),
      annotations: {
        title: "Update Company Settings",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscalYearStart, salesThreshold }) => {
      const authorized = await requireLiveAdminForTool(
        db,
        tenant,
        "update_company_settings"
      );
      if (!authorized.ok) {
        return authorized.result;
      }

      const rate = await enforceWriteRateLimit(
        userStateNamespace,
        authorized.tenant
      );
      if (!rate.ok) {
        return rate.result;
      }

      if (
        currency === undefined &&
        fiscalYearStart === undefined &&
        salesThreshold === undefined
      ) {
        return toolError(
          "Provide at least one setting to update: currency, fiscalYearStart, or salesThreshold."
        );
      }

      // L1: re-resolve live admin authority immediately before the write.
      const reverified = await requireLiveAdminForTool(
        db,
        tenant,
        "update_company_settings"
      );
      if (!reverified.ok) {
        return reverified.result;
      }
      const live = reverified.tenant;
      try {
        const updated = await forRoutedTenant(bindings, live, (client, _orgId) =>
          recordMutation(client,upsertCompanySettingsForTenant(client, live, {
            currency,
            fiscalYearStart,
            salesThreshold,
          }))
        );

        const cacheCleared = await clearCachedCompanySettings(kv, live);

        const output = {
          companyId: live.orgId,
          companyName: live.companyName,
          ...updated,
          cacheCleared,
        };

        return {
          content: [
            {
              type: "text",
              text: `Updated settings for "${live.companyName}" (${live.orgId})${cacheCleared ? " and cleared KV cache" : " (KV cache not cleared)"}: currency=${output.currency}, fiscalYearStart=month ${output.fiscalYearStart}, salesThreshold=${output.salesThreshold.toFixed(2)}.`,
            },
          ],
          structuredContent: output,
        };
      } catch (error) {
        return databaseToolError(error, "updating company settings");
      }
    }
  );
}
