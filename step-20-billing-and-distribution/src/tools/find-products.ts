import { registerBilledTool } from "../billing/register";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { EmbedEnvLike } from "../ai/embed";
import type { TenantContext } from "../auth/tenant";
import {
  findProductsForTenant,
  PRODUCT_SIMILARITY_THRESHOLD,
  type ProductSearchResult,
  productSemanticMatchSchema,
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

export function formatFindProductsText(result: ProductSearchResult): string {
  if (result.abstained || result.products.length === 0) {
    return `${result.message} (abstained: true, threshold: ${result.threshold})`;
  }

  const lines = result.products.map(
    (p) =>
      `- ${p.sku} (${p.name}, $${p.catalogPrice.toFixed(2)}, score ${p.score.toFixed(3)} [${p.matchType}]): ${p.description}`
  );
  return `${result.message}\n${lines.join("\n")}`;
}

/**
 * Register the read-only `find_products` tool that searches active catalog products
 * for the signed-in company by meaning (plus exact SKU/lexical support).
 */
export function registerFindProductsTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  aiEnv: EmbedEnvLike,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
): void {
  registerBilledTool(server, "find_products", "call",
    {
      title: "Find Products",
      description:
        "Find active catalog products for the signed-in company by meaning from product descriptions (and exact product codes or SKUs). Cite the SKU and product name when answering, and state plainly when no matching product is found.",
      inputSchema: z.strictObject({
        query: z
          .string()
          .trim()
          .min(2, "Query must be at least 2 characters.")
          .max(300, "Query must be 300 characters or fewer.")
          .describe(
            "Product need, use case, description, or SKU code to search in the signed-in company's catalog."
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        abstained: z.boolean(),
        mode: z.enum(["semantic", "hybrid"]),
        threshold: z.number(),
        topScore: z.number().optional(),
        products: z.array(productSemanticMatchSchema),
        message: z.string(),
      }),
      scopeChallenge: requireScopes("tools:read"),
      annotations: {
        title: "Find Products",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query }) => {
      const authorized = await resolveLiveTenantForTool(db, tenant);
      if (!authorized.ok) {
        return authorized.result;
      }

      // Step 20: bounded expensive-read bucket (60/min, separate from writes),
      // charged before any embedding spend.
      const rate = await enforceAiReadRateLimit(
        userStateNamespace,
        authorized.tenant
      );
      if (!rate.ok) {
        return rate.result;
      }

      const embedded = await embedTextsForTool(
        [query],
        aiEnv,
        "finding products"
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

      const live = authorized.tenant;
      try {
        const result = await forRoutedTenant(bindings, live, (client) =>
          findProductsForTenant(client, live.orgId, query, queryVector, {
            mode: "hybrid",
            threshold: PRODUCT_SIMILARITY_THRESHOLD,
            limit: 5,
          })
        );

        const structuredContent = {
          companyId: live.orgId,
          companyName: live.companyName,
          abstained: result.abstained,
          mode: result.mode,
          threshold: result.threshold,
          topScore: result.topScore ?? undefined,
          products: result.products,
          message: result.message,
        };

        return {
          content: [{ type: "text", text: withUntrustedDataNote(formatFindProductsText(result)) }],
          structuredContent,
        };
      } catch (error) {
        return databaseToolError(error, "finding products");
      }
    }
  );
}
