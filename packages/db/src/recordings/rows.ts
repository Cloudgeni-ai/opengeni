import type {
  Recording,
  RecordingEventData,
  RecordingTitleSource,
  RecordingTrack,
  RecordingTranscriptVersion,
  RecordingTranscriptionOptions,
  RecordingVisibility,
} from "@opengeni/contracts";
import { and, desc, eq, inArray } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { RecordingNotFoundError } from "./errors";

export type RecordingRow = typeof schema.recordings.$inferSelect;

export type TrackRow = typeof schema.recordingTracks.$inferSelect;

type ChunkRow = typeof schema.recordingChunks.$inferSelect;

export type VersionRow = typeof schema.recordingTranscriptVersions.$inferSelect;

export type RecordingChunk = ChunkRow;

/** Who is acting: every call runs under row-level security as this subject. */
export type RecordingActor = {
  workspaceId: string;
  subjectId: string;
  /** Acting with a credential limited to selected workspaces: what they change is marked so. */
  limitedCredential?: boolean | undefined;
};

export const toVisibility = (value: RecordingVisibility): RecordingRow["visibility"] =>
  value === "workspace" ? "workspace_shared" : "user_private";

export const fromVisibility = (value: RecordingRow["visibility"]): RecordingVisibility =>
  value === "workspace_shared" ? "workspace" : "private";

function trackView(row: TrackRow): RecordingTrack {
  return {
    trackNumber: row.trackNumber,
    kind: row.kind,
    source: row.source,
    mimeType: row.mimeType,
    chunkCount: row.chunkCount,
    totalBytes: Number(row.totalBytes),
    durationMilliseconds: row.durationMilliseconds,
    unrecorded: row.unrecorded ?? [],
    playable: row.preparedObjectKey !== null,
    video:
      row.videoWidth !== null && row.videoHeight !== null && row.videoFrameCount !== null
        ? { width: row.videoWidth, height: row.videoHeight, frameCount: row.videoFrameCount }
        : null,
    live:
      row.liveProviderId !== null && row.liveModel !== null
        ? {
            providerId: row.liveProviderId,
            model: row.liveModel,
            streamedMilliseconds: row.liveStreamedMilliseconds,
            costUsd:
              row.liveCostUsdMicros === null ? null : Number(row.liveCostUsdMicros) / 1_000_000,
          }
        : null,
  };
}

