import { z } from "zod";

export const NOTE_TAGS = [
  "follow-up",
  "pricing",
  "order",
  "issue",
  "general",
] as const;

export type NoteTag = (typeof NOTE_TAGS)[number];

export const NOTE_ID_REGEX = /^note_[a-z0-9]{12}$/;
// One KV key per note avoids shared-index read-modify-write races under concurrent writes
// and prepares for Step 04's per-company/per-user key prefixes (`org:<orgId>:user:<userId>:note:<id>`).
export const NOTE_KEY_PREFIX = "note:";
export const NOTE_URI_PREFIX = "note://";
export const MAX_PREVIEW_CHARS = 120;
const MAX_KV_METADATA_BYTES = 1024;
const CURSOR_REGEX = /^offset:(0|[1-9]\d*)$/;
const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const UNBIASED_BYTE_LIMIT = 256 - (256 % ID_ALPHABET.length);

export const noteTagSchema = z.enum(NOTE_TAGS);

export const noteRecordSchema = z.object({
  id: z.string().regex(NOTE_ID_REGEX),
  account: z.string().min(1).max(100),
  title: z.string().min(1).max(120),
  content: z.string().min(1).max(4000),
  tag: noteTagSchema,
  createdAt: z.string(),
});

export type NoteRecord = z.infer<typeof noteRecordSchema>;

export const noteSummarySchema = z.object({
  id: z.string().regex(NOTE_ID_REGEX),
  account: z.string().min(1).max(100),
  title: z.string().min(1).max(120),
  preview: z.string().max(MAX_PREVIEW_CHARS),
  tag: noteTagSchema,
  createdAt: z.string(),
});

export type NoteSummary = z.infer<typeof noteSummarySchema>;

export interface ListNotesInput {
  tag?: NoteTag;
  account?: string;
  limit: number;
  cursor?: string;
}

export type ListNotesResult =
  | {
      ok: true;
      notes: NoteSummary[];
      returned: number;
      totalMatching: number;
      hasMore: boolean;
      nextCursor: string | null;
    }
  | {
      ok: false;
      message: string;
    };

export type GetNoteErrorReason = "not_found" | "corrupted" | "storage_error";

export type GetNoteResult =
  | { ok: true; note: NoteRecord }
  | { ok: false; reason: GetNoteErrorReason; message: string };

export type ListAllNotesResult =
  | { ok: true; notes: NoteSummary[] }
  | { ok: false; message: string };

export type CreateNoteResult =
  | { ok: true; note: NoteRecord }
  | { ok: false; message: string };

export type DeleteNoteResult =
  | { ok: true; deleted: true; id: string; account: string; title: string }
  | { ok: false; message: string };

function noteKey(id: string): string {
  return `${NOTE_KEY_PREFIX}${id}`;
}

export function noteUri(id: string): string {
  return `${NOTE_URI_PREFIX}${id}`;
}

/**
 * Format a full note record as plain text for both `get_note` tool output
 * and `note://{id}` resource reads so callers see identical metadata and body.
 */
export function formatNoteText(note: NoteRecord): string {
  return `[${note.id}] ${note.account} — ${note.title}\nTag: ${note.tag} | Created: ${note.createdAt}\n\n${note.content}`;
}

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
 * Strip ASCII control characters (except newline/tab) from multi-line note bodies.
 */
function sanitizeContent(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
}

/**
 * Collapse newlines, tabs, and control characters into single spaces so account names
 * and titles cannot break or spoof list_notes output lines.
 */
function sanitizeSingleLine(value: string): string {
  return sanitizeContent(value).replace(/\s+/g, " ").trim();
}

function buildPreview(content: string): string {
  const normalized = sanitizeSingleLine(content);
  if (normalized.length <= MAX_PREVIEW_CHARS) {
    return normalized;
  }
  const budget = MAX_PREVIEW_CHARS - 3;
  let head = "";
  // Iterate by Unicode code point so truncation never splits a surrogate pair
  // while keeping UTF-16 .length within MAX_PREVIEW_CHARS for Zod validation.
  for (const char of normalized) {
    if (head.length + char.length > budget) {
      break;
    }
    head += char;
  }
  return `${head.trimEnd()}...`;
}

