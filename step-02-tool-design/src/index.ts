import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  NOTE_ID_REGEX,
  NOTE_TAGS,
  createNote,
  deleteNote,
  getNote,
  listNotes,
  noteRecordSchema,
  noteSummarySchema,
  noteTagSchema,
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
 * Factory called by createMcpHandler on every incoming HTTP request so no
 * McpServer instance or request state is shared across concurrent calls.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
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
            text: `[${note.id}] ${note.account} — ${note.title}\nTag: ${note.tag} | Created: ${note.createdAt}\n\n${note.content}`,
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
      return {
        content: [
          {
            type: "text",
            text: `Created account note ${note.id} for ${note.account}: "${note.title}" (tag: ${note.tag}).`,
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

  return server;
}

// Create the stateless Streamable HTTP handler once at module level; each
// incoming request invokes createServer() to get its own isolated McpServer.
const handler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  fetch(request: Request, envArg: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, envArg, ctx);
  },
} satisfies ExportedHandler<Env>;
