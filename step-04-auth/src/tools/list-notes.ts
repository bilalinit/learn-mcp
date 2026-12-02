import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantScope } from "../auth/tenant";
import { formatNotesListText } from "../notes/format";
import { NOTE_TAGS, noteSummarySchema, noteTagSchema } from "../notes/schemas";
import { listNotes } from "../notes/store";
import { toolError } from "./errors";

/**
 * Register the caller-scoped `list_notes` tool backed by Workers KV.
 */
export function registerListNotesTool(
  server: McpServer,
  kv: KVNamespace,
  scope: TenantScope
): void {
  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List your Stockroom customer account note summaries (ID, account, title, tag, preview, timestamp), sorted newest first, with optional tag or account filters and cursor pagination. Does NOT return full note bodies—use get_note with a note ID for full text, create_note to save a new note, or delete_note to remove one.",
      inputSchema: z.object({
        tag: noteTagSchema
          .optional()
          .describe(
            `Optional category tag filter (${NOTE_TAGS.join(", ")}). Omit to list notes across all tags.`
          ),
        account: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Optional case-insensitive substring filter on the customer account name (for example, 'Karachi Foods')."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe(
            "Maximum number of notes to return per page (1 to 50). Defaults to 20."
          ),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Opaque pagination cursor returned as nextCursor by a previous list_notes call. Omit for the first page."
          ),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        returned: z.number().int().min(0),
        totalMatching: z.number().int().min(0),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
      }),
      annotations: {
        title: "List Account Notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ tag, account, limit, cursor }) => {
      const result = await listNotes(kv, scope, {
        tag,
        account,
        limit,
        cursor,
      });
      if (!result.ok) {
        return toolError(result.message);
      }

      const output = {
        notes: result.notes,
        returned: result.returned,
        totalMatching: result.totalMatching,
        hasMore: result.hasMore,
        nextCursor: result.nextCursor,
      };

      return {
        content: [{ type: "text", text: formatNotesListText(output) }],
        structuredContent: output,
      };
    }
  );
}
