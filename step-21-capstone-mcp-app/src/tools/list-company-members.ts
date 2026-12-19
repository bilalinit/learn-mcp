import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCompanyMembersFromDb } from "../auth/auth";
import {
  AUTH_ROLES,
  BUSINESS_ROLES,
  type TenantContext,
} from "../auth/tenant";
import {
  requireLiveCapabilityForTool,
  toolError,
  withUntrustedDataNote,
} from "./errors";

const companyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  businessRole: z.enum(BUSINESS_ROLES),
  authRole: z.enum(AUTH_ROLES),
  joinedAt: z.string(),
});

/**
 * Format list_company_members results as concise, scannable plain text for
 * clients that read content[].text instead of structuredContent.
 */
export function formatCompanyMembersText(result: {
  companyName: string;
  members: Array<{
    userId: string;
    name: string;
    email: string;
    businessRole: string;
    authRole: string;
    joinedAt: string;
  }>;
  returned: number;
  totalMembers: number;
  hasMore: boolean;
  nextCursor?: string;
}): string {
  if (result.totalMembers === 0) {
    return `No members found for ${result.companyName}.`;
  }

  const lines = result.members.map(
    (member) =>
      `- [${member.userId}] ${member.name} <${member.email}> — business role: ${member.businessRole} (auth: ${member.authRole}, joined ${member.joinedAt})`
  );
  const header = `Showing ${result.returned} of ${result.totalMembers} member(s) in ${result.companyName}:`;
  const footer =
    result.hasMore && result.nextCursor !== undefined
      ? `\nMore members available. Pass cursor "${result.nextCursor}" to list_company_members for the next page.`
      : "";

  return `${header}\n${lines.join("\n")}${footer}`;
}

/**
 * Register the member-management `list_company_members` tool backed by live D1 checks.
 */
export function registerListCompanyMembersTool(
  server: McpServer,
  db: D1Database,
  tenant: TenantContext
): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "List members in the signed-in user's active company (owner or administrator role required), returning each member's user ID, name, email, business role, auth role, and join timestamp with optional cursor pagination.",
      inputSchema: z.strictObject({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe(
            "Maximum number of company members to return per page (1 to 50). Defaults to 20."
          ),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Opaque pagination cursor returned as nextCursor by a previous list_company_members call. Omit for the first page."
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        members: z.array(companyMemberSchema),
        returned: z.number().int().min(0),
        totalMembers: z.number().int().min(0),
        hasMore: z.boolean(),
        nextCursor: z.string().optional(),
      }),
      scopeChallenge: requireScopes("tools:read", "tools:admin"),
      annotations: {
        title: "List Company Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) => {
      const authorized = await requireLiveCapabilityForTool(
        db,
        tenant,
        "members:read",
        "list_company_members"
      );
      if (!authorized.ok) {
        return authorized.result;
      }

      const live = authorized.tenant;
      const result = await listCompanyMembersFromDb(db, live.orgId, {
        limit,
        cursor,
      });
      if (!result.ok) {
        return toolError(result.message);
      }

      const output = {
        companyId: live.orgId,
        companyName: live.companyName,
        members: result.members,
        returned: result.returned,
        totalMembers: result.totalMembers,
        hasMore: result.hasMore,
        ...(result.nextCursor !== null ? { nextCursor: result.nextCursor } : {}),
      };

      return {
        content: [
          {
            type: "text",
            text: withUntrustedDataNote(formatCompanyMembersText(output)),
          },
        ],
        structuredContent: output,
      };
    }
  );
}
