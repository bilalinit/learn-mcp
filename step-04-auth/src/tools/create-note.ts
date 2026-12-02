import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantScope } from "../auth/tenant";
import {
  NOTE_TAGS,
  noteRecordSchema,
  noteTagSchema,
  noteUri,
} from "../notes/schemas";
import { createNote } from "../notes/store";
import { toolError } from "./errors";

/**
 * Register the caller-scoped `create_note` tool backed by Workers KV.
 */
export function registerCreateNoteTool(
  server: McpServer,
  kv: KVNamespace,
  scope: TenantScope
): void {
  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Create and save a new Stockroom customer account note in Cloudflare Workers KV scoped to your user and company. Returns the generated note ID and saved record so follow-up calls can inspect or delete it. Does not read existing notes (use list_notes or get_note) or delete notes (use delete_note).",
      inputSchema: z.object({
        account: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe(
            "Customer or distributor company name this note is about, e.g. 'Karachi Foods' (1 to 100 characters)."
          ),
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe(
            "Short summary headline for the note, e.g. 'Price list requested for Friday' (1 to 120 characters)."
          ),
        content: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe(
            "Full note details such as call summary, buyer contact, and next action (1 to 4000 characters)."
          ),
        tag: noteTagSchema
          .default("general")
          .describe(
            `Category tag for organizing notes (${NOTE_TAGS.join(", ")}). Defaults to 'general'.`
          ),
      }),
      outputSchema: noteRecordSchema,
      annotations: {
        title: "Create Account Note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ account, title, content, tag }) => {
      const result = await createNote(kv, scope, {
        account,
        title,
        content,
        tag,
      });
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
            text: `Created account note ${note.id} (${noteUri(note.id)}) for ${note.account}: "${note.title}" (tag: ${note.tag}).`,
          },
        ],
        structuredContent: note,
      };
    }
  );
}