/**
 * Truncate a string at Unicode code-point boundaries to at most maxCodePoints.
 */
function sliceCodePoints(value: string, maxCodePoints: number): string {
  return Array.from(value).slice(0, Math.max(0, maxCodePoints)).join("");
}

function shrinkFieldToFit(
  metadata: NoteSummary,
  field: "title" | "account",
  byteLength: (obj: NoteSummary) => number
): void {
  while (byteLength(metadata) > MAX_KV_METADATA_BYTES) {
    const codePoints = Array.from(metadata[field]).length;
    if (codePoints <= 1) {
      break;
    }
    const nextLength = Math.max(1, Math.floor(codePoints * 0.75));
    metadata[field] = sliceCodePoints(metadata[field], nextLength);
  }
}

/**
 * Build compact KV metadata for list_notes so listing avoids N+1 KV.get() calls
 * while guaranteeing serialized JSON metadata stays safely below KV's 1024-byte cap.
 */
function buildKvMetadata(note: NoteRecord): NoteSummary {
  const encoder = new TextEncoder();
  const byteLength = (obj: NoteSummary): number =>
    encoder.encode(JSON.stringify(obj)).length;

  const metadata: NoteSummary = {
    id: note.id,
    account: note.account,
    title: note.title,
    preview: buildPreview(note.content),
    tag: note.tag,
    createdAt: note.createdAt,
  };

  if (byteLength(metadata) <= MAX_KV_METADATA_BYTES) {
    return metadata;
  }

  // Drop preview first, then shrink title/account cleanly if multi-byte or escaped text still exceeds 1024 bytes.
  metadata.preview = "";
  shrinkFieldToFit(metadata, "title", byteLength);
  shrinkFieldToFit(metadata, "account", byteLength);

  return metadata;
}

function parsePaginationCursor(
  cursor?: string
): { ok: true; offset: number } | { ok: false; message: string } {
  if (cursor === undefined) {
    return { ok: true, offset: 0 };
  }
  const match = CURSOR_REGEX.exec(cursor);
  const offset = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return {
      ok: false,
      message: `Invalid pagination cursor "${cursor}". Omit cursor to start from the first page of list_notes.`,
    };
  }
  return { ok: true, offset };
}

function encodePaginationCursor(offset: number): string {
  return `offset:${offset}`;
}

/**
 * Read and sort all note summaries from KV metadata, newest first.
 * Shared by both `listNotes` (tool) and `listNoteResources` (`resources/list`).
 */
async function readAllNoteSummaries(
  kv: KVNamespace,
  retryHint: string
): Promise<ListAllNotesResult> {
  const entries: NoteSummary[] = [];
  let kvCursor: string | undefined;

  try {
    while (true) {
      const page = await kv.list<unknown>({
        prefix: NOTE_KEY_PREFIX,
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
 * List all saved notes for MCP `resources/list`, newest first.
 */
export async function listNoteResources(
  kv: KVNamespace
): Promise<ListAllNotesResult> {
  return readAllNoteSummaries(kv, "Please refresh resources in a moment.");
}

/**
 * List Stockroom account notes from KV metadata, filtered and sorted newest-first,
 * using our own validated offset cursor instead of KV's alphabetical raw cursor.
 */
export async function listNotes(
  kv: KVNamespace,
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
 * Read a single full account note from Workers KV by ID.
 */
export async function getNote(
  kv: KVNamespace,
  id: string
): Promise<GetNoteResult> {
  let raw: string | null;
  try {
    raw = await kv.get(noteKey(id), "text");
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
 * Persist a new Stockroom account note under its own KV key (`note:<id>`).
 */
export async function createNote(
  kv: KVNamespace,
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
    await kv.put(noteKey(note.id), JSON.stringify(note), { metadata });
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
 * Permanently delete a note from Workers KV by ID, returning a recoverable
 * error when no matching note exists.
 */
export async function deleteNote(
  kv: KVNamespace,
  id: string
): Promise<DeleteNoteResult> {
  let raw: string | null;
  try {
    raw = await kv.get(noteKey(id), "text");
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
    await kv.delete(noteKey(id));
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
