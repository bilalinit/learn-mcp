import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  COMPANY_ROLES,
  TENANT_TIERS,
  type TenantContext,
} from "../auth/tenant";

/**
 * Register the `who_am_i` read-only identity tool bound to the verified request tenant.
 */
export function registerWhoAmITool(
  server: McpServer,
  tenant: TenantContext
): void {
  server.registerTool(
    "who_am_i",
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
      annotations: {
        title: "Who Am I",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      // Reuse the per-request TenantContext that guard already loaded live from D1.
      const output = {
        userId: tenant.userId,
        name: tenant.userName,
        orgId: tenant.orgId,
        companyName: tenant.companyName,
        role: tenant.role,
        tier: tenant.tier,
      };

      return {
        content: [
          {
            type: "text",
            text: `Signed in as ${output.name} (${output.userId}) in company "${output.companyName}" (${output.orgId}) with role "${output.role}" and tier "${output.tier}".`,
          },
        ],
        structuredContent: output,
      };
    }
  );
}
