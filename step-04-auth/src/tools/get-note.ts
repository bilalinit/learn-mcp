import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantScope } from "../auth/tenant";
import { formatNoteText } from "../notes/format";
import { noteRecordSchema } from "../notes/schemas";
import { getNote } from "../notes/store";
import { noteIdInputSchema, toolError } from "./errors";

/**
 * Register the caller-scoped `get_note` tool backed by Workers KV.
 */
export function registerGetNoteTool(
  server: McpServer,
  kv: KVNamespace,
  scope: TenantScope
): void {
  server.registerTool(
    "get_note",
    {
      title: "Get Account Note",
      description:
        "Retrieve one of your complete Stockroom customer account notes by its note ID, including full body text, account name, tag, and created timestamp. If you only have an account name or tag, use list_notes to find the note ID first. Does not list multiple notes or modify stored data.",
      inputSchema: z.object({
        id: noteIdInputSchema,
      }),
      outputSchema: noteRecordSchema,
      annotations: {
        title: "Get Account Note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const result = await getNote(kv, scope, id);
      if (!result.ok) {
        return toolError(result.message);
      }

      const { note } = result;
      // Intentionally do NOT call module-level handler.notify.resourcesChanged():
      // its InMemoryServerEventBus fans out across all tenants on the isolate.
      return {
        content: [
          {
            type: "text",
            text: formatNoteText(note),
          },
        ],
        structuredContent: note,
      };
    }
  );
}
