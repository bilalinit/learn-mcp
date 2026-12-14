import { membershipCompleted, uncertainWrite } from "../billing/enforce";
import { afterConfirmation } from "../billing/enforce";
import { registerBilledTool } from "../billing/register";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthInstance } from "../auth/auth";
import { inviteCompanyMemberViaAdapter } from "../auth/members";
import { COMPANY_ROLES, type TenantContext } from "../auth/tenant";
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
  requireLiveAdminForTool,
  toolError,
  toolErrorDetails,
} from "./errors";

/**
 * Register the admin-only `invite_member` tool backed by Better Auth's organization DB adapter.
 */
export function registerInviteMemberTool(
  server: McpServer,
  db: D1Database,
  getAuth: () => AuthInstance,
  baseURL: string,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext,
  confirmationGate: ConfirmationGate
): void {
  registerBilledTool(server, "invite_member", "call",
    {
      title: "Invite Company Member",
      description:
        "Create a pending invitation for a teammate by email to join the caller's active company with an assigned role (admin or member). Admin role required. No outbound email is sent; returns the invitation ID and /accept-invitation URL to share with the invitee.",
      inputSchema: z.strictObject({
        email: z
          .string()
          .trim()
          .email("Expected a valid email address.")
          .max(254)
          .describe("Email address of the person to invite to your active company."),
        role: z
          .enum(COMPANY_ROLES)
          .default("member")
          .describe("Role to assign upon acceptance: admin or member. Defaults to member."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      // Success fields are optional so the two-call fallback's
      // confirmation-required result fits the same output schema.
      outputSchema: z.object({
        invitationId: z.string().optional(),
        companyId: z.string().optional(),
        companyName: z.string().optional(),
        email: z.string().optional(),
        role: z.enum(COMPANY_ROLES).optional(),
        status: z.literal("pending").optional(),
        expiresAt: z.string().optional(),
        acceptUrl: z.string().optional(),
        deliveryNote: z.string().optional(),
        confirmationRequired: z.boolean().optional(),
        confirmationToken: z.string().max(8192).optional(),
        summary: z.string().optional(),
      }),
      scopeChallenge: requireScopes("tools:write", "tools:admin"),
      annotations: {
        title: "Invite Company Member",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role, confirmationToken, confirmText }, ctx) => {
      const authorized = await requireLiveAdminForTool(
        db,
        tenant,
        "invite_member"
      );
      if (!authorized.ok) {
        return authorized.result;
      }
      const liveAdmin = authorized.tenant;

      // Step 20 (M3): inviting someone — especially as admin — is a
      // consequential membership change, so it needs the inviter's own
      // typed confirmation (the invitee email), bound to email + role.
      // Nothing is created (or rate-limited) until the sealed confirmation
      // checks out; the write quota is charged before the nonce burns (L6).
      const gate = await evaluateConfirmation({
        ctx,
        gate: confirmationGate,
        tool: "invite_member",
        semantic: { email, role },
        argsHash: await canonicalArgsHash({ email, role }),
        expectedText: email,
        message: `Invite ${email} to "${liveAdmin.companyName}" as "${role}"? They will receive a pending invitation expiring per company policy; no email is sent by this server.`,
        fallbackToken: confirmationToken,
        confirmTextArg: confirmText,
        consumeNonce: confirmationNonceConsumer(userStateNamespace, liveAdmin),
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

      // L1: re-resolve live admin authority immediately before the write.
      const reverified = await requireLiveAdminForTool(
        db,
        tenant,
        "invite_member"
      );
      if (!reverified.ok) {
        return reverified.result;
      }
      const live = reverified.tenant;
      try {
        const result = await inviteCompanyMemberViaAdapter(getAuth(), live, {
          email,
          role,
        });
        if (!result.ok) {
          return toolError(result.message);
        }

        await membershipCompleted(result.invitationId);
        const acceptUrl = `${baseURL}${result.acceptPath}`;
        const deliveryNote =
          "This server sends no outbound email. Share the acceptUrl with the invitee; they must sign in with a verified email matching the invitation email to accept.";

        const output = {
          invitationId: result.invitationId,
          companyId: result.companyId,
          companyName: result.companyName,
          email: result.email,
          role: result.role,
          status: result.status,
          expiresAt: result.expiresAt,
          acceptUrl,
          deliveryNote,
        };

        return {
          content: [
            {
              type: "text",
              text: [
                `Created pending invitation ${output.invitationId} for ${output.email} to join "${output.companyName}" as "${output.role}" (expires ${output.expiresAt}).`,
                `Acceptance link: ${output.acceptUrl}`,
                deliveryNote,
              ].join("\n"),
            },
          ],
          structuredContent: output,
        };
      } catch (error) {
        uncertainWrite();
        logTenantError("Failed to invite company member via adapter:", live, error);
        return toolError(
          "Temporary database error while creating company invitation. Please retry in a moment."
        );
      }
    }
  );
}
