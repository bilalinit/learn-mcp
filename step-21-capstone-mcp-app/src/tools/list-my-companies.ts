import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listUserOrganizationsFromDb } from "../auth/auth";
import {
  AUTH_ROLES,
  BUSINESS_ROLES,
  TENANT_TIERS,
  type TenantContext,
} from "../auth/tenant";
import { logTenantError } from "../db/redact";
import {
  resolveLiveTenantForTool,
  toolError,
  withUntrustedDataNote,
} from "./errors";

const companySummarySchema = z.object({
  companyId: z.string(),
  companyName: z.string(),
  slug: z.string(),
  businessRole: z.enum(BUSINESS_ROLES),
  authRole: z.enum(AUTH_ROLES),
  tier: z.enum(TENANT_TIERS),
  isActive: z.boolean(),
});

/**
 * Register the read-only `list_my_companies` tool showing all companies the caller
 * belongs to and explaining how to switch companies by reconnecting OAuth.
 */
export function registerListMyCompaniesTool(
  server: McpServer,
  db: D1Database,
  tenant: TenantContext
): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List all Stockroom Inventory companies the signed-in user belongs to, along with their business role, auth role, isolation tier, and which company is bound to the current OAuth token. Each token speaks for one company for its entire lifetime, so to work in another company, disconnect and reconnect your MCP client.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        activeCompanyId: z.string(),
        activeCompanyName: z.string(),
        totalCompanies: z.number().int().min(0),
        companies: z.array(companySummarySchema),
        switchingGuidance: z.string(),
      }),
      scopeChallenge: requireScopes("tools:read"),
      annotations: {
        title: "List My Companies",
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

      try {
        const orgs = await listUserOrganizationsFromDb(db, live.userId);
        const companies = orgs.map((org) => ({
          companyId: org.id,
          companyName: org.name,
          slug: org.slug,
          businessRole: org.businessRole,
          authRole: org.authRole,
          tier: org.tier,
          isActive: org.id === live.orgId,
        }));

        const switchingGuidance =
          "Each OAuth access token is bound to one company for its whole lifetime; no tool switches companies mid-session. To switch companies, disconnect and reconnect your MCP client and select the desired company during sign-in/authorization.";

        const lines = companies.map(
          (c) =>
            `- ${c.companyName} (${c.companyId}) — business role: ${c.businessRole}, auth role: ${c.authRole}, tier: ${c.tier}${c.isActive ? " [active]" : ""}`
        );

        return {
          content: [
            {
              type: "text",
              text: withUntrustedDataNote(
                [
                  `You belong to ${companies.length} company workspace(s) (active: "${live.companyName}"):`,
                  ...lines,
                  "",
                  switchingGuidance,
                ].join("\n")
              ),
            },
          ],
          structuredContent: {
            activeCompanyId: live.orgId,
            activeCompanyName: live.companyName,
            totalCompanies: companies.length,
            companies,
            switchingGuidance,
          },
        };
      } catch (error) {
        logTenantError("Failed to list user organizations in D1:", live, error);
        return toolError(
          "Temporary database error while listing your company memberships. Please retry in a moment."
        );
      }
    }
  );
}
