import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantScope } from "../auth/tenant";
import { NOTE_ID_REGEX } from "../notes/schemas";
import { deleteNote } from "../notes/store";
import { noteIdInputSchema, toolError } from "./errors";

/**
 * Register the caller-scoped `delete_note` tool backed by Workers KV.
 */
export function registerDeleteNoteTool(
  server: McpServer,
  kv: KVNamespace,
  scope: TenantScope
): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete one of your Stockroom customer account notes by its note ID. Returns an error with next-step guidance if no note exists for that ID. Use list_notes to locate the note ID or get_note to review the note before deleting; does not create or list notes.",
      inputSchema: z.object({
        id: noteIdInputSchema,
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        id: z.string().regex(NOTE_ID_REGEX),
        account: z.string(),
        title: z.string(),
      }),
      annotations: {
        title: "Delete Account Note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const result = await deleteNote(kv, scope, id);
      if (!result.ok) {
        return toolError(result.message);
      }

      const output = {
        deleted: result.deleted,
        id: result.id,
        account: result.account,
        title: result.title,
      };

      // Intentionally do NOT call module-level handler.notify.resourcesChanged() (isolate-wide bus).
      return {
        content: [
          {
            type: "text",
            text: `Deleted account note ${output.id} (${output.account} — "${output.title}").`,
          },
        ],
        structuredContent: output,
      };
    }
  );
}
