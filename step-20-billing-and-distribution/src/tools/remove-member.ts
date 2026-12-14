import { membershipCompleted, uncertainWrite } from "../billing/enforce";
import { afterConfirmation } from "../billing/enforce";
import { registerBilledTool } from "../billing/register";
import { type McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthInstance } from "../auth/auth";
import { removeCompanyMemberViaAdapter } from "../auth/members";
import { COMPANY_ROLES, type TenantContext } from "../auth/tenant";
import { logTenantError } from "../db/redact";
import {
  type ConfirmationGate,
  canonicalArgsHash,
  confirmTextInputField,
  confirmationNonceConsumer,
  confirmationTokenInputField,
  evaluateConfirmation,
} from "../security/confirmations";
import type { UserState } from "../do/user-state";
import {
  enforceWriteRateLimit,
  requireLiveAdminForTool,
  toolError,
  toolErrorDetails,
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
  tenant: TenantContext,
  confirmationGate: ConfirmationGate
): void {
  registerBilledTool(server, "remove_member", "call",
    {
      title: "Remove Company Member",
      description:
        "Remove a member by email from the caller's active company and immediately revoke their OAuth tokens for that company so their next request fails. Admin role required; refuses removing yourself or the last remaining admin.",
      scopeChallenge: requireScopes(
        "tools:write",
        "tools:admin",
        "tools:destructive"
      ),
      inputSchema: z.strictObject({
        email: z
          .string()
          .trim()
          .email("Expected a valid email address.")
          .max(254)
          .describe("Email address of the company member to remove."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      // Success fields are optional so the two-call fallback's
      // confirmation-required result fits the same output schema.
      outputSchema: z.object({
        companyId: z.string().optional(),
        companyName: z.string().optional(),
        removedEmail: z.string().optional(),
        removedName: z.string().optional(),
        previousRole: z.enum(COMPANY_ROLES).optional(),
        tokensRevoked: z.boolean().optional(),
        confirmationRequired: z.boolean().optional(),
        confirmationToken: z.string().max(8192).optional(),
        summary: z.string().optional(),
      }),
      annotations: {
        title: "Remove Company Member",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, confirmationToken, confirmText }, ctx) => {
      const authorized = await requireLiveAdminForTool(
        db,
        tenant,
        "remove_member"
      );
      if (!authorized.ok) {
        return authorized.result;
      }
      const liveAdmin = authorized.tenant;

      // Step 20: removal needs the admin's own typed confirmation; nothing
      // is removed (or rate-limited) until the sealed confirmation checks out.
      const gate = await evaluateConfirmation({
        ctx,
        gate: confirmationGate,
        tool: "remove_member",
        semantic: { email },
        argsHash: await canonicalArgsHash({ email }),
        expectedText: email,
        message: `Remove ${email} from "${liveAdmin.companyName}"? Their company access and OAuth tokens will be revoked immediately and cannot be restored by this tool.`,
        fallbackToken: confirmationToken,
        confirmTextArg: confirmText,
        consumeNonce: confirmationNonceConsumer(
          userStateNamespace,
          liveAdmin
        ),
        // L6: charge the write quota before burning the nonce.
        beforeNonceConsume: async () => {
          const rate = await enforceWriteRateLimit(
            userStateNamespace,
            liveAdmin
          );
          return rate.ok ? undefined : toolErrorDetails(rate.result);
        },
      });
      if (gate.status === "required") {
        return gate.result;
      }
      if (gate.status === "refused") {
        return toolError(gate.message, gate.errorType ?? "invalid_request");
      }
      await afterConfirmation();

      // L1: re-resolve live admin authority immediately before the write, in
      // case the caller was demoted/removed while confirming.
      const reverified = await requireLiveAdminForTool(
        db,
        tenant,
        "remove_member"
      );
      if (!reverified.ok) {
        return reverified.result;
      }
      const live = reverified.tenant;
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

        await membershipCompleted(result.removedUserId);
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
        uncertainWrite();
        logTenantError("Failed to remove company member via adapter:", live, error);
        return toolError(
          "Temporary database error while removing company member. Please retry in a moment."
        );
      }
    }
  );
}
