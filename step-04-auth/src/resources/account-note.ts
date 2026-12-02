import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import type { TenantScope } from "../auth/tenant";
import { formatNoteText } from "../notes/format";
import { NOTE_ID_REGEX, NOTE_URI_PREFIX, noteUri } from "../notes/schemas";
import { getNote, listNoteResources } from "../notes/store";

/**
 * Format a compact resource description so users can pick the right note
 * before attaching `note://{id}` into a chat.
 */
export function buildResourceDescription(note: {
  account: string;
  tag: string;
  createdAt: string;
  preview: string;
}): string {
  const summary = note.preview.length > 0 ? ` — ${note.preview}` : "";
  return `${note.account} [${note.tag}, ${note.createdAt}]${summary}`;
}

/**
 * Register the tenant- and caller-scoped `account_note` (`note://{id}`)
 * ResourceTemplate along with its list and read handlers.
 */
export function registerAccountNoteResource(
  server: McpServer,
  kv: KVNamespace,
  scope: TenantScope
): void {
  server.registerResource(
    "account_note",
    new ResourceTemplate(`${NOTE_URI_PREFIX}{id}`, {
      list: async () => {
        const result = await listNoteResources(kv, scope);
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

      const result = await getNote(kv, scope, rawId);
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
}
