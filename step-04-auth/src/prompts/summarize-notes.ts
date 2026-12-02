import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { NOTE_TAGS, type NoteTag, noteTagSchema } from "../notes/schemas";

/**
 * Parse an optional prompt tag string: blank values count as omitted, while
 * non-empty unknown tags raise a clear InvalidParams protocol error.
 */
export function parseOptionalNoteTag(tag?: string): NoteTag | undefined {
  const trimmed = tag?.trim() ?? "";
  if (trimmed.length === 0) {
    return undefined;
  }

  const parsed = noteTagSchema.safeParse(trimmed.toLowerCase());
  if (!parsed.success) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Unknown tag "${trimmed}". Allowed tags: ${NOTE_TAGS.join(", ")}. Leave tag blank to summarize all notes.`
    );
  }
  return parsed.data;
}

/**
 * Build the prompt text instructing the model to inspect attached note resources
 * and call the notes tools to produce a manager-ready summary.
 */
export function buildSummarizeNotesMessage(tag?: NoteTag): string {
  const scopeLine =
    tag !== undefined
      ? `Summarize the Stockroom customer account notes tagged "${tag}".`
      : "Summarize all saved Stockroom customer account notes.";

  const listInstruction =
    tag !== undefined
      ? `call \`list_notes\` with \`tag: "${tag}"\` (following \`nextCursor\` if \`hasMore\` is true)`
      : "call `list_notes` (following `nextCursor` if `hasMore` is true)";

  return [
    scopeLine,
    `Start by checking any attached \`note://{id}\` resources in this conversation, and ${listInstruction} so no saved notes are missed. For any note whose preview is cut short or needs full context, read it with \`get_note\` or its \`note://{id}\` resource.`,
    "Group the summary by customer account (newest updates first), highlight key dates, open follow-ups, pricing/order/issue details, and next actions, and cite each note by ID (`note_...`) or `note://{id}` URI. If no matching notes exist, say so clearly and offer to create one with `create_note`.",
  ].join("\n\n");
}

/**
 * Register the `summarize_notes` prompt template on a per-request McpServer.
 */
export function registerSummarizeNotesPrompt(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Account Notes",
      description:
        "Create a manager-ready summary of Stockroom customer account notes, optionally filtered by tag.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .max(50)
          .optional()
          .describe(
            `Optional category tag filter (${NOTE_TAGS.join(", ")}). Leave blank to summarize all notes.`
          ),
      }),
    },
    ({ tag }) => {
      const normalizedTag = parseOptionalNoteTag(tag);
      const description =
        normalizedTag !== undefined
          ? `Summarize Stockroom account notes tagged "${normalizedTag}".`
          : "Summarize all Stockroom account notes.";

      return {
        description,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: buildSummarizeNotesMessage(normalizedTag),
            },
          },
        ],
      };
    }
  );
}
