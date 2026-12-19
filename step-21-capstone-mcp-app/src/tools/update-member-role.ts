import { memberSnapshot } from "../auth/members";
import { type McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthInstance } from "../auth/auth";
import { updateCompanyMemberRoleViaAdapter } from "../auth/members";
import { canManageMemberRole } from "../auth/permissions";
import {
  AUTH_ROLES,
  BUSINESS_ROLES,
  INVITABLE_BUSINESS_ROLES,
  type TenantContext,
} from "../auth/tenant";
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
 * Register the `update_member_role` tool enforcing strict privilege-escalation,
 * self-promotion, and ownership boundaries.
 */
export function registerUpdateMemberRoleTool(
  server: McpServer,
  db: D1Database,
  getAuth: () => AuthInstance,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext,
  confirmationGate: ConfirmationGate
): void {
  server.registerTool(
    "update_member_role",
    {
      title: "Update Member Business Role",
      description:
        "Change an existing company member's business role and immediately revoke their active OAuth tokens so the new permissions take effect on reconnect. Only the owner may grant or modify privileged roles; self-modification and owner changes are forbidden.",
      scopeChallenge: requireScopes("tools:write", "tools:admin"),
      inputSchema: z.strictObject({
        idempotencyKey: z.string().trim().min(1).max(128).describe("Keep the same reference through confirmation and retry. Use a new reference for a new operation."),
        email: z
          .string()
          .trim()
          .email("Expected a valid email address.")
          .max(254)
          .describe("Email address of the member whose business role will be updated."),
        businessRole: z
          .enum(INVITABLE_BUSINESS_ROLES)
          .describe("New business role to assign to the member."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      outputSchema: z.object({
        companyId: z.string().optional(),
        companyName: z.string().optional(),
        userId: z.string().optional(),
        email: z.string().optional(),
        name: z.string().optional(),
        previousBusinessRole: z.enum(BUSINESS_ROLES).optional(),
        businessRole: z.enum(INVITABLE_BUSINESS_ROLES).optional(),
        authRole: z.enum(AUTH_ROLES).optional(),
        tokensRevoked: z.boolean().optional(),
        confirmationRequired: z.boolean().optional(),
        confirmationToken: z.string().max(8192).optional(),
        summary: z.string().optional(),
      }),
      annotations: {
        title: "Update Member Business Role",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ idempotencyKey, email, businessRole, confirmationToken, confirmText }, ctx) => {
      const authorized = await requireLiveCapabilityForTool(
        db,
        tenant,
        "members:manage_staff",
        "update_member_role"
      );
      if (!authorized.ok) {
        return authorized.result;
      }
      const liveActor = authorized.tenant;

      const precheck = canManageMemberRole({
        actorBusinessRole: liveActor.businessRole,
        targetNewRole: businessRole,
        isSelf: false,
      });
      if (!precheck.allowed) {
        return toolError(precheck.reason, "forbidden");
      }

      const snapshot = await memberSnapshot(db,liveActor.orgId,email);
      const gate = await evaluateConfirmation({
        ctx,
        gate: confirmationGate,
        tool: "update_member_role",
        semantic: { snapshot, idempotencyKey, email, businessRole },
        argsHash: await canonicalArgsHash({ snapshot, idempotencyKey, email, businessRole }),
        expectedText: email,
        message: `Update ${email} in "${liveActor.companyName}" to business role "${businessRole}"? Their active company tokens will be revoked so the new role applies on reconnect.`,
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
        "update_member_role"
      );
      if (!reverified.ok) {
        return reverified.result;
      }
      const live = reverified.tenant;

      try {
        const result = await updateCompanyMemberRoleViaAdapter(
          getAuth(),
          db,
          live,
          { snapshot, idempotencyKey, email, businessRole }
        );
        if (!result.ok) {
          return toolError(result.message);
        }

        const output = {
          companyId: result.companyId,
          companyName: result.companyName,
          userId: result.userId,
          email: result.email,
          name: result.name,
          previousBusinessRole: result.previousBusinessRole,
          businessRole: result.businessRole,
          authRole: result.authRole,
          tokensRevoked: true,
        };

        return {
          content: [
            {
              type: "text",
              text: `Updated ${output.name} <${output.email}> in "${output.companyName}" from "${output.previousBusinessRole}" to "${output.businessRole}" (auth role: "${output.authRole}") and revoked their active tokens.`,
            },
          ],
          structuredContent: output,
        };
      } catch (error) {
        logTenantError("Failed to update member business role:", live, error);
        return toolError(
          "Temporary database error while updating member role. Please retry in a moment."
        );
      }
    }
  );
}
