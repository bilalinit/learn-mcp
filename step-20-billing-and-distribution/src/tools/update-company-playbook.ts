import {recordMutation} from "../billing/mutations";
import { registerBilledTool } from "../billing/register";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import {
  MAX_PLAYBOOK_FIELD_LENGTH,
  sanitizePlaybookPlainText,
  upsertCompanyPlaybookForTenant,
} from "../db/playbooks";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";
import type { UserState } from "../do/user-state";
import {
  databaseToolError,
  enforceWriteRateLimit,
  requireLiveAdminForTool,
  toolError,
} from "./errors";

/**
 * Register the admin-only `update_company_playbook` tool that persists plain-data
 * company playbook fields in Neon under forced RLS so the `company-playbook`
 * skill updates its content and SHA-256 file digest for the caller's company.
 */
export function registerUpdateCompanyPlaybookTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
): void {
  registerBilledTool(server, "update_company_playbook", "call",
    {
      title: "Update Company Playbook",
      description:
        `Admin-only: update the signed-in company's playbook data (salesTargets, productTerms, and signOffSteps; each 1 to ${MAX_PLAYBOOK_FIELD_LENGTH} characters) in PostgreSQL with row-level security. Stores fields strictly as quoted plain data inside the company-playbook skill rather than as model instructions; returns a forbidden error when called by a non-admin member.`,
      inputSchema: z.strictObject({
        salesTargets: z
          .string()
          .trim()
          .min(1, "salesTargets must not be empty when provided.")
          .max(
            MAX_PLAYBOOK_FIELD_LENGTH,
            `salesTargets must be ${MAX_PLAYBOOK_FIELD_LENGTH} characters or fewer.`
          )
          .refine(
            (value) => sanitizePlaybookPlainText(value).length >= 1,
            "salesTargets must contain printable characters."
          )
          .optional()
          .describe(
            `Optional company sales targets summary (1 to ${MAX_PLAYBOOK_FIELD_LENGTH} characters).`
          ),
        productTerms: z
          .string()
          .trim()
          .min(1, "productTerms must not be empty when provided.")
          .max(
            MAX_PLAYBOOK_FIELD_LENGTH,
            `productTerms must be ${MAX_PLAYBOOK_FIELD_LENGTH} characters or fewer.`
          )
          .refine(
            (value) => sanitizePlaybookPlainText(value).length >= 1,
            "productTerms must contain printable characters."
          )
          .optional()
          .describe(
            `Optional company product terms or pricing guidance (1 to ${MAX_PLAYBOOK_FIELD_LENGTH} characters).`
          ),
        signOffSteps: z
          .string()
          .trim()
          .min(1, "signOffSteps must not be empty when provided.")
          .max(
            MAX_PLAYBOOK_FIELD_LENGTH,
            `signOffSteps must be ${MAX_PLAYBOOK_FIELD_LENGTH} characters or fewer.`
          )
          .refine(
            (value) => sanitizePlaybookPlainText(value).length >= 1,
            "signOffSteps must contain printable characters."
          )
          .optional()
          .describe(
            `Optional review sign-off checklist steps (1 to ${MAX_PLAYBOOK_FIELD_LENGTH} characters).`
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        salesTargets: z.string(),
        productTerms: z.string(),
        signOffSteps: z.string(),
        configured: z.boolean(),
        updatedBy: z.string().optional(),
        updatedAt: z.string().optional(),
      }),
      scopeChallenge: requireScopes("tools:write", "tools:admin"),
      annotations: {
        title: "Update Company Playbook",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ salesTargets, productTerms, signOffSteps }) => {
      const authorized = await requireLiveAdminForTool(
        db,
        tenant,
        "update_company_playbook"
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
        salesTargets === undefined &&
        productTerms === undefined &&
        signOffSteps === undefined
      ) {
        return toolError(
          "Provide at least one playbook field to update: salesTargets, productTerms, or signOffSteps."
        );
      }

      // L1: re-resolve live admin authority immediately before the write.
      const reverified = await requireLiveAdminForTool(
        db,
        tenant,
        "update_company_playbook"
      );
      if (!reverified.ok) {
        return reverified.result;
      }
      const live = reverified.tenant;
      try {
        const updated = await forRoutedTenant(bindings, live, (client) =>
          recordMutation(client,upsertCompanyPlaybookForTenant(client, live, {
            salesTargets,
            productTerms,
            signOffSteps,
          }))
        );

        const output = {
          companyId: live.orgId,
          companyName: live.companyName,
          ...updated,
        };

        return {
          content: [
            {
              type: "text",
              text: `Updated company playbook data for "${live.companyName}" (${live.orgId}). The company-playbook skill now reflects these values with a new digest.`,
            },
          ],
          structuredContent: output,
        };
      } catch (error) {
        return databaseToolError(error, "updating company playbook");
      }
    }
  );
}
