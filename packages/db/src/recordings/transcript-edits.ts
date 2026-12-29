import type {
  RecordingSpeaker,
  RecordingTranscriptSegment,
  RecordingTranscriptVersion,
} from "@opengeni/contracts";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { rejectVoiceSuggestion, syncSpeakerVoice } from "../recording-voices";
import { RecordingConflictError, RecordingNotFoundError } from "./errors";
import {
  type RecordingActor,
  type VersionRow,
  insertEvent,
  lockRecording,
  recordingTranscriptVersionView,
} from "./rows";
import { effectiveTimedLabels, relinkNotesToVersion } from "./transcript-completion";
import { resolveVersion, speakersFor } from "./transcript-reading";

export type UpdateRecordingSpeakersInput = RecordingActor & {
  recordingId: string;
  versionId?: string | undefined;
  assignments?:
    | ReadonlyArray<{
        label: string;
        personId?: string | null | undefined;
        name?: string | null | undefined;
      }>
    | undefined;
  segmentOverrides?: ReadonlyArray<{ segmentIndex: number; label: string }> | undefined;
  /** Suggested names to turn down; the person is not suggested for that voice again. */
  rejectSuggestions?: ReadonlyArray<{ label: string }> | undefined;
};

/**
 * Name speakers and move segments between them. A label with neither a
 * person nor a name loses its name. Returns the version's speakers.
 */
export async function updateRecordingSpeakers(
  db: Database,
  input: UpdateRecordingSpeakersInput,
): Promise<RecordingSpeaker[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    await lockRecording(tx, input.workspaceId, input.recordingId);
    const version = await resolveVersion(tx, input.workspaceId, input.recordingId, input.versionId);
    if (version.state !== "complete") {
      throw new RecordingConflictError("This transcript is not finished", "transcript_not_ready");
    }
    for (const assignment of input.assignments ?? []) {
      const personId = assignment.personId ?? null;
      const name = assignment.name?.trim() || null;
      if (!personId && !name) {
        await tx
          .delete(schema.recordingSpeakerAssignments)
          .where(
            and(
              eq(schema.recordingSpeakerAssignments.versionId, version.id),
              eq(schema.recordingSpeakerAssignments.speakerLabel, assignment.label),
            ),
          );
        await syncSpeakerVoice(tx, {
          workspaceId: input.workspaceId,
          versionId: version.id,
          label: assignment.label,
          personId: null,
        });
        continue;
      }
      if (personId) {
        const [person] = await tx
          .select({ id: schema.recordingPeople.id })
          .from(schema.recordingPeople)
          .where(
            and(
              eq(schema.recordingPeople.workspaceId, input.workspaceId),
              eq(schema.recordingPeople.id, personId),
            ),
          );
        if (!person) throw new RecordingNotFoundError("Person not found");
      }
      const values = {
        personId,
        displayName: personId ? null : name,
        source: "confirmed" as const,
        confidence: null,
        assignedBySubjectId: input.subjectId,
        assignedAt: sql`clock_timestamp()`,
      };
      await tx
        .insert(schema.recordingSpeakerAssignments)
        .values({
          accountId: version.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          versionId: version.id,
          speakerLabel: assignment.label,
          ...values,
        })
        .onConflictDoUpdate({
          target: [
            schema.recordingSpeakerAssignments.versionId,
            schema.recordingSpeakerAssignments.speakerLabel,
          ],
          set: values,
        });
      await syncSpeakerVoice(tx, {
        workspaceId: input.workspaceId,
        versionId: version.id,
        label: assignment.label,
        personId,
      });
    }
    for (const rejection of input.rejectSuggestions ?? []) {
      await rejectVoiceSuggestion(tx, {
        accountId: version.accountId,
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        versionId: version.id,
        label: rejection.label,
        subjectId: input.subjectId,
      });
    }
    const overrides = input.segmentOverrides ?? [];
    if (overrides.length > 0) {
      const indexes = overrides.map((override) => override.segmentIndex);
      const existing = await tx
        .select({
          index: schema.recordingTranscriptSegments.segmentIndex,
          label: schema.recordingTranscriptSegments.speakerLabel,
        })
        .from(schema.recordingTranscriptSegments)
        .where(
          and(
            eq(schema.recordingTranscriptSegments.versionId, version.id),
            inArray(schema.recordingTranscriptSegments.segmentIndex, indexes),
          ),
        );
      const originalLabel = new Map(existing.map((segment) => [segment.index, segment.label]));
      for (const override of overrides) {
        if (!originalLabel.has(override.segmentIndex)) {
          throw new RecordingNotFoundError(`Segment ${override.segmentIndex} not found`);
        }
        await writeSegmentEdit(tx, version, input.subjectId, override.segmentIndex, {
          speakerLabel:
            originalLabel.get(override.segmentIndex) === override.label ? null : override.label,
        });
      }
    }
    const speakers = await speakersFor(tx, version);
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    await insertEvent(tx, recording, "recording.speakers.updated", {
      versionId: version.id,
      versionNumber: version.versionNumber,
    });
    return speakers;
  });
}

