import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { DASHBOARD_RESOURCE_URI } from "../widgets/resources";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { EmbedEnvLike } from "../ai/embed";
import type { TenantContext } from "../auth/tenant";
import {
  POLICY_SIMILARITY_THRESHOLD,
  type PolicySearchResult,
  policyPassageMatchSchema,
  searchSalesPolicyForTenant,
} from "../db/retrieval";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";
import type { UserState } from "../do/user-state";
import {
  databaseToolError,
  embedTextsForTool,
  enforceAiReadRateLimit,
  resolveLiveTenantForTool,
  toolError,
  withUntrustedDataNote,
} from "./errors";

export function formatSearchSalesPolicyText(result: PolicySearchResult): string {
  if (result.abstained || result.passages.length === 0) {
    return `${result.message} (abstained: true, threshold: ${result.threshold})`;
  }

  const lines = result.passages.map(
    (p) =>
      `- [${p.documentId}:${p.line}] (similarity ${p.similarity.toFixed(3)}) ${p.content}`
  );
  return `${result.message}\n${lines.join("\n")}`;
}

/**
 * Register the read-only `search_sales_policy` tool backed by pgvector cosine similarity
 * and strict per-company forced row-level security.
 */
export function registerSearchSalesPolicyTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  aiEnv: EmbedEnvLike,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
): void {
  const policyWidget = registerAppTool(server,
    "search_sales_policy",
    {
      title: "Search Sales Policy",
      description:
        "Search the signed-in company's sales policies (discounts, returns, credit terms) by meaning using pgvector. Returns up to 3 passages with documentId and line number, or abstained: true when nothing matches closely enough. Cite the documentId and line for every rule used, and state plainly when policies do not cover the question.",
      inputSchema: z.strictObject({
        question: z
          .string()
          .trim()
          .min(3, "Question must be at least 3 characters.")
          .max(500, "Question must be 500 characters or fewer.")
          .describe(
            "Natural-language sales policy question to search against the signed-in company's policy rules."
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        abstained: z.boolean(),
        threshold: z.number(),
        topSimilarity: z.number().optional(),
        passages: z.array(policyPassageMatchSchema),
        message: z.string(),
      }),
      _meta: { ui: { resourceUri: DASHBOARD_RESOURCE_URI } },
      annotations: {
        title: "Search Sales Policy",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      const authorized = await resolveLiveTenantForTool(db, tenant);
      if (!authorized.ok) {
        return authorized.result;
      }

      // Step 19: bounded expensive-read bucket (60/min, separate from writes),
      // charged before any embedding spend.
      const rate = await enforceAiReadRateLimit(
        userStateNamespace,
        authorized.tenant
      );
      if (!rate.ok) {
        return rate.result;
      }

      const embedded = await embedTextsForTool(
        [question],
        aiEnv,
        "searching sales policies"
      );
      if (!embedded.ok) {
        return embedded.result;
      }
      const [queryVector] = embedded.vectors;
      if (!queryVector) {
        return toolError(
          "Internal error: embedding service did not return a query vector."
        );
      }

      const checked = await resolveLiveTenantForTool(db, tenant);
      if (!checked.ok) return checked.result;
      const live = checked.tenant;
      try {
        const result = await forRoutedTenant(bindings, live, (client) =>
          searchSalesPolicyForTenant(client, live.orgId, queryVector, {
            threshold: POLICY_SIMILARITY_THRESHOLD,
            limit: 3,
          })
        );

        const structuredContent = {
          companyId: live.orgId,
          companyName: live.companyName,
          abstained: result.abstained,
          threshold: result.threshold,
          topSimilarity: result.topSimilarity ?? undefined,
          passages: result.passages,
          message: result.message,
        };

        return {
          content: [{ type: "text", text: withUntrustedDataNote(formatSearchSalesPolicyText(result)) }],
          structuredContent,
        };
      } catch (error) {
        return databaseToolError(error, "searching sales policies");
      }
    }
  );
  policyWidget.update({ scopeChallenge: requireScopes("tools:read") });
}
