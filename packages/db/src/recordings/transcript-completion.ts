import type { RecordingDiarization, RecordingTranscriptVersion } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import {
  type RecordingSpeakerVoice,
  consentedVoiceprints,
  rejectedVoices,
  suggestSpeakersByVoice,
} from "../recording-voices";
import type { RecordingWordTiming } from "../recordings-schema";
import {
  type RecordingActor,
  type RecordingRow,
  insertEvent,
  lockRecording,
  recordingTranscriptVersionView,
} from "./rows";
import { deletePieceResults } from "./transcript-pieces";

export type CompletedRecordingSegment = {
  startMilliseconds: number;
  endMilliseconds: number;
  trackNumber: number | null;
  speakerLabel: string | null;
  text: string;
  words?: RecordingWordTiming[] | null | undefined;
};

/** Labels that name a whole track ("track-0") mean the same speaker in every version. */
export function isTrackSpeakerLabel(label: string): boolean {
  return /^track-[0-7]$/u.test(label);
}

/** Store a version's segments, already in start order, numbered from 0. */
export async function insertTranscriptSegments(
  tx: Database,
  recording: RecordingRow,
  versionId: string,
  ordered: readonly CompletedRecordingSegment[],
): Promise<void> {
  for (let offset = 0; offset < ordered.length; offset += 500) {
    await tx.insert(schema.recordingTranscriptSegments).values(
      ordered.slice(offset, offset + 500).map((segment, index) => ({
        accountId: recording.accountId,
        workspaceId: recording.workspaceId,
        recordingId: recording.id,
        versionId,
        segmentIndex: offset + index,
        startMilliseconds: Math.max(0, Math.round(segment.startMilliseconds)),
        endMilliseconds: Math.max(
          Math.round(segment.startMilliseconds),
          Math.round(segment.endMilliseconds),
        ),
        trackNumber: segment.trackNumber,
        speakerLabel: segment.speakerLabel,
        text: segment.text,
        words: segment.words ?? null,
      })),
    );
  }
}

/**
 * A whole track's speaker that the capture itself identifies. With
 * `memberSubjectId` it is that workspace member's person in the directory,
 * added under `displayName` when they have none yet (as "It's me" does).
 */
export type TrackSpeaker = {
  label: string;
  displayName?: string | null | undefined;
  personId?: string | null | undefined;
  memberSubjectId?: string | null | undefined;
};

/**
 * A member's person in the speaker directory, added when they have none and
 * a name is known. Adding one gives no agreement to remember their voice.
 */
export async function memberPersonId(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    memberSubjectId: string;
    displayName?: string | null | undefined;
  },
): Promise<string | null> {
  const existing = async () =>
    (
      await tx
        .select({ id: schema.recordingPeople.id })
        .from(schema.recordingPeople)
        .where(
          and(
            eq(schema.recordingPeople.workspaceId, input.workspaceId),
            eq(schema.recordingPeople.memberSubjectId, input.memberSubjectId),
          ),
        )
        .limit(1)
    )[0]?.id ?? null;
  const found = await existing();
  const displayName = Array.from(input.displayName?.trim() ?? "")
    .slice(0, 200)
    .join("")
    .trim();
  if (found || !displayName) return found;
  await tx
    .insert(schema.recordingPeople)
    .values({
      id: crypto.randomUUID(),
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      displayName,
      memberSubjectId: input.memberSubjectId,
      createdBySubjectId: input.subjectId,
    })
    .onConflictDoNothing();
  return await existing();
}

type TimedLabel = {
  startMilliseconds: number;
  endMilliseconds: number;
  trackNumber: number | null;
  speakerLabel: string | null;
};

/**
 * Match a new version's diarized labels to the previous version's named
 * labels by overlapping speech on the same track. A new label takes the name
 * of the previous label it overlaps most, when that covers at least half of
 * its speech. Two new labels may map to one person (the model split them);
 * that is the same as a merge.
 */