/**
 * Set one field of a segment's human edit; null clears that field. A row
 * left with neither a label nor text is removed, so the original shows again.
 */
async function writeSegmentEdit(
  tx: Database,
  version: VersionRow,
  subjectId: string,
  segmentIndex: number,
  patch: { speakerLabel?: string | null; text?: string | null },
): Promise<void> {
  const values = {
    ...(patch.speakerLabel !== undefined ? { speakerLabel: patch.speakerLabel } : {}),
    ...(patch.text !== undefined ? { text: patch.text } : {}),
    editedBySubjectId: subjectId,
    editedAt: sql`clock_timestamp()`,
  };
  const [existing] = await tx
    .select()
    .from(schema.recordingSegmentEdits)
    .where(
      and(
        eq(schema.recordingSegmentEdits.versionId, version.id),
        eq(schema.recordingSegmentEdits.segmentIndex, segmentIndex),
      ),
    )
    .for("update");
  const speakerLabel =
    patch.speakerLabel !== undefined ? patch.speakerLabel : (existing?.speakerLabel ?? null);
  const text = patch.text !== undefined ? patch.text : (existing?.text ?? null);
  const where = and(
    eq(schema.recordingSegmentEdits.versionId, version.id),
    eq(schema.recordingSegmentEdits.segmentIndex, segmentIndex),
  );
  if (speakerLabel === null && text === null) {
    if (existing) await tx.delete(schema.recordingSegmentEdits).where(where);
    return;
  }
  if (existing) {
    await tx.update(schema.recordingSegmentEdits).set(values).where(where);
    return;
  }
  await tx.insert(schema.recordingSegmentEdits).values({
    accountId: version.accountId,
    workspaceId: version.workspaceId,
    recordingId: version.recordingId,
    versionId: version.id,
    segmentIndex,
    speakerLabel,
    text,
    editedBySubjectId: subjectId,
  });
}

/**
 * Correct segment text in one version. Setting a segment's text back to its
 * original, or to null, removes the correction.
 */
