import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  AUTH_ROLES,
  BUSINESS_ROLES,
  TENANT_TIERS,
  type TenantContext,
} from "../auth/tenant";
import { resolveLiveTenantForTool, withUntrustedDataNote } from "./errors";

/**
 * Register the `who_am_i` read-only identity tool bound to the verified request tenant.
 */
export function registerWhoAmITool(
  server: McpServer,
  db: D1Database,
  tenant: TenantContext
): void {
  server.registerTool(
    "who_am_i",
    {
      title: "Who Am I",
      description:
        "Return the signed-in user's ID, display name, active company ID, company name, business role, authentication role, and isolation tier. Takes no parameters and omits email addresses.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        userId: z.string(),
        name: z.string(),
        orgId: z.string(),
        companyName: z.string(),
        businessRole: z.enum(BUSINESS_ROLES),
        authRole: z.enum(AUTH_ROLES),
        tier: z.enum(TENANT_TIERS),
      }),
      scopeChallenge: requireScopes("tools:read"),
      annotations: {
        title: "Who Am I",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const authorized = await resolveLiveTenantForTool(db, tenant);
      if (!authorized.ok) {
        return authorized.result;
      }
      const live = authorized.tenant;
      const output = {
        userId: live.userId,
        name: live.userName,
        orgId: live.orgId,
        companyName: live.companyName,
        businessRole: live.businessRole,
        authRole: live.authRole,
        tier: live.tier,
      };

      return {
        content: [
          {
            type: "text",
            text: withUntrustedDataNote(
              `Signed in as ${output.name} (${output.userId}) in company "${output.companyName}" (${output.orgId}) with business role "${output.businessRole}" (auth role "${output.authRole}", tier "${output.tier}").`
            ),
          },
        ],
        structuredContent: output,
      };
    }
  );
}
