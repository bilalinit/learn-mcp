import { type TenantScope, tenantNoteKey, tenantNotePrefix } from "../auth/tenant";
import {
  buildKvMetadata,
  encodePaginationCursor,
  parsePaginationCursor,
  sanitizeContent,
  sanitizeSingleLine,
} from "./format";
import {
  type CreateNoteResult,
  type DeleteNoteResult,
  type GetNoteResult,
  type ListAllNotesResult,
  type ListNotesInput,
  type ListNotesResult,
  type NoteRecord,
  type NoteSummary,
  type NoteTag,
  noteRecordSchema,
  noteSummarySchema,
} from "./schemas";

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const UNBIASED_BYTE_LIMIT = 256 - (256 % ID_ALPHABET.length);

/**
 * Generate a URL-safe note identifier matching NOTE_ID_REGEX (`note_<12 alnum>`)
 * using rejection sampling so every character in ID_ALPHABET has equal probability.
 */
function generateNoteId(): string {
  let suffix = "";
  while (suffix.length < 12) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= UNBIASED_BYTE_LIMIT) {
        continue;
      }
      suffix += ID_ALPHABET[byte % ID_ALPHABET.length]!;
      if (suffix.length === 12) {
        break;
      }
    }
  }
  return `note_${suffix}`;
}

/**
 * Read and sort all note summaries from KV metadata for the caller's tenant scope,
 * newest first. Shared by both `listNotes` (tool) and `listNoteResources` (`resources/list`).
 */
async function readAllNoteSummaries(
  kv: KVNamespace,
  scope: TenantScope,
  retryHint: string
): Promise<ListAllNotesResult> {
  const prefix = tenantNotePrefix(scope);
  const entries: NoteSummary[] = [];
  let kvCursor: string | undefined;

  try {
    while (true) {
      const page = await kv.list<unknown>({
        prefix,
        ...(kvCursor !== undefined ? { cursor: kvCursor } : {}),
      });

      for (const key of page.keys) {
        const parsed = noteSummarySchema.safeParse(key.metadata);
        if (parsed.success) {
          entries.push(parsed.data);
        }
      }

      if (page.list_complete) {
        break;
      }
      kvCursor = page.cursor;
    }
  } catch (error) {
    console.error("Failed to list notes from KV", error);
    return {
      ok: false,
      message: `Temporary storage error while listing notes. ${retryHint}`,
    };
  }

  entries.sort((a, b) => {
    const byDate = b.createdAt.localeCompare(a.createdAt);
    return byDate !== 0 ? byDate : a.id.localeCompare(b.id);
  });

  return { ok: true, notes: entries };
}

/**
 * List all saved notes belonging to the authenticated caller inside their company
 * for MCP `resources/list`, newest first.
 */
export async function listNoteResources(
  kv: KVNamespace,
  scope: TenantScope
): Promise<ListAllNotesResult> {
  return readAllNoteSummaries(kv, scope, "Please refresh resources in a moment.");
}

/**
 * List the caller's Stockroom account notes from KV metadata, filtered and sorted
 * newest-first, using a validated offset cursor.
 */
export async function listNotes(
  kv: KVNamespace,
  scope: TenantScope,
  input: ListNotesInput
): Promise<ListNotesResult> {
  const parsedCursor = parsePaginationCursor(input.cursor);
  if (!parsedCursor.ok) {
    return parsedCursor;
  }

  let accountNeedle: string | undefined;
  if (input.account !== undefined) {
    const cleaned = sanitizeSingleLine(input.account);
    if (cleaned.length === 0) {
      return {
        ok: false,
        message:
          "Account filter must contain visible text after removing control characters. Omit account to list notes for all accounts.",
      };
    }
    accountNeedle = cleaned.toLowerCase();
  }

  const allNotes = await readAllNoteSummaries(
    kv,
    scope,
    "Please retry list_notes in a moment."
  );
  if (!allNotes.ok) {
    return allNotes;
  }

  const filtered = allNotes.notes.filter((entry) => {
    if (input.tag !== undefined && entry.tag !== input.tag) {
      return false;
    }
    if (
      accountNeedle !== undefined &&
      !entry.account.toLowerCase().includes(accountNeedle)
    ) {
      return false;
    }
    return true;
  });

  const { offset } = parsedCursor;
  if (offset > 0 && offset >= filtered.length) {
    return {
      ok: false,
      message: `Pagination cursor "${input.cursor}" is past the end of the results (${filtered.length} matching note(s)). Omit cursor to start from the first page of list_notes.`,
    };
  }

  const pageItems = filtered.slice(offset, offset + input.limit);
  const nextOffset = offset + pageItems.length;
  const hasMore = nextOffset < filtered.length;

  return {
    ok: true,
    notes: pageItems,
    returned: pageItems.length,
    totalMatching: filtered.length,
    hasMore,
    nextCursor: hasMore ? encodePaginationCursor(nextOffset) : null,
  };
}