export function matchCarriedSpeakerLabels(
  previous: readonly TimedLabel[],
  next: readonly TimedLabel[],
  namedPreviousLabels: ReadonlySet<string>,
): Map<string, string> {
  return overlapLabelMatches(next, previous, {
    source: (label) => !isTrackSpeakerLabel(label),
    target: (label) => namedPreviousLabels.has(label),
  });
}

/**
 * Which target label each source label overlaps most on the same track, when
 * that covers at least half of the source label's speech.
 */
function overlapLabelMatches(
  source: readonly TimedLabel[],
  target: readonly TimedLabel[],
  include: { source: (label: string) => boolean; target: (label: string) => boolean },
): Map<string, string> {
  const speech = new Map<string, number>();
  const overlap = new Map<string, Map<string, number>>();
  const byTrack = new Map<number, TimedLabel[]>();
  for (const segment of target) {
    if (!segment.speakerLabel || !include.target(segment.speakerLabel)) continue;
    const track = segment.trackNumber ?? -1;
    const list = byTrack.get(track) ?? [];
    list.push(segment);
    byTrack.set(track, list);
  }
  for (const list of byTrack.values()) {
    list.sort((left, right) => left.startMilliseconds - right.startMilliseconds);
  }
  const ordered = [...source].sort(
    (left, right) => left.startMilliseconds - right.startMilliseconds,
  );
  const cursor = new Map<number, number>();
  for (const segment of ordered) {
    const label = segment.speakerLabel;
    if (!label || !include.source(label)) continue;
    const length = Math.max(0, segment.endMilliseconds - segment.startMilliseconds);
    speech.set(label, (speech.get(label) ?? 0) + length);
    const track = segment.trackNumber ?? -1;
    const list = byTrack.get(track);
    if (!list) continue;
    // Target segments ending before this one starts can never overlap a
    // later segment either, since both lists are ordered by start.
    let index = cursor.get(track) ?? 0;
    while (index < list.length && list[index]!.endMilliseconds <= segment.startMilliseconds) {
      index += 1;
    }
    cursor.set(track, index);
    for (let scan = index; scan < list.length; scan += 1) {
      const candidate = list[scan]!;
      if (candidate.startMilliseconds >= segment.endMilliseconds) break;
      const shared =
        Math.min(candidate.endMilliseconds, segment.endMilliseconds) -
        Math.max(candidate.startMilliseconds, segment.startMilliseconds);
      if (shared <= 0) continue;
      const counts = overlap.get(label) ?? new Map<string, number>();
      counts.set(candidate.speakerLabel!, (counts.get(candidate.speakerLabel!) ?? 0) + shared);
      overlap.set(label, counts);
    }
  }
  const matches = new Map<string, string>();
  for (const [label, counts] of overlap) {
    let best: [string, number] | null = null;
    for (const entry of counts) {
      if (!best || entry[1] > best[1]) best = entry;
    }
    const total = speech.get(label) ?? 0;
    if (best && total > 0 && best[1] * 2 >= total) matches.set(label, best[0]);
  }
  return matches;
}

/** `[text](speaker:label)` in a meeting's Markdown notes. */
const NOTE_SPEAKER_LINK = /\[((?:\\.|[^\]\\])*)\]\(speaker:([^)\s]+)\)/gu;

/**
 * Point the speaker links in notes at other labels: a link whose label has a
 * counterpart now names it, and any other becomes its plain link text, so a
 * link never shows a voice it wasn't written about.
 */
function relinkNoteSpeakers(body: string, labels: ReadonlyMap<string, string>): string {
  return body.replace(NOTE_SPEAKER_LINK, (link, text: string, written: string) => {
    let label = written;
    try {
      label = decodeURIComponent(written);
    } catch {
      // Not percent-encoded after all; keep it as written.
    }
    const next = labels.get(label);
    if (next === undefined) return text;
    return next === label ? link : `[${text}](speaker:${encodeURIComponent(next)})`;
  });
}

