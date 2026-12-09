import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { EmbedEnvLike } from "../ai/embed";
import type { TenantContext } from "../auth/tenant";
import { ClientSafeDatabaseError } from "../db/client";
import {
  DOCUMENT_ID_REGEX,
  MAX_POLICY_DOCUMENT_BYTES,
  replacePolicyDocumentInTransaction,
  splitPolicyDocumentIntoPassages,
  validateDocumentId,
} from "../db/retrieval";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";
import type { UserState } from "../do/user-state";
import {
  databaseToolError,
  embedTextsForTool,
  enforceWriteRateLimit,
  requireLiveAdminForTool,
  toolError,
} from "./errors";

/**
 * Register the admin-only `add_policy_document` tool that splits a policy document
 * into one passage per rule line, embeds it via Workers AI, and replaces the previous
 * version of that document in one tenant-scoped transaction.
 */
export function registerAddPolicyDocumentTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  aiEnv: EmbedEnvLike,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add Policy Document",
      description:
        "Admin-only: split a company sales policy document into one passage per rule line, embed each rule with Workers AI, and replace the previous version of that document in one tenant-scoped transaction. Returns a forbidden error for non-admin members and a clear validation error for oversized documents.",
      inputSchema: z.strictObject({
        documentId: z
          .string()
          .trim()
          .min(1, "documentId is required.")
          .max(64, "documentId must be 64 characters or fewer.")
          .describe(
            'Stable document filename or slug (lowercase letters, digits, ".", "_", "-"; for example "discounts.md").'
          ),
        title: z
          .string()
          .trim()
          .min(1, "title is required.")
          .max(160, "title must be 160 characters or fewer.")
          .describe("Human-readable title for this sales policy document."),
        content: z
          .string()
          .trim()
          .min(1, "content is required.")
          .max(
            MAX_POLICY_DOCUMENT_BYTES,
            `Policy document content is too large (maximum ${MAX_POLICY_DOCUMENT_BYTES} characters).`
          )
          .describe(
            "Policy document text formatted with one rule per line (max 16,384 bytes and 64 rules)."
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        documentId: z.string(),
        title: z.string(),
        passageCount: z.number().int().min(1),
        updatedBy: z.string(),
        updatedAt: z.string(),
      }),
      annotations: {
        title: "Add Policy Document",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ documentId, title, content }) => {
      const authorized = await requireLiveAdminForTool(
        db,
        tenant,
        "add_policy_document"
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

      let safeDocId: string;
      let passages: ReturnType<typeof splitPolicyDocumentIntoPassages>;
      try {
        safeDocId = validateDocumentId(documentId);
        if (!DOCUMENT_ID_REGEX.test(safeDocId)) {
          return toolError("Invalid documentId format.");
        }
        passages = splitPolicyDocumentIntoPassages(content);
      } catch (error) {
        if (error instanceof ClientSafeDatabaseError) {
          return toolError(error.message);
        }
        return toolError("Invalid policy document input.");
      }

      const embedded = await embedTextsForTool(
        passages.map((p) => p.content),
        aiEnv,
        "indexing policy document"
      );
      if (!embedded.ok) {
        return embedded.result;
      }
      const vectors = embedded.vectors;

      // Re-verify live admin membership/role right before committing to Postgres so a
      // demotion or removal while Workers AI was running cannot write stale changes.
      const reverified = await requireLiveAdminForTool(
        db,
        tenant,
        "add_policy_document"
      );
      if (!reverified.ok) {
        return reverified.result;
      }

      const live = reverified.tenant;
      try {
        const saved = await forRoutedTenant(bindings, live, (client) =>
          replacePolicyDocumentInTransaction(client, {
            orgId: live.orgId,
            documentId: safeDocId,
            title,
            passages,
            vectors,
            updatedBy: live.userId,
          })
        );

        const structuredContent = {
          companyId: live.orgId,
          companyName: live.companyName,
          documentId: saved.documentId,
          title: saved.title,
          passageCount: saved.passageCount,
          updatedBy: saved.updatedBy,
          updatedAt: saved.updatedAt,
        };

        return {
          content: [
            {
              type: "text",
              text: `Indexed policy document "${saved.documentId}" (${saved.passageCount} rule passage(s)) for "${live.companyName}".`,
            },
          ],
          structuredContent,
        };
      } catch (error) {
        return databaseToolError(error, "saving policy document");
      }
    }
  );
}