/**
 * Read a single full account note from Workers KV by ID within the caller's scope.
 * Notes belonging to other users or companies use a different KV prefix and return
 * the exact same `not_found` result so no existence oracle is leaked.
 */
export async function getNote(
  kv: KVNamespace,
  scope: TenantScope,
  id: string
): Promise<GetNoteResult> {
  let key: string;
  try {
    key = tenantNoteKey(scope, id);
  } catch {
    return {
      ok: false,
      reason: "not_found",
      message: `Note "${id}" was not found. Use list_notes to see existing notes and find valid note IDs.`,
    };
  }

  let raw: string | null;
  try {
    raw = await kv.get(key, "text");
  } catch (error) {
    console.error("Failed to read note from KV", error);
    return {
      ok: false,
      reason: "storage_error",
      message: `Temporary storage error while reading note "${id}". Please retry get_note in a moment.`,
    };
  }

  if (raw === null) {
    return {
      ok: false,
      reason: "not_found",
      message: `Note "${id}" was not found. Use list_notes to see existing notes and find valid note IDs.`,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      reason: "corrupted",
      message: `Stored data for note "${id}" is corrupted and could not be parsed. Delete it with delete_note or create a replacement with create_note.`,
    };
  }

  const parsedNote = noteRecordSchema.safeParse(parsedJson);
  if (!parsedNote.success) {
    return {
      ok: false,
      reason: "corrupted",
      message: `Stored data for note "${id}" does not match the expected note format. Delete it with delete_note or create a replacement with create_note.`,
    };
  }

  return { ok: true, note: parsedNote.data };
}

/**
 * Persist a new Stockroom account note under its scoped KV key
 * (`org:<orgId>:user:<userId>:note:<id>`).
 */
export async function createNote(
  kv: KVNamespace,
  scope: TenantScope,
  input: {
    account: string;
    title: string;
    content: string;
    tag: NoteTag;
  }
): Promise<CreateNoteResult> {
  const account = sanitizeSingleLine(input.account);
  const title = sanitizeSingleLine(input.title);
  const content = sanitizeContent(input.content);

  if (account.length === 0 || title.length === 0 || content.length === 0) {
    return {
      ok: false,
      message:
        "Account, title, and content must contain visible text after removing control characters. Provide non-empty values and retry create_note.",
    };
  }

  const note: NoteRecord = {
    id: generateNoteId(),
    account,
    title,
    content,
    tag: input.tag,
    createdAt: new Date().toISOString(),
  };

  const metadata = buildKvMetadata(note);
  try {
    await kv.put(tenantNoteKey(scope, note.id), JSON.stringify(note), {
      metadata,
    });
  } catch (error) {
    console.error("Failed to save note to KV", error);
    return {
      ok: false,
      message:
        "Temporary storage error while saving the note. Please retry create_note in a moment.",
    };
  }

  return { ok: true, note };
}

/**
 * Permanently delete a note from Workers KV by ID within the caller's scope,
 * returning the exact same not-found message for missing or foreign notes.
 */
export async function deleteNote(
  kv: KVNamespace,
  scope: TenantScope,
  id: string
): Promise<DeleteNoteResult> {
  let key: string;
  try {
    key = tenantNoteKey(scope, id);
  } catch {
    return {
      ok: false,
      message: `Note "${id}" was not found, so nothing was deleted. Use list_notes to check valid note IDs before retrying.`,
    };
  }

  let raw: string | null;
  try {
    raw = await kv.get(key, "text");
  } catch (error) {
    console.error("Failed to look up note before delete in KV", error);
    return {
      ok: false,
      message: `Temporary storage error while checking note "${id}". Please retry delete_note in a moment.`,
    };
  }

  if (raw === null) {
    return {
      ok: false,
      message: `Note "${id}" was not found, so nothing was deleted. Use list_notes to check valid note IDs before retrying.`,
    };
  }

  let account = "Unknown account";
  let title = "(unreadable note)";
  try {
    const parsed = noteRecordSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      account = parsed.data.account;
      title = parsed.data.title;
    }
  } catch {
    // Allow deleting malformed records so corrupted KV entries can be cleaned up.
  }

  try {
    await kv.delete(key);
  } catch (error) {
    console.error("Failed to delete note from KV", error);
    return {
      ok: false,
      message: `Temporary storage error while deleting note "${id}". Please retry delete_note in a moment.`,
    };
  }

  return {
    ok: true,
    deleted: true,
    id,
    account,
    title,
  };
}