export async function updateRecordingSegments(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    versionId?: string | undefined;
    edits: ReadonlyArray<{ segmentIndex: number; text: string | null }>;
  },
): Promise<RecordingTranscriptSegment[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    await lockRecording(tx, input.workspaceId, input.recordingId);
    const version = await resolveVersion(tx, input.workspaceId, input.recordingId, input.versionId);
    if (version.state !== "complete") {
      throw new RecordingConflictError("This transcript is not finished", "transcript_not_ready");
    }
    const indexes = [...new Set(input.edits.map((edit) => edit.segmentIndex))];
    const originals = await tx
      .select({
        index: schema.recordingTranscriptSegments.segmentIndex,
        text: schema.recordingTranscriptSegments.text,
      })
      .from(schema.recordingTranscriptSegments)
      .where(
        and(
          eq(schema.recordingTranscriptSegments.versionId, version.id),
          inArray(schema.recordingTranscriptSegments.segmentIndex, indexes),
        ),
      );
    const originalText = new Map(originals.map((segment) => [segment.index, segment.text]));
    for (const edit of input.edits) {
      if (!originalText.has(edit.segmentIndex)) {
        throw new RecordingNotFoundError(`Segment ${edit.segmentIndex} not found`);
      }
      const text = edit.text === null ? null : edit.text.trim();
      await writeSegmentEdit(tx, version, input.subjectId, edit.segmentIndex, {
        text: text === null || text === originalText.get(edit.segmentIndex) ? null : text,
      });
    }
    const rows = await tx
      .select({
        index: schema.recordingTranscriptSegments.segmentIndex,
        startMilliseconds: schema.recordingTranscriptSegments.startMilliseconds,
        endMilliseconds: schema.recordingTranscriptSegments.endMilliseconds,
        trackNumber: schema.recordingTranscriptSegments.trackNumber,
        speakerLabel: sql<
          string | null
        >`coalesce(${schema.recordingSegmentEdits.speakerLabel}, ${schema.recordingTranscriptSegments.speakerLabel})`,
        text: sql<string>`coalesce(${schema.recordingSegmentEdits.text}, ${schema.recordingTranscriptSegments.text})`,
        edited: sql<boolean>`${schema.recordingSegmentEdits.text} IS NOT NULL`,
      })
      .from(schema.recordingTranscriptSegments)
      .leftJoin(
        schema.recordingSegmentEdits,
        and(
          eq(schema.recordingSegmentEdits.versionId, schema.recordingTranscriptSegments.versionId),
          eq(
            schema.recordingSegmentEdits.segmentIndex,
            schema.recordingTranscriptSegments.segmentIndex,
          ),
        ),
      )
      .where(
        and(
          eq(schema.recordingTranscriptSegments.versionId, version.id),
          inArray(schema.recordingTranscriptSegments.segmentIndex, indexes),
        ),
      )
      .orderBy(asc(schema.recordingTranscriptSegments.segmentIndex));
    return rows;
  });
}

/** One fix of misheard words in the transcript line that starts at a moment. */
export type TranscriptWordCorrection = {
  /** The line's stamp: any moment in the whole second its first words start in. */
  atMilliseconds: number;
  /** The words as the line reads now, corrections included, exactly. */
  words: string;
  /** What they should say instead; empty removes them. */
  correction: string;
};

/** Why a correction was refused; nothing is saved when one is. */
export type TranscriptWordCorrectionRefusal =
  /** The current transcript is no longer the version the corrections were read from. */
  | "version_changed"
  /** No line starts in that second. */
  | "line_not_found"
  /** The words are not in the line (now). */
  | "words_not_found"
  /** The words are in the line more than once. */
  | "words_ambiguous"
  /** The words run from one stored segment of the line into the next. */
  | "words_span_segments"
  /** The correction would leave a segment with no words. */
  | "segment_emptied";

export type TranscriptWordCorrectionOutcome = {
  version: RecordingTranscriptVersion;
  speakers: RecordingSpeaker[];
} & (
  | {
      ok: true;
      /** The corrected lines as they now read, each its segments in order. */
      lines: RecordingTranscriptSegment[][];
      /** How many segments now read differently. */
      changedSegments: number;
    }
  | {
      ok: false;
      refusal: TranscriptWordCorrectionRefusal;
      /** Which correction, counted from 0. */
      correction: number;
      /** The lines it looked in (or the lines near its moment), as they read now. */
      lines: RecordingTranscriptSegment[][];
    }
);

/** Every place `words` starts in `text`, overlapping ones included. */
function occurrences(text: string, words: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + 1)) found.push(at);
  return found;
}

/**
 * Correct misheard words in the current transcript by the line they are in,
 * as a reader names it: its stamp and the words as they read now. A line is
 * what readers see: a segment and the same speaker's segments after it. Each
 * correction changes the one segment the words are in and nothing else, as a
 * person's correction on the meeting page does, so correcting them back
 * restores that segment's original and removes the correction. All are made
 * or none: one that can't be placed exactly once, or a transcript that is no
 * longer `versionNumber`, saves nothing and says why.
 */
