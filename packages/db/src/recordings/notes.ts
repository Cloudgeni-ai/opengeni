import {
  RECORDING_NOTE_MAX_BYTES,
  type RecordingNote,
  type RecordingNoteKind,
} from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { RecordingConflictError, RecordingNotFoundError } from "./errors";
import { type RecordingActor, type RecordingRow, insertEvent, lockRecording } from "./rows";

type NoteRow = typeof schema.recordingNotes.$inferSelect;

function noteView(row: NoteRow): RecordingNote {
  return {
    kind: row.kind,
    body: row.body,
    revision: row.revision,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: { subjectId: row.updatedBySubjectId, sessionId: row.updatedBySessionId },
  };
}

/** A meeting's notepad and notes, for anyone who can see it. A kind nobody wrote is absent. */
export async function listRecordingNotes(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<RecordingNote[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [recording] = await tx
      .select({ state: schema.recordings.state })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    if (!recording || recording.state === "deleting") throw new RecordingNotFoundError();
    const rows = await tx
      .select()
      .from(schema.recordingNotes)
      .where(
        and(
          eq(schema.recordingNotes.workspaceId, input.workspaceId),
          eq(schema.recordingNotes.recordingId, input.recordingId),
        ),
      )
      .orderBy(asc(schema.recordingNotes.kind));
    return rows.map(noteView);
  });
}

export type SaveRecordingNoteInput = RecordingActor & {
  recordingId: string;
  kind: RecordingNoteKind;
  body: string;
  /** Refuse the save unless the stored revision is this one (0: nobody has written it). */
  expectedRevision?: number | undefined;
  /** The chat whose agent saves it, when an agent does. */
  sessionId?: string | null | undefined;
};

/**
 * Replace one of a meeting's notes. Anyone who can see the meeting may, like
 * its title and speakers. Saving the same text again changes nothing. Saving
 * the notes (not the notepad, which saves as people type) is a
 * `recording.notes.updated` event.
 */
export async function saveRecordingNote(
  db: Database,
  input: SaveRecordingNoteInput,
): Promise<RecordingNote> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    // The recording's row lock also orders saves of its notes.
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    const existing = await currentNote(tx, input, input.expectedRevision);
    return await writeNote(tx, recording, existing, input, input.body);
  });
}

/** One exact change to a note: `oldText` occurs exactly once and becomes `newText`. */
export type RecordingNoteEdit = { oldText: string; newText: string };

/**
 * Change parts of a note in place, so text the editor never saw (such as the
 * end of long notes) stays as it is. Each edit's `oldText` must occur exactly
 * once in the note as the edits before it left it; otherwise nothing is
 * saved. Refused, like a save, when someone saved since `expectedRevision`.
 */
export async function editRecordingNote(
  db: Database,
  input: Omit<SaveRecordingNoteInput, "body" | "expectedRevision"> & {
    edits: readonly RecordingNoteEdit[];
    expectedRevision: number;
  },
): Promise<RecordingNote> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    const existing = await currentNote(tx, input, input.expectedRevision);
    if (!existing) {
      throw new RecordingConflictError("These notes are empty; nothing to edit", "edit_not_found");
    }
    const body = applyNoteEdits(existing.body, input.edits);
    if (new TextEncoder().encode(body).length > RECORDING_NOTE_MAX_BYTES) {
      throw new RecordingConflictError(
        `Notes can be at most ${RECORDING_NOTE_MAX_BYTES} bytes`,
        "notes_too_long",
      );
    }
    return await writeNote(tx, recording, existing, input, body);
  });
}

/** A note's text after `edits`, or a conflict naming the first edit that doesn't fit. */
export function applyNoteEdits(body: string, edits: readonly RecordingNoteEdit[]): string {
  let text = body;
  edits.forEach((edit, index) => {
    const at = edit.oldText ? text.indexOf(edit.oldText) : -1;
    if (at < 0) {
      throw new RecordingConflictError(
        `Edit ${index + 1}: its oldText isn't in the notes`,
        "edit_not_found",
      );
    }
    if (text.indexOf(edit.oldText, at + 1) >= 0) {
      throw new RecordingConflictError(
        `Edit ${index + 1}: its oldText occurs more than once in the notes`,
        "edit_ambiguous",
      );
    }
    text = text.slice(0, at) + edit.newText + text.slice(at + edit.oldText.length);
  });
  return text;
}

async function currentNote(
  tx: Database,
  input: RecordingActor & { recordingId: string; kind: RecordingNoteKind },
  expectedRevision: number | undefined,
): Promise<NoteRow | undefined> {
  const [existing] = await tx.select().from(schema.recordingNotes).where(noteWhere(input));
  if (expectedRevision !== undefined && (existing?.revision ?? 0) !== expectedRevision) {
    throw new RecordingConflictError(
      "Someone saved newer notes. Load them and try again",
      "notes_changed",
    );
  }
  return existing;
}

function noteWhere(input: { workspaceId: string; recordingId: string; kind: RecordingNoteKind }) {
  return and(
    eq(schema.recordingNotes.workspaceId, input.workspaceId),
    eq(schema.recordingNotes.recordingId, input.recordingId),
    eq(schema.recordingNotes.kind, input.kind),
  );
}

async function writeNote(
  tx: Database,
  recording: RecordingRow,
  existing: NoteRow | undefined,
  input: Omit<SaveRecordingNoteInput, "body">,
  body: string,
): Promise<RecordingNote> {
  if (existing && existing.body === body) return noteView(existing);
  const sessionId = input.sessionId ?? null;
  const [saved] = existing
    ? await tx
        .update(schema.recordingNotes)
        .set({
          body,
          revision: existing.revision + 1,
          updatedBySubjectId: input.subjectId,
          updatedBySessionId: sessionId,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(noteWhere(input))
        .returning()
    : await tx
        .insert(schema.recordingNotes)
        .values({
          accountId: recording.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          kind: input.kind,
          body,
          updatedBySubjectId: input.subjectId,
          updatedBySessionId: sessionId,
        })
        .returning();
  if (input.kind === "notes") {
    await insertEvent(tx, recording, "recording.notes.updated", {
      noteKind: input.kind,
      noteRevision: saved!.revision,
      sessionId,
    });
  }
  return noteView(saved!);
}
