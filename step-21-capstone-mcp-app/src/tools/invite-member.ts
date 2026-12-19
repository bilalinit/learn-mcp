import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthInstance } from "../auth/auth";
import { inviteCompanyMemberViaAdapter } from "../auth/members";
import { canManageMemberRole } from "../auth/permissions";
import {
  AUTH_ROLES,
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
 * Register the `invite_member` tool backed by Better Auth's organization DB adapter
 * and D1 `invitation_business_roles`.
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
  server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member",
      description:
        "Create a pending invitation for a teammate by email to join the caller's active company with an assigned business role. Administrators may only invite warehouse_staff; only the owner may invite privileged roles. No outbound email is sent.",
      inputSchema: z.strictObject({
        idempotencyKey: z.string().trim().min(1).max(128).describe("Keep the same reference through confirmation and retry. Use a new reference for a new operation."),
        email: z
          .string()
          .trim()
          .email("Expected a valid email address.")
          .max(254)
          .describe("Email address of the person to invite to your active company."),
        businessRole: z
          .enum(INVITABLE_BUSINESS_ROLES)
          .default("warehouse_staff")
          .describe(
            "Business role to assign upon acceptance (warehouse_staff, warehouse_supervisor, purchasing_officer, or administrator). Defaults to warehouse_staff."
          ),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      outputSchema: z.object({
        invitationId: z.string().optional(),
        companyId: z.string().optional(),
        companyName: z.string().optional(),
        email: z.string().optional(),
        businessRole: z.enum(INVITABLE_BUSINESS_ROLES).optional(),
        authRole: z.enum(AUTH_ROLES).optional(),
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
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ idempotencyKey, email, businessRole, confirmationToken, confirmText }, ctx) => {
      const authorized = await requireLiveCapabilityForTool(
        db,
        tenant,
        "members:manage_staff",
        "invite_member"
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

      const gate = await evaluateConfirmation({
        ctx,
        gate: confirmationGate,
        tool: "invite_member",
        semantic: { idempotencyKey, email, businessRole },
        argsHash: await canonicalArgsHash({ idempotencyKey, email, businessRole }),
        expectedText: email,
        message: `Invite ${email} to "${liveActor.companyName}" as "${businessRole}"? They will receive a pending invitation expiring per company policy; no email is sent by this server.`,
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
        "invite_member"
      );
      if (!reverified.ok) {
        return reverified.result;
      }
      const live = reverified.tenant;

      try {
        const result = await inviteCompanyMemberViaAdapter(getAuth(), db, live, {
          idempotencyKey,
          email,
          businessRole,
        });
        if (!result.ok) {
          return toolError(result.message);
        }

        const acceptUrl = `${baseURL}${result.acceptPath}`;
        const deliveryNote =
          "This server sends no outbound email. Share the acceptUrl with the invitee; they must sign in with a verified email matching the invitation email to accept.";

        const output = {
          invitationId: result.invitationId,
          companyId: result.companyId,
          companyName: result.companyName,
          email: result.email,
          businessRole: result.businessRole,
          authRole: result.authRole,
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
                `Created pending invitation ${output.invitationId} for ${output.email} to join "${output.companyName}" as "${output.businessRole}" (expires ${output.expiresAt}).`,
                `Acceptance link: ${output.acceptUrl}`,
                deliveryNote,
              ].join("\n"),
            },
          ],
          structuredContent: output,
        };
      } catch (error) {
        logTenantError("Failed to invite company member via adapter:", live, error);
        return toolError(
          "Temporary database error while creating company invitation. Please retry in a moment."
        );
      }
    }
  );
}