/**
 * Speaker links in notes name the labels of the version shown when they were
 * written, and labels mean nothing across versions. When another version
 * becomes current, each link moves to the voice its speech became (by
 * overlapping speech, as names carry over; a capture's track label stays
 * itself), and a voice with no counterpart becomes plain text. This is a new
 * revision, so a save made against the old text is refused, but it keeps
 * who wrote the notes and when.
 */
export async function relinkNotesToVersion(
  tx: Database,
  recording: RecordingRow,
  from: { versionId: string },
  to: readonly TimedLabel[],
): Promise<void> {
  const where = and(
    eq(schema.recordingNotes.workspaceId, recording.workspaceId),
    eq(schema.recordingNotes.recordingId, recording.id),
    eq(schema.recordingNotes.kind, "notes"),
  );
  const [notes] = await tx.select().from(schema.recordingNotes).where(where);
  if (!notes || !notes.body.includes("](speaker:")) return;
  const matches = overlapLabelMatches(await effectiveTimedLabels(tx, from.versionId), to, {
    source: () => true,
    target: () => true,
  });
  for (const segment of to) {
    const label = segment.speakerLabel;
    if (label && isTrackSpeakerLabel(label)) matches.set(label, label);
  }
  const body = relinkNoteSpeakers(notes.body, matches);
  if (body === notes.body) return;
  const [saved] = await tx
    .update(schema.recordingNotes)
    .set({ body, revision: notes.revision + 1 })
    .where(and(where, eq(schema.recordingNotes.revision, notes.revision)))
    .returning();
  if (!saved) return;
  await insertEvent(tx, recording, "recording.notes.updated", {
    noteKind: "notes",
    noteRevision: saved.revision,
    sessionId: null,
  });
}

