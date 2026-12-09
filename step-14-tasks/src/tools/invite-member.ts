import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthInstance } from "../auth/auth";
import { inviteCompanyMemberViaAdapter } from "../auth/members";
import { COMPANY_ROLES, type TenantContext } from "../auth/tenant";
import { logTenantError } from "../db/redact";
import type { UserState } from "../do/user-state";
import {
  enforceWriteRateLimit,
  requireLiveAdminForTool,
  toolError,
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
  tenant: TenantContext
): void {
  server.registerTool(
    "invite_member",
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
      }),
      outputSchema: z.object({
        invitationId: z.string(),
        companyId: z.string(),
        companyName: z.string(),
        email: z.string(),
        role: z.enum(COMPANY_ROLES),
        status: z.literal("pending"),
        expiresAt: z.string(),
        acceptUrl: z.string(),
        deliveryNote: z.string(),
      }),
      annotations: {
        title: "Invite Company Member",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      const authorized = await requireLiveAdminForTool(
        db,
        tenant,
        "invite_member"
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
        const result = await inviteCompanyMemberViaAdapter(getAuth(), live, {
          email,
          role,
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
        logTenantError("Failed to invite company member via adapter:", live, error);
        return toolError(
          "Temporary database error while creating company invitation. Please retry in a moment."
        );
      }
    }
  );
}