export async function correctRecordingTranscriptWords(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    /** The current version's number as the corrections were read from it. */
    versionNumber: number;
    corrections: readonly TranscriptWordCorrection[];
  },
): Promise<TranscriptWordCorrectionOutcome> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    await lockRecording(tx, input.workspaceId, input.recordingId);
    const version = await resolveVersion(tx, input.workspaceId, input.recordingId, undefined);
    if (version.state !== "complete") {
      throw new RecordingConflictError("This transcript is not finished", "transcript_not_ready");
    }
    const speakers = await speakersFor(tx, version);
    const view = recordingTranscriptVersionView(version);
    if (version.versionNumber !== input.versionNumber) {
      return {
        version: view,
        speakers,
        ok: false,
        refusal: "version_changed",
        correction: 0,
        lines: [],
      };
    }
    const rows = await tx
      .select({
        index: schema.recordingTranscriptSegments.segmentIndex,
        startMilliseconds: schema.recordingTranscriptSegments.startMilliseconds,
        endMilliseconds: schema.recordingTranscriptSegments.endMilliseconds,
        trackNumber: schema.recordingTranscriptSegments.trackNumber,
        speakerLabel: sql<
          string | null
        >`coalesce(${schema.recordingSegmentEdits.speakerLabel}, ${schema.recordingTranscriptSegments.speakerLabel})`,
        text: sql<string>`coalesce(${schema.recordingSegmentEdits.text}, ${schema.recordingTranscriptSegments.text})`,
        edited: sql<boolean>`${schema.recordingSegmentEdits.text} IS NOT NULL`,
        original: schema.recordingTranscriptSegments.text,
      })
      .from(schema.recordingTranscriptSegments)
      .leftJoin(
        schema.recordingSegmentEdits,
        and(
          eq(schema.recordingSegmentEdits.versionId, schema.recordingTranscriptSegments.versionId),
          eq(
            schema.recordingSegmentEdits.segmentIndex,
            schema.recordingTranscriptSegments.segmentIndex,
          ),
        ),
      )
      .where(eq(schema.recordingTranscriptSegments.versionId, version.id))
      .orderBy(asc(schema.recordingTranscriptSegments.segmentIndex));
    type Row = (typeof rows)[number];
    // Readers see segments with words, a speaker's consecutive ones (by the
    // name they read) as one line stamped with its first's start.
    const names = new Map(speakers.map((speaker) => [speaker.label, speaker.name]));
    const said = (row: Row) =>
      row.speakerLabel === null ? null : (names.get(row.speakerLabel) ?? row.speakerLabel);
    const spoken = rows.filter((row) => row.text.trim() !== "");
    const lineFrom = (position: number): Row[] => {
      const line = [spoken[position]!];
      while (
        position + line.length < spoken.length &&
        said(spoken[position + line.length]!) === said(spoken[position]!)
      ) {
        line.push(spoken[position + line.length]!);
      }
      return line;
    };
    const text = new Map(rows.map((row) => [row.index, row.text]));
    const segmentView = (row: Row, saved: boolean): RecordingTranscriptSegment => {
      const now = saved ? text.get(row.index)! : row.text;
      return {
        index: row.index,
        startMilliseconds: row.startMilliseconds,
        endMilliseconds: row.endMilliseconds,
        trackNumber: row.trackNumber,
        speakerLabel: row.speakerLabel,
        text: now,
        edited: saved && now !== row.text ? now !== row.original.trim() : row.edited,
      };
    };
    // Refused lines read as stored: nothing from this call is saved.
    const refuse = (
      refusal: TranscriptWordCorrectionRefusal,
      correction: number,
      lines: Row[][],
    ): TranscriptWordCorrectionOutcome => ({
      version: view,
      speakers,
      ok: false,
      refusal,
      correction,
      lines: lines.map((line) => line.map((row) => segmentView(row, false))),
    });

    const changed = new Set<number>();
    const shown: number[] = [];
    for (const [number, fix] of input.corrections.entries()) {
      const second = Math.floor(fix.atMilliseconds / 1_000);
      const starts = spoken.flatMap((row, position) =>
        Math.floor(row.startMilliseconds / 1_000) === second ? [position] : [],
      );
      if (starts.length === 0) {
        // The lines starting within half a minute of it, to find the right stamp.
        const near = spoken
          .flatMap((row, position) =>
            Math.abs(row.startMilliseconds - second * 1_000) <= 30_000 &&
            (position === 0 || said(spoken[position - 1]!) !== said(row))
              ? [position]
              : [],
          )
          .slice(0, 6);
        return refuse("line_not_found", number, near.map(lineFrom));
      }
      // Two lines can start in one second; a segment can be in both when one
      // speaker's segments start in it.
      const lines = starts.map(lineFrom);
      const segments = [...new Map(lines.flat().map((row) => [row.index, row])).values()];
      const found = segments.flatMap((row) =>
        occurrences(text.get(row.index)!, fix.words).map((at) => ({ row, at })),
      );
      if (found.length !== 1) {
        if (found.length > 1) return refuse("words_ambiguous", number, lines);
        const across = lines.some((line) =>
          line
            .map((row) => text.get(row.index)!.trim())
            .join(" ")
            .includes(fix.words),
        );
        return refuse(across ? "words_span_segments" : "words_not_found", number, lines);
      }
      const { row, at } = found[0]!;
      const was = text.get(row.index)!;
      const before = was.slice(0, at);
      let after = was.slice(at + fix.words.length);
      // Words taken out leave one space between their neighbours, not two.
      if (fix.correction === "" && /\s$/u.test(before)) after = after.replace(/^\s+/u, "");
      const corrected = `${before}${fix.correction}${after}`.trim();
      if (!corrected) return refuse("segment_emptied", number, lines);
      // Words corrected to themselves change nothing, nor who corrected it last.
      if (corrected !== was.trim()) {
        text.set(row.index, corrected);
        changed.add(row.index);
      }
      const line = starts[lines.findIndex((candidate) => candidate.includes(row))]!;
      if (!shown.includes(line)) shown.push(line);
    }

    let changedSegments = 0;
    for (const row of rows) {
      if (!changed.has(row.index)) continue;
      const corrected = text.get(row.index)!;
      // Corrected back to how it read before this call: nothing to write.
      if (corrected === row.text.trim()) continue;
      changedSegments += 1;
      await writeSegmentEdit(tx, version, input.subjectId, row.index, {
        // Back to what was said removes the correction.
        text: corrected === row.original.trim() ? null : corrected,
      });
    }
    return {
      version: view,
      speakers,
      ok: true,
      lines: shown.map((position) => lineFrom(position).map((row) => segmentView(row, true))),
      changedSegments,
    };
  });
}

