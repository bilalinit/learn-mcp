import { memberSnapshot } from "../auth/members";
import { type McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthInstance } from "../auth/auth";
import { removeCompanyMemberViaAdapter } from "../auth/members";
import { BUSINESS_ROLES, type TenantContext } from "../auth/tenant";
import { logTenantError } from "../db/redact";
import type { UserState } from "../do/user-state";
import {
  type ConfirmationGate,
  canonicalArgsHash,
  confirmTextInputField,
  confirmationNonceConsumer,
  confirmationTokenInputField,
  evaluateConfirmation,
} from "../security/confirmations";
import {
  enforceWriteRateLimit,
  requireLiveCapabilityForTool,
  toolError,
  toolErrorDetails,
} from "./errors";

/**
 * Register the `remove_member` tool backed by Better Auth's organization DB adapter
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
  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member",
      description:
        "Remove a member by email from the caller's active company and immediately revoke their OAuth tokens for that company so their next request fails. Administrators may only remove warehouse_staff; only the owner may remove privileged roles. Refuses removing yourself or any owner.",
      scopeChallenge: requireScopes(
        "tools:write",
        "tools:admin",
        "tools:destructive"
      ),
      inputSchema: z.strictObject({
        idempotencyKey: z.string().trim().min(1).max(128).describe("Keep the same reference through confirmation and retry. Use a new reference for a new operation."),
        email: z
          .string()
          .trim()
          .email("Expected a valid email address.")
          .max(254)
          .describe("Email address of the company member to remove."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      outputSchema: z.object({
        companyId: z.string().optional(),
        companyName: z.string().optional(),
        removedEmail: z.string().optional(),
        removedName: z.string().optional(),
        previousBusinessRole: z.enum(BUSINESS_ROLES).optional(),
        tokensRevoked: z.boolean().optional(),
        confirmationRequired: z.boolean().optional(),
        confirmationToken: z.string().max(8192).optional(),
        summary: z.string().optional(),
      }),
      annotations: {
        title: "Remove Company Member",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ idempotencyKey, email, confirmationToken, confirmText }, ctx) => {
      const authorized = await requireLiveCapabilityForTool(
        db,
        tenant,
        "members:manage_staff",
        "remove_member"
      );
      if (!authorized.ok) {
        return authorized.result;
      }
      const liveActor = authorized.tenant;

      const snapshot = await memberSnapshot(db,liveActor.orgId,email);
      const gate = await evaluateConfirmation({
        ctx,
        gate: confirmationGate,
        tool: "remove_member",
        semantic: { snapshot, idempotencyKey, email },
        argsHash: await canonicalArgsHash({ snapshot, idempotencyKey, email }),
        expectedText: email,
        message: `Remove ${email} from "${liveActor.companyName}"? Their company access and OAuth tokens will be revoked immediately and cannot be restored by this tool.`,
        fallbackToken: confirmationToken,
        confirmTextArg: confirmText,
        consumeNonce: confirmationNonceConsumer(userStateNamespace, liveActor),
        beforeNonceConsume: async () => {
          const rate = await enforceWriteRateLimit(
            userStateNamespace,
            liveActor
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

      const reverified = await requireLiveCapabilityForTool(
        db,
        tenant,
        "members:manage_staff",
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
          { snapshot, idempotencyKey, email }
        );
        if (!result.ok) {
          return toolError(result.message);
        }

        const output = {
          companyId: result.companyId,
          companyName: result.companyName,
          removedEmail: result.removedEmail,
          removedName: result.removedName,
          previousBusinessRole: result.previousBusinessRole,
          tokensRevoked: true,
        };

        return {
          content: [
            {
              type: "text",
              text: `Removed ${output.removedName} <${output.removedEmail}> (former role: ${output.previousBusinessRole}) from "${output.companyName}" and revoked their active company tokens.`,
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