/** Segments of a version with human speaker moves applied. */
export async function effectiveTimedLabels(tx: Database, versionId: string): Promise<TimedLabel[]> {
  return await tx
    .select({
      startMilliseconds: schema.recordingTranscriptSegments.startMilliseconds,
      endMilliseconds: schema.recordingTranscriptSegments.endMilliseconds,
      trackNumber: schema.recordingTranscriptSegments.trackNumber,
      speakerLabel: sql<
        string | null
      >`coalesce(${schema.recordingSegmentEdits.speakerLabel}, ${schema.recordingTranscriptSegments.speakerLabel})`,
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
    .where(eq(schema.recordingTranscriptSegments.versionId, versionId));
}

/**
 * Store a finished transcript and make it current. Names from the previous
 * current version carry over: whole-track speakers by label, diarized
 * speakers by overlapping speech.
 */
export async function completeRecordingTranscriptVersion(
  db: Database,
  input: RecordingActor & {
    versionId: string;
    processingOwner: string;
    languages: readonly string[];
    diarized: boolean;
    diarization: RecordingDiarization;
    costUsdMicros?: number | null | undefined;
    /**
     * The Opengeni credits the version was charged, for a deployment-funded
     * model where credit billing is on. Such a version's cost does not count
     * toward allowances again (0960).
     */
    creditCostMicros?: number | null | undefined;
    audioMilliseconds: number;
    segments: readonly CompletedRecordingSegment[];
    /** Speakers the capture itself identifies, such as the microphone's owner. */
    trackSpeakers?: ReadonlyArray<TrackSpeaker>;
    /**
     * Diarized speakers' voices, passed only while the workspace recognizes
     * voices. They are kept with the version and matched against the
     * voiceprints of people who agreed to be remembered.
     */
    voices?: readonly RecordingSpeakerVoice[];
  },
): Promise<RecordingTranscriptVersion | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [version] = await tx
      .select()
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
        ),
      )
      .for("update");
    if (
      !version ||
      version.state !== "processing" ||
      version.processingOwner !== input.processingOwner
    ) {
      return null;
    }
    const recording = await lockRecording(tx, input.workspaceId, version.recordingId);
    const ordered = [...input.segments].sort(
      (left, right) =>
        left.startMilliseconds - right.startMilliseconds ||
        (left.trackNumber ?? 0) - (right.trackNumber ?? 0),
    );
    await insertTranscriptSegments(tx, recording, version.id, ordered);
    const [previous] = await tx
      .select({ id: schema.recordingTranscriptVersions.id })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, recording.id),
          eq(schema.recordingTranscriptVersions.isCurrent, true),
        ),
      );
    if (previous) {
      await tx
        .update(schema.recordingTranscriptVersions)
        .set({ isCurrent: false })
        .where(eq(schema.recordingTranscriptVersions.id, previous.id));
    }
    const [completed] = await tx
      .update(schema.recordingTranscriptVersions)
      .set({
        state: "complete",
        isCurrent: true,
        languages: [...input.languages],
        diarized: input.diarized,
        diarization: input.diarization,
        costUsdMicros:
          input.costUsdMicros === null || input.costUsdMicros === undefined
            ? null
            : Math.max(0, Math.round(input.costUsdMicros)),
        creditCostMicros:
          input.creditCostMicros === null || input.creditCostMicros === undefined
            ? null
            : Math.max(0, Math.round(input.creditCostMicros)),
        audioMilliseconds: Math.max(0, Math.round(input.audioMilliseconds)),
        segmentCount: ordered.length,
        processingOwner: null,
        processingStartedAt: null,
        errorCode: null,
        completedAt: sql`clock_timestamp()`,
      })
      .where(eq(schema.recordingTranscriptVersions.id, version.id))
      .returning();
    await deletePieceResults(tx, input.workspaceId, version.id);
    const labels = new Set(
      ordered.map((segment) => segment.speakerLabel).filter((label): label is string => !!label),
    );
    const assignments = new Map<string, typeof schema.recordingSpeakerAssignments.$inferInsert>();
    const carried = previous
      ? await tx
          .select()
          .from(schema.recordingSpeakerAssignments)
          .where(eq(schema.recordingSpeakerAssignments.versionId, previous.id))
      : [];
    // A name a person gave a whole track wins over who the capture says it is.
    const namedByPeople = new Set(
      carried
        .filter(
          (assignment) => assignment.source === "confirmed" || assignment.source === "carried_over",
        )
        .map((assignment) => assignment.speakerLabel),
    );
    for (const speaker of input.trackSpeakers ?? []) {
      if (!labels.has(speaker.label) || namedByPeople.has(speaker.label)) continue;
      const personId = speaker.memberSubjectId
        ? await memberPersonId(tx, {
            accountId: recording.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.subjectId,
            memberSubjectId: speaker.memberSubjectId,
            displayName: speaker.displayName,
          })
        : (speaker.personId ?? null);
      const displayName = personId ? null : speaker.displayName?.trim() || null;
      if (!personId && !displayName) continue;
      assignments.set(speaker.label, {
        accountId: recording.accountId,
        workspaceId: input.workspaceId,
        recordingId: recording.id,
        versionId: version.id,
        speakerLabel: speaker.label,
        personId,
        displayName,
        source: "track",
      });
    }
    if (previous) {
      const byPreviousLabel = new Map(
        carried.map((assignment) => [assignment.speakerLabel, assignment]),
      );
      for (const assignment of carried) {
        if (!isTrackSpeakerLabel(assignment.speakerLabel)) continue;
        if (!labels.has(assignment.speakerLabel)) continue;
        if (
          !namedByPeople.has(assignment.speakerLabel) &&
          assignments.has(assignment.speakerLabel)
        ) {
          continue;
        }
        assignments.set(assignment.speakerLabel, {
          accountId: recording.accountId,
          workspaceId: input.workspaceId,
          recordingId: recording.id,
          versionId: version.id,
          speakerLabel: assignment.speakerLabel,
          personId: assignment.personId,
          displayName: assignment.displayName,
          source: assignment.source === "confirmed" ? "carried_over" : assignment.source,
          assignedBySubjectId: assignment.assignedBySubjectId,
        });
      }
      // Diarized labels mean nothing across versions; match them by speech.
      const named = new Set(
        carried
          .filter(
            (assignment) =>
              !isTrackSpeakerLabel(assignment.speakerLabel) &&
              (assignment.source === "confirmed" || assignment.source === "carried_over"),
          )
          .map((assignment) => assignment.speakerLabel),
      );
      if (named.size > 0) {
        const matches = matchCarriedSpeakerLabels(
          await effectiveTimedLabels(tx, previous.id),
          ordered,
          named,
        );
        for (const [label, previousLabel] of matches) {
          if (assignments.has(label)) continue;
          const assignment = byPreviousLabel.get(previousLabel)!;
          assignments.set(label, {
            accountId: recording.accountId,
            workspaceId: input.workspaceId,
            recordingId: recording.id,
            versionId: version.id,
            speakerLabel: label,
            personId: assignment.personId,
            displayName: assignment.displayName,
            source: "carried_over",
            assignedBySubjectId: assignment.assignedBySubjectId,
          });
        }
      }
    }
    const voices = (input.voices ?? []).filter((voice) => labels.has(voice.label));
    if (voices.length > 0) {
      await tx.insert(schema.recordingSpeakerVoices).values(
        voices.map((voice) => ({
          accountId: recording.accountId,
          workspaceId: input.workspaceId,
          recordingId: recording.id,
          versionId: version.id,
          speakerLabel: voice.label,
          channel: voice.channel,
          model: voice.model,
          embedding: [...voice.embedding],
          speechMilliseconds: Math.max(0, Math.round(voice.speechMilliseconds)),
        })),
      );
      const suggestions = suggestSpeakersByVoice({
        voices,
        known: await consentedVoiceprints(tx, input.workspaceId),
        rejected: await rejectedVoices(tx, input.workspaceId, recording.id),
        namedLabels: new Set(assignments.keys()),
        namedPeople: new Set(
          [...assignments.values()]
            .map((assignment) => assignment.personId)
            .filter((personId): personId is string => !!personId),
        ),
      });
      for (const [label, suggestion] of suggestions) {
        assignments.set(label, {
          accountId: recording.accountId,
          workspaceId: input.workspaceId,
          recordingId: recording.id,
          versionId: version.id,
          speakerLabel: label,
          personId: suggestion.personId,
          displayName: null,
          source: "suggested",
          confidence: suggestion.confidence,
        });
      }
    }
    if (assignments.size > 0) {
      await tx.insert(schema.recordingSpeakerAssignments).values([...assignments.values()]);
    }
    if (previous) await relinkNotesToVersion(tx, recording, { versionId: previous.id }, ordered);
    // The live preview has done its job once a transcript is ready.
    await tx
      .delete(schema.recordingLiveSegments)
      .where(
        and(
          eq(schema.recordingLiveSegments.workspaceId, input.workspaceId),
          eq(schema.recordingLiveSegments.recordingId, recording.id),
        ),
      );
    const [ready] = await tx
      .update(schema.recordings)
      .set({
        state: "ready",
        durationMilliseconds:
          recording.durationMilliseconds > 0
            ? recording.durationMilliseconds
            : Math.max(0, Math.round(input.audioMilliseconds)),
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, recording.id),
        ),
      )
      .returning();
    await insertEvent(tx, ready!, "recording.transcript.ready", {
      versionId: version.id,
      versionNumber: version.versionNumber,
      providerId: version.providerId,
      model: version.model,
      segmentCount: ordered.length,
      languages: [...input.languages],
      previousVersionId: previous?.id ?? null,
    });
    return recordingTranscriptVersionView(completed!);
  });
}
