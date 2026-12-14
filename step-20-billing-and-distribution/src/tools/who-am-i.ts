import { registerBilledTool } from "../billing/register";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  COMPANY_ROLES,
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
  registerBilledTool(server, "who_am_i", "call",
    {
      title: "Who Am I",
      description:
        "Return the signed-in user's ID, display name, active company ID, company name, current company role (admin or member), and isolation tier (shared or enterprise). Takes no parameters and omits email addresses.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        userId: z.string(),
        name: z.string(),
        orgId: z.string(),
        companyName: z.string(),
        role: z.enum(COMPANY_ROLES),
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
      // L1: re-resolve live membership like every other tool, so a removal
      // since the guard ran is reflected (and refused) here too.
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
        role: live.role,
        tier: live.tier,
      };

      return {
        content: [
          {
            type: "text",
            // M4: display/company names are stored text — mark as data.
            text: withUntrustedDataNote(
              `Signed in as ${output.name} (${output.userId}) in company "${output.companyName}" (${output.orgId}) with role "${output.role}" and tier "${output.tier}".`
            ),
          },
        ],
        structuredContent: output,
      };
    }
  );
}
