import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  NOTE_ID_REGEX,
  NOTE_TAGS,
  NOTE_URI_PREFIX,
  type NoteTag,
  createNote,
  deleteNote,
  formatNoteText,
  getNote,
  listNoteResources,
  listNotes,
  noteRecordSchema,
  noteSummarySchema,
  noteTagSchema,
  noteUri,
} from "./notes";

const noteIdInputSchema = z
  .string()
  .trim()
  .regex(
    NOTE_ID_REGEX,
    "Expected a note ID formatted like 'note_a1b2c3d4e5f6'."
  )
  .describe(
    "Unique note identifier (format: note_<12 lowercase alphanumeric characters>), obtained from list_notes or create_note."
  );

/**
 * Format list_notes results as concise, scannable plain text for clients
 * that read content[].text instead of structuredContent.
 */
function formatNotesListText(result: {
  notes: Array<{
    id: string;
    account: string;
    title: string;
    preview: string;
    tag: string;
    createdAt: string;
  }>;
  returned: number;
  totalMatching: number;
  hasMore: boolean;
  nextCursor: string | null;
}): string {
  if (result.totalMatching === 0) {
    return "No matching account notes found. Use create_note to add a new Stockroom account note.";
  }

  const lines = result.notes.map(
    (note) =>
      `- [${note.id}] ${note.account} — ${note.title} (tag: ${note.tag}, ${note.createdAt}): ${note.preview}`
  );
  const header = `Showing ${result.returned} of ${result.totalMatching} matching account note(s):`;
  const footer =
    result.hasMore && result.nextCursor !== null
      ? `\nMore results available. Pass cursor "${result.nextCursor}" to list_notes for the next page.`
      : "";

  return `${header}\n${lines.join("\n")}${footer}`;
}

/**
 * Format a compact resource description so users can pick the right note
 * before attaching `note://{id}` into a chat.
 */
function buildResourceDescription(note: {
  account: string;
  tag: string;
  createdAt: string;
  preview: string;
}): string {
  const summary = note.preview.length > 0 ? ` — ${note.preview}` : "";
  return `${note.account} [${note.tag}, ${note.createdAt}]${summary}`;
}

/**
 * Parse an optional prompt tag string: blank values count as omitted, while
 * non-empty unknown tags raise a clear InvalidParams protocol error.
 */
function parseOptionalNoteTag(tag?: string): NoteTag | undefined {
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
function buildSummarizeNotesMessage(tag?: NoteTag): string {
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
 * Factory called by createMcpHandler on every incoming HTTP request so no
 * McpServer instance or request state is shared across concurrent calls.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List Stockroom customer account note summaries (ID, account, title, tag, preview, timestamp), sorted newest first, with optional tag or account filters and cursor pagination. Does NOT return full note bodies—use get_note with a note ID for full text, create_note to save a new note, or delete_note to remove one.",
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
      const result = await listNotes(env.NOTES, { tag, account, limit, cursor });
      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.message }],
        };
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

  server.registerTool(
    "get_note",
    {
      title: "Get Account Note",
      description:
        "Retrieve one complete Stockroom customer account note by its note ID, including full body text, account name, tag, and created timestamp. If you only have an account name or tag, use list_notes to find the note ID first. Does not list multiple notes or modify stored data.",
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
      const result = await getNote(env.NOTES, id);
      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.message }],
        };
      }

      const { note } = result;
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

  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Create and save a new Stockroom customer account note in Cloudflare Workers KV. Returns the generated note ID and saved record so follow-up calls can inspect or delete it. Does not read existing notes (use list_notes or get_note) or delete notes (use delete_note).",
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
      const result = await createNote(env.NOTES, {
        account,
        title,
        content,
        tag,
      });
      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.message }],
        };
      }

      const { note } = result;
      // Notify any client holding an open subscriptions/listen stream on this handler.
      handler.notify.resourcesChanged();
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

  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete a Stockroom customer account note by its note ID. Returns an error with next-step guidance if no note exists for that ID. Use list_notes to locate the note ID or get_note to review the note before deleting; does not create or list notes.",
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
      const result = await deleteNote(env.NOTES, id);
      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.message }],
        };
      }

      const output = {
        deleted: result.deleted,
        id: result.id,
        account: result.account,
        title: result.title,
      };

      // Notify any client holding an open subscriptions/listen stream on this handler.
      handler.notify.resourcesChanged();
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

  server.registerResource(
    "account_note",
    new ResourceTemplate(`${NOTE_URI_PREFIX}{id}`, {
      list: async () => {
        const result = await listNoteResources(env.NOTES);
        if (!result.ok) {
          throw new ProtocolError(ProtocolErrorCode.InternalError, result.message);
        }

        return {
          resources: result.notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.id,
            title: `${note.account} — ${note.title}`,
            description: buildResourceDescription(note),
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Stockroom Account Note",
      description:
        "Read-only Stockroom customer account note addressed by note://{id} for attaching to a chat.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (typeof rawId !== "string" || !NOTE_ID_REGEX.test(rawId)) {
        throw new ResourceNotFoundError(uri.href);
      }

      const result = await getNote(env.NOTES, rawId);
      if (!result.ok) {
        if (result.reason === "not_found") {
          throw new ResourceNotFoundError(uri.href, result.message);
        }
        throw new ProtocolError(ProtocolErrorCode.InternalError, result.message);
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: formatNoteText(result.note),
          },
        ],
      };
    }
  );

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

  return server;
}

// Create the stateless Streamable HTTP handler once at module level; each
// incoming request invokes createServer() to get its own isolated McpServer.
export const handler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  fetch(request: Request, envArg: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, envArg, ctx);
  },
} satisfies ExportedHandler<Env>;
