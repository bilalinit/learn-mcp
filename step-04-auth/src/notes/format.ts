import {
  MAX_PREVIEW_CHARS,
  type NoteRecord,
  type NoteSummary,
} from "./schemas";

const MAX_KV_METADATA_BYTES = 1024;
const CURSOR_REGEX = /^offset:(0|[1-9]\d*)$/;

/**
 * Format a full note record as plain text for both `get_note` tool output
 * and `note://{id}` resource reads so callers see identical metadata and body.
 */
export function formatNoteText(note: NoteRecord): string {
  return `[${note.id}] ${note.account} — ${note.title}\nTag: ${note.tag} | Created: ${note.createdAt}\n\n${note.content}`;
}

/**
 * Format `list_notes` results as concise, scannable plain text for clients
 * that read `content[].text` instead of `structuredContent`.
 */
export function formatNotesListText(result: {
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
 * Strip ASCII control characters (except newline/tab) from multi-line note bodies.
 */
export function sanitizeContent(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
}

/**
 * Collapse newlines, tabs, and control characters into single spaces so account names
 * and titles cannot break or spoof list_notes output lines.
 */
export function sanitizeSingleLine(value: string): string {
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
export function buildKvMetadata(note: NoteRecord): NoteSummary {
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

export function parsePaginationCursor(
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

export function encodePaginationCursor(offset: number): string {
  return `offset:${offset}`;
}