export function recordingTranscriptVersionView(row: VersionRow): RecordingTranscriptVersion {
  return {
    id: row.id,
    recordingId: row.recordingId,
    versionNumber: row.versionNumber,
    providerId: row.providerId,
    model: row.model,
    options: row.options as RecordingTranscriptionOptions,
    state: row.state,
    isCurrent: row.isCurrent,
    languages: row.languages,
    diarized: row.diarized,
    diarization: row.diarization,
    audioMilliseconds: row.audioMilliseconds,
    segmentCount: row.segmentCount,
    costUsd: row.costUsdMicros === null ? null : Number(row.costUsdMicros) / 1_000_000,
    requestedBySubjectId: row.requestedBySubjectId,
    errorCode: row.errorCode,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

function recordingView(
  row: RecordingRow,
  tracks: readonly TrackRow[],
  transcript: VersionRow | null,
  sharedWorkspaceId: string | null,
): Recording {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ownerSubjectId: row.ownerSubjectId,
    visibility: fromVisibility(row.visibility),
    reachWorkspaceIds: row.reachWorkspaceIds ?? null,
    sharedWorkspaceId: row.visibility === "workspace_shared" ? sharedWorkspaceId : null,
    title: row.title,
    titleSource: row.titleSource,
    purpose: row.purpose,
    errorCode: row.errorCode,
    // Reads never return a recording being deleted; keep the type honest.
    state: row.state === "deleting" ? "failed" : row.state,
    startedAt: row.startedAt.toISOString(),
    captureEndedAt: row.captureEndedAt?.toISOString() ?? null,
    durationMilliseconds: row.durationMilliseconds,
    externalRef: row.externalRef,
    metadata: row.metadata,
    audioDeletedAt: row.audioDeletedAt?.toISOString() ?? null,
    transcription: row.transcription as RecordingTranscriptionOptions,
    tracks: tracks
      .filter((track) => track.recordingId === row.id)
      .sort((left, right) => left.trackNumber - right.trackNumber)
      .map(trackView),
    transcript: transcript ? recordingTranscriptVersionView(transcript) : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function defaultTitle(startedAt: Date): string {
  return `Recording ${startedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** How good each title source is: a title is replaced only by a better one. */
const TITLE_SOURCE_RANK: Record<RecordingTitleSource, number> = {
  default: 0,
  app: 1,
  conversation: 2,
  calendar: 3,
  person: 4,
};

/** Whether a title from `next` may replace one from `current`. */
export function recordingTitleSourceOutranks(
  next: RecordingTitleSource,
  current: RecordingTitleSource,
): boolean {
  return TITLE_SOURCE_RANK[next] > TITLE_SOURCE_RANK[current];
}

/**
 * Whether a person or a calendar event named the meeting. The default title,
 * an app's and the conversation's are guesses that a better name replaces, and
 * so is a title whose source isn't known.
 */
export function recordingTitleSourceIsChosen(source: RecordingTitleSource | undefined): boolean {
  return source !== undefined && TITLE_SOURCE_RANK[source] >= TITLE_SOURCE_RANK.calendar;
}

/**
 * A `to_tsquery('simple', …)` source that finds every word of `text` as a word
 * prefix, so search finds "onboarding" while someone is still typing "onboard".
 * Words are split as the simple parser splits them. Null when `text` has no
 * letters or digits.
 */
export function transcriptSearchQuery(text: string): string | null {
  const words = text
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.slice(0, 16);
  if (!words || words.length === 0) return null;
  return words.map((word) => `'${word}':*`).join(" & ");
}

/**
 * Mark a recording this transaction locked as made or changed with a
 * credential limited to selected workspaces, when the caller has one. Its
 * later events carry the mark, also those a worker writes, so the work they
 * start keeps that limit. A mark is never cleared.
 */
export async function keepRecordingLimit(
  tx: Database,
  actor: RecordingActor,
  row: RecordingRow,
): Promise<RecordingRow> {
  if (!actor.limitedCredential || row.limitedCredential) return row;
  await tx
    .update(schema.recordings)
    .set({ limitedCredential: true })
    .where(
      and(eq(schema.recordings.workspaceId, row.workspaceId), eq(schema.recordings.id, row.id)),
    );
  return { ...row, limitedCredential: true };
}

/** Lock a recording to change it. */
export async function lockRecording(
  tx: Database,
  actor: RecordingActor,
  recordingId: string,
): Promise<RecordingRow> {
  const [row] = await tx
    .select()
    .from(schema.recordings)
    .where(
      and(
        eq(schema.recordings.workspaceId, actor.workspaceId),
        eq(schema.recordings.id, recordingId),
      ),
    )
    .for("update");
  // A recording being deleted is gone for every caller but its deletion.
  if (!row || row.state === "deleting") throw new RecordingNotFoundError();
  return await keepRecordingLimit(tx, actor, row);
}

export async function loadViews(
  tx: Database,
  workspaceId: string,
  rows: readonly RecordingRow[],
): Promise<Recording[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const [tracks, versions, shares] = await Promise.all([
    tx
      .select()
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, workspaceId),
          inArray(schema.recordingTracks.recordingId, ids),
        ),
      ),
    tx
      .selectDistinctOn([schema.recordingTranscriptVersions.recordingId])
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, workspaceId),
          inArray(schema.recordingTranscriptVersions.recordingId, ids),
        ),
      )
      .orderBy(
        schema.recordingTranscriptVersions.recordingId,
        desc(schema.recordingTranscriptVersions.isCurrent),
        desc(schema.recordingTranscriptVersions.versionNumber),
      ),
    tx
      .select({
        recordingId: schema.recordingShares.recordingId,
        workspaceId: schema.recordingShares.workspaceId,
      })
      .from(schema.recordingShares)
      .where(
        and(
          eq(schema.recordingShares.recordingWorkspaceId, workspaceId),
          inArray(schema.recordingShares.recordingId, ids),
        ),
      ),
  ]);
  const transcriptFor = new Map(versions.map((version) => [version.recordingId, version]));
  const sharedWith = new Map(shares.map((share) => [share.recordingId, share.workspaceId]));
  return rows.map((row) =>
    recordingView(row, tracks, transcriptFor.get(row.id) ?? null, sharedWith.get(row.id) ?? null),
  );
}

/** What one recording event adds to the data every event carries; see RecordingEventData. */
type RecordingEventDetails = Partial<
  Omit<
    RecordingEventData,
    "recordingId" | "ownerSubjectId" | "visibility" | "externalRef" | "purpose" | "state"
  >
>;

export async function insertEvent(
  tx: Database,
  recording: RecordingRow,
  type: (typeof schema.recordingEventTypeValues)[number],
  data: RecordingEventDetails,
): Promise<void> {
  // A dictation is private typing and a call recording the caller's own
  // record of a call, not meetings: nothing outside their owner hears of them.
  if (recording.purpose === "dictation" || recording.purpose === "call") return;
  await tx.insert(schema.recordingEvents).values({
    accountId: recording.accountId,
    workspaceId: recording.workspaceId,
    recordingId: recording.id,
    ownerSubjectId: recording.ownerSubjectId,
    visibility: recording.visibility,
    limitedCredential: recording.limitedCredential,
    type,
    // Webhooks deliver `data` as is: ids and states, never titles or text.
    data: {
      recordingId: recording.id,
      ownerSubjectId: recording.ownerSubjectId,
      visibility: fromVisibility(recording.visibility),
      externalRef: recording.externalRef,
      purpose: recording.purpose,
      state: recording.state,
      ...data,
    } satisfies RecordingEventData,
  });
}
