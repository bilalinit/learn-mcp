import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthInstance } from "../auth/auth";
import { removeCompanyMemberViaAdapter } from "../auth/members";
import { COMPANY_ROLES, type TenantContext } from "../auth/tenant";
import { logTenantError } from "../db/redact";
import type { UserState } from "../do/user-state";
import {
  enforceWriteRateLimit,
  requireLiveAdminForTool,
  toolError,
} from "./errors";

/**
 * Register the admin-only `remove_member` tool backed by Better Auth's organization DB adapter
 * and immediate OAuth token revocation for the active company.
 */
export function registerRemoveMemberTool(
  server: McpServer,
  db: D1Database,
  getAuth: () => AuthInstance,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member",
      description:
        "Remove a member by email from the caller's active company and immediately revoke their OAuth tokens for that company so their next request fails. Admin role required; refuses removing yourself or the last remaining admin.",
      inputSchema: z.strictObject({
        email: z
          .string()
          .trim()
          .email("Expected a valid email address.")
          .max(254)
          .describe("Email address of the company member to remove."),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        removedEmail: z.string(),
        removedName: z.string(),
        previousRole: z.enum(COMPANY_ROLES),
        tokensRevoked: z.boolean(),
      }),
      annotations: {
        title: "Remove Company Member",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      const authorized = await requireLiveAdminForTool(
        db,
        tenant,
        "remove_member"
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

      const live = authorized.tenant;
      try {
        const result = await removeCompanyMemberViaAdapter(
          getAuth(),
          db,
          live,
          { email }
        );
        if (!result.ok) {
          return toolError(result.message);
        }

        const output = {
          companyId: result.companyId,
          companyName: result.companyName,
          removedEmail: result.removedEmail,
          removedName: result.removedName,
          previousRole: result.previousRole,
          tokensRevoked: true,
        };

        return {
          content: [
            {
              type: "text",
              text: `Removed ${output.removedName} <${output.removedEmail}> (former role: ${output.previousRole}) from "${output.companyName}" and revoked their active company tokens.`,
            },
          ],
          structuredContent: output,
        };
      } catch (error) {
        logTenantError("Failed to remove company member via adapter:", live, error);
        return toolError(
          "Temporary database error while removing company member. Please retry in a moment."
        );
      }
    }
  );
}
