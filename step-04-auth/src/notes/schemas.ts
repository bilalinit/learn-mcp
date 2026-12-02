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
export const NOTE_URI_PREFIX = "note://";
export const MAX_PREVIEW_CHARS = 120;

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

export function noteUri(id: string): string {
  return `${NOTE_URI_PREFIX}${id}`;
}