/**
 * Make a finished version the one everyone reads. Any member who can see the
 * recording may switch it, as with re-runs.
 */
export async function setCurrentRecordingTranscriptVersion(
  db: Database,
  input: RecordingActor & { recordingId: string; versionId: string },
): Promise<RecordingTranscriptVersion> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    const version = await resolveVersion(tx, input.workspaceId, input.recordingId, input.versionId);
    if (version.state !== "complete") {
      throw new RecordingConflictError("This transcript is not finished", "transcript_not_ready");
    }
    if (version.isCurrent) return recordingTranscriptVersionView(version);
    const [previous] = await tx
      .update(schema.recordingTranscriptVersions)
      .set({ isCurrent: false })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
          eq(schema.recordingTranscriptVersions.isCurrent, true),
        ),
      )
      .returning({ id: schema.recordingTranscriptVersions.id });
    const [current] = await tx
      .update(schema.recordingTranscriptVersions)
      .set({ isCurrent: true })
      .where(eq(schema.recordingTranscriptVersions.id, version.id))
      .returning();
    if (previous) {
      await relinkNotesToVersion(
        tx,
        recording,
        { versionId: previous.id },
        await effectiveTimedLabels(tx, version.id),
      );
    }
    await tx
      .update(schema.recordings)
      .set({ updatedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    await insertEvent(tx, recording, "recording.transcript.current_changed", {
      versionId: version.id,
      versionNumber: version.versionNumber,
      providerId: version.providerId,
      model: version.model,
      previousVersionId: previous?.id ?? null,
    });
    return recordingTranscriptVersionView(current!);
  });
}
