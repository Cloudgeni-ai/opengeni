import {
  CALL_RECORDING_AUDIO_TRACK,
  CALL_RECORDING_FRAME_MIME_TYPE,
  CALL_RECORDING_FRAMES_TRACK,
  CALL_RECORDING_MAX_FRAME_BYTES,
  defaultRecordingSpeakerName,
  RECORDING_IMPORT_MODEL,
  RECORDING_IMPORT_PROVIDER_ID,
  RECORDING_NOTE_MAX_BYTES,
  recordingMicrophoneIsOwner,
  recordingImportedSpeakerLabel,
  recordingTranscriptImported,
  type ImportedRecordingTranscriptSegment,
  type Recording,
  type RecordingDiarization,
  type RecordingEventData,
  type CreateRecordingImageRequest,
  type RecordingImage,
  type RecordingImageContext,
  type RecordingPerson,
  type RecordingNote,
  type RecordingNoteKind,
  type RecordingNotesSummary,
  type RecordingSpeaker,
  type RecordingTrack,
  type RecordingTranscriptionOptions,
  type RecordingTranscriptPage,
  type RecordingTranscriptSegment,
  type RecordingTranscriptVersion,
  type RecordingUnrecordedStretch,
  type RecordingPurpose,
  type RecordingTitleSource,
  type RecordingVisibility,
  type Permission,
} from "@opengeni/contracts";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { rawRows, withWorkspaceSubjectRls, type Database } from "./database";
import { nestedPostgresSqlState } from "./persistence-errors";
import { managedPersonalWorkspacePermissions } from "./personal-workspace-permissions";
import { namedSubjectPersonalWorkspaceId } from "./slack-routing-personal-workspace";
import { joinedWorkspaceIsNotPersonal } from "./personal-workspace-membership";
import { normalizeWorkspaceMembershipPermissions } from "./workspace-membership-permissions";
import * as schema from "./schema";
import type { RecordingNameHints, RecordingWordTiming } from "./recordings-schema";
import { CreditDebitAttribution } from "./credit-debit-attribution";
import {
  consentedVoiceprints,
  forgetPersonVoice,
  learnConfirmedVoices,
  rejectedVoices,
  rejectVoiceSuggestion,
  releaseRecordingVoices,
  suggestSpeakersByVoice,
  syncSpeakerVoice,
  type RecordingSpeakerVoice,
} from "./recording-voices";

type RecordingRow = typeof schema.recordings.$inferSelect;
type TrackRow = typeof schema.recordingTracks.$inferSelect;
type ChunkRow = typeof schema.recordingChunks.$inferSelect;
type VersionRow = typeof schema.recordingTranscriptVersions.$inferSelect;
type PersonRow = typeof schema.recordingPeople.$inferSelect;

export type RecordingChunk = ChunkRow;

/** Who is acting: every call runs under row-level security as this subject. */
export type RecordingActor = { workspaceId: string; subjectId: string };

export class RecordingNotFoundError extends Error {
  readonly name = "RecordingNotFoundError";
  constructor(message = "Recording not found") {
    super(message);
  }
}

/** The request conflicts with what is stored (a reused id, different chunk bytes). */
export class RecordingConflictError extends Error {
  readonly name = "RecordingConflictError";
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** Only the person who recorded may do this. */
export class RecordingForbiddenError extends Error {
  readonly name = "RecordingForbiddenError";
  constructor(message = "Only the person who recorded this can do that") {
    super(message);
  }
}

const toVisibility = (value: RecordingVisibility): RecordingRow["visibility"] =>
  value === "workspace" ? "workspace_shared" : "user_private";
const fromVisibility = (value: RecordingRow["visibility"]): RecordingVisibility =>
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

function personView(row: PersonRow, learned?: { updatedAt: Date } | null): RecordingPerson {
  return {
    id: row.id,
    displayName: row.displayName,
    memberSubjectId: row.memberSubjectId,
    email: row.email,
    externalRef: row.externalRef,
    createdAt: row.createdAt.toISOString(),
    voice:
      row.voiceConsent && row.voiceConsentedAt
        ? {
            consent: row.voiceConsent,
            consentedAt: row.voiceConsentedAt.toISOString(),
            learned: Boolean(learned),
            updatedAt: learned ? learned.updatedAt.toISOString() : null,
          }
        : null,
  };
}

/** When each person's voiceprint last changed, for people who have one. */
async function voiceprintUpdates(
  tx: Database,
  workspaceId: string,
  personIds: readonly string[],
): Promise<Map<string, { updatedAt: Date }>> {
  if (personIds.length === 0) return new Map();
  const rows = await tx
    .select({
      personId: schema.recordingVoiceprints.personId,
      updatedAt: sql<Date>`max(${schema.recordingVoiceprints.updatedAt})`.mapWith(
        (value: string | Date) => new Date(value),
      ),
    })
    .from(schema.recordingVoiceprints)
    .where(
      and(
        eq(schema.recordingVoiceprints.workspaceId, workspaceId),
        inArray(schema.recordingVoiceprints.personId, [...personIds]),
      ),
    )
    .groupBy(schema.recordingVoiceprints.personId);
  return new Map(rows.map((row) => [row.personId, { updatedAt: row.updatedAt }]));
}

function defaultTitle(startedAt: Date): string {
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
function transcriptSearchQuery(text: string): string | null {
  const words = text
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.slice(0, 16);
  if (!words || words.length === 0) return null;
  return words.map((word) => `'${word}':*`).join(" & ");
}

async function lockRecording(
  tx: Database,
  workspaceId: string,
  recordingId: string,
): Promise<RecordingRow> {
  const [row] = await tx
    .select()
    .from(schema.recordings)
    .where(
      and(eq(schema.recordings.workspaceId, workspaceId), eq(schema.recordings.id, recordingId)),
    )
    .for("update");
  // A recording being deleted is gone for every caller but its deletion.
  if (!row || row.state === "deleting") throw new RecordingNotFoundError();
  return row;
}

async function loadViews(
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

async function insertEvent(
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

export type CreateRecordingInput = RecordingActor & {
  accountId: string;
  recordingId: string;
  /** meeting unless given; browser recordings have their own constructor. */
  purpose?: "meeting" | "dictation" | undefined;
  /** Without one the recording is named after when it starts. */
  title?: string | undefined;
  /** Where `title` came from; `person` unless given. Ignored without a title. */
  titleSource?: "person" | "calendar" | "app" | undefined;
  visibility?: RecordingVisibility | undefined;
  startedAt?: Date | undefined;
  externalRef?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  /** What the recorder said about the meeting, for naming it once it ends. */
  nameHints?: RecordingNameHints | undefined;
  tracks: ReadonlyArray<{
    trackNumber: number;
    source: TrackRow["source"];
    mimeType: string;
  }>;
  transcription?: RecordingTranscriptionOptions | undefined;
  /**
   * The owner's name. With computer or tab audio beside the microphone, the
   * microphone is the owner, so they are added to the speaker directory (if
   * not there yet) for everyone following the live preview to see who it is.
   */
  ownerName?: string | null | undefined;
};

/** Create a recording in `capturing`. Creating the same id again returns it unchanged. */
export async function createRecording(
  db: Database,
  input: CreateRecordingInput,
): Promise<{ recording: Recording; created: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const startedAt = input.startedAt ?? new Date();
    const inserted = await tx
      .insert(schema.recordings)
      .values({
        id: input.recordingId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        ownerSubjectId: input.subjectId,
        purpose: input.purpose ?? "meeting",
        // A dictation is only ever its owner's.
        visibility: toVisibility(
          input.purpose === "dictation" ? "private" : (input.visibility ?? "private"),
        ),
        title: input.title ?? defaultTitle(startedAt),
        titleSource: input.title === undefined ? "default" : (input.titleSource ?? "person"),
        startedAt,
        externalRef: input.externalRef ?? null,
        metadata: input.metadata ?? {},
        // Empty when the recorder said nothing; null only for recordings
        // created before hints were kept, or not through the API's create.
        nameHints: input.nameHints ?? null,
        transcription: input.transcription ?? {},
      })
      .onConflictDoNothing({ target: schema.recordings.id })
      .returning();
    const created = inserted.length > 0;
    if (created) {
      await tx.insert(schema.recordingTracks).values(
        input.tracks.map((track) => ({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          trackNumber: track.trackNumber,
          source: track.source,
          mimeType: track.mimeType,
        })),
      );
      await insertEvent(tx, inserted[0]!, "recording.started", {
        startedAt: startedAt.toISOString(),
        trackCount: input.tracks.length,
      });
      if (recordingMicrophoneIsOwner(input.tracks)) {
        await memberPersonId(tx, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
          memberSubjectId: input.subjectId,
          displayName: input.ownerName,
        });
      }
    }
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    // A reused id that belongs to another workspace or person is invisible here.
    if (!row || row.ownerSubjectId !== input.subjectId || row.state === "deleting") {
      throw new RecordingConflictError("This recording id is already used", "recording_id_taken");
    }
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    return { recording: recording!, created };
  });
}

export async function getRecording(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<Recording> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
          ne(schema.recordings.state, "deleting"),
        ),
      );
    if (!row) throw new RecordingNotFoundError();
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    return recording!;
  });
}

export type ListRecordingsInput = RecordingActor & {
  /** Words to find in titles and current transcripts. */
  query?: string | undefined;
  /**
   * A speaker named in the current transcript: a people-directory id, or part
   * of a name. Names only suggested from a voice don't count.
   */
  person?: string | undefined;
  /** Only recordings started at or after this instant. */
  startedFrom?: Date | undefined;
  /** Only recordings started before this instant. */
  startedTo?: Date | undefined;
  externalRef?: string | undefined;
  /** Meetings unless asked otherwise: browser recordings stay out of meeting lists. */
  purpose?: RecordingPurpose | undefined;
  /**
   * Only the caller's own Only me recordings: what the person's list in
   * another workspace shows of this one. Never anyone else's, nor shared ones.
   */
  ownPrivateOnly?: boolean | undefined;
  /**
   * With `ownPrivateOnly`: only the Only me meetings that work in this other
   * workspace, the one the person is looking from. Such a meeting works in
   * the workspace that stores it, in its owner's Personal workspace, and in
   * the workspaces on its reach list (all of them when the list is null).
   * Null when looking from the owner's Personal workspace, where all of them
   * work.
   */
  reachingWorkspaceId?: string | null | undefined;
  /**
   * Only the meetings of this workspace shared with that other workspace
   * (`workspaceId`) by one of `sharedBy`, the owners still in it: what that
   * workspace lists of this one.
   */
  sharedWith?: { workspaceId: string; sharedBy: readonly string[] } | undefined;
  /** Only recordings started before this instant (the previous page's last `startedAt`). */
  before?: { startedAt: Date; id: string } | undefined;
  limit?: number | undefined;
};

/** Newest first. Private recordings appear only to the person who recorded them. */
export async function listRecordings(
  db: Database,
  input: ListRecordingsInput,
): Promise<{ recordings: Recording[]; nextBefore: { startedAt: string; id: string } | null }> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const conditions = [
      eq(schema.recordings.workspaceId, input.workspaceId),
      ne(schema.recordings.state, "deleting"),
      eq(schema.recordings.purpose, input.purpose ?? "meeting"),
    ];
    // A dictation taken into a chat is used: its text went into a message
    // there, so no composer offers it again.
    if (input.purpose === "dictation") conditions.push(isNull(schema.recordings.sessionId));
    if (input.externalRef) conditions.push(eq(schema.recordings.externalRef, input.externalRef));
    if (input.ownPrivateOnly) {
      conditions.push(
        eq(schema.recordings.ownerSubjectId, input.subjectId),
        eq(schema.recordings.visibility, "user_private"),
      );
      if (input.reachingWorkspaceId) conditions.push(reaches(input.reachingWorkspaceId));
    }
    if (input.sharedWith) {
      conditions.push(
        eq(schema.recordings.visibility, "workspace_shared"),
        inArray(schema.recordings.ownerSubjectId, [...input.sharedWith.sharedBy]),
        sql`EXISTS (
          SELECT 1 FROM recording_shares share
          WHERE share.recording_workspace_id = ${schema.recordings.workspaceId}
            AND share.recording_id = ${schema.recordings.id}
            AND share.workspace_id = ${input.sharedWith.workspaceId}::uuid
            AND share.shared_by_subject_id = ${schema.recordings.ownerSubjectId}
        )`,
      );
    }
    if (input.startedFrom) conditions.push(gte(schema.recordings.startedAt, input.startedFrom));
    if (input.startedTo) conditions.push(lt(schema.recordings.startedAt, input.startedTo));
    if (input.before) {
      conditions.push(
        or(
          lt(schema.recordings.startedAt, input.before.startedAt),
          and(
            eq(schema.recordings.startedAt, input.before.startedAt),
            lt(schema.recordings.id, input.before.id),
          ),
        )!,
      );
    }
    const query = input.query?.trim();
    if (query) {
      const pattern = likePattern(query);
      const words = transcriptSearchQuery(query);
      conditions.push(
        words === null
          ? sql`${schema.recordings.title} ILIKE ${pattern}`
          : or(
              sql`${schema.recordings.title} ILIKE ${pattern}`,
              // A corrected segment is found by its corrected words, not the original ones.
              sql`EXISTS (
                SELECT 1 FROM recording_transcript_segments segment
                JOIN recording_transcript_versions version
                  ON version.id = segment.version_id AND version.is_current
                LEFT JOIN recording_segment_edits edit
                  ON edit.version_id = segment.version_id
                  AND edit.segment_index = segment.segment_index
                WHERE segment.workspace_id = ${schema.recordings.workspaceId}
                  AND segment.recording_id = ${schema.recordings.id}
                  AND (
                    (edit.text IS NULL AND segment.search @@ to_tsquery('simple', ${words}))
                    OR to_tsvector('simple', coalesce(edit.text, '')) @@ to_tsquery('simple', ${words})
                  )
              )`,
            )!,
      );
    }
    const person = input.person?.trim();
    if (person) {
      const personId = UUID.test(person) ? person.toLowerCase() : null;
      conditions.push(sql`EXISTS (
        SELECT 1 FROM recording_speaker_assignments assignment
        JOIN recording_transcript_versions version
          ON version.id = assignment.version_id AND version.is_current
        LEFT JOIN recording_people person
          ON person.workspace_id = assignment.workspace_id AND person.id = assignment.person_id
        WHERE assignment.workspace_id = ${schema.recordings.workspaceId}
          AND assignment.recording_id = ${schema.recordings.id}
          AND assignment.source <> 'suggested'
          AND (
            ${personId}::uuid IS NOT NULL AND assignment.person_id = ${personId}::uuid
            OR coalesce(person.display_name, assignment.display_name) ILIKE ${likePattern(person)}
          )
      )`);
    }
    const rows = await tx
      .select()
      .from(schema.recordings)
      .where(and(...conditions))
      .orderBy(desc(schema.recordings.startedAt), desc(schema.recordings.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      recordings: await loadViews(tx, input.workspaceId, page),
      nextBefore:
        rows.length > limit && last
          ? { startedAt: last.startedAt.toISOString(), id: last.id }
          : null,
    };
  });
}

/**
 * The other workspaces of this organization that may store the person's own
 * Only me meetings: those they are a member of, with their membership's
 * permissions, and their Personal workspace. Within an organization those
 * meetings are the person's, so every workspace of it they belong to shows
 * them, until they leave the storing workspace or the organization. Only a
 * signed-in person's (a `user:` subject), never another organization's
 * workspaces. Callers still check the person's live access to each.
 */
export async function ownRecordingWorkspaces(
  db: Database,
  input: RecordingActor & { accountId: string },
): Promise<OwnRecordingWorkspace[]> {
  if (!input.subjectId.startsWith("user:") || !input.accountId) return [];
  const [memberships, personalId] = await Promise.all([
    db
      .select({
        id: schema.workspaces.id,
        name: schema.workspaces.name,
        permissions: schema.workspaceMemberships.permissions,
      })
      .from(schema.workspaceMemberships)
      .innerJoin(
        schema.workspaces,
        eq(schema.workspaceMemberships.workspaceId, schema.workspaces.id),
      )
      .where(
        and(
          eq(schema.workspaceMemberships.subjectId, input.subjectId),
          eq(schema.workspaceMemberships.accountId, input.accountId),
          eq(schema.workspaces.accountId, input.accountId),
          ne(schema.workspaces.id, input.workspaceId),
          joinedWorkspaceIsNotPersonal(),
        ),
      )
      .orderBy(asc(schema.workspaces.createdAt))
      .limit(100),
    namedSubjectPersonalWorkspaceId(db, {
      accountId: input.accountId,
      subjectId: input.subjectId,
    }),
  ]);
  const found: OwnRecordingWorkspace[] = memberships.map((row) => ({
    id: row.id,
    name: row.name,
    permissions: normalizeWorkspaceMembershipPermissions(row.permissions),
    ...(row.id === personalId ? { personal: true } : {}),
  }));
  if (
    personalId &&
    personalId !== input.workspaceId &&
    !found.some((workspace) => workspace.id === personalId)
  ) {
    const [personal] = await db
      .select({ id: schema.workspaces.id, name: schema.workspaces.name })
      .from(schema.workspaces)
      .where(
        and(eq(schema.workspaces.id, personalId), eq(schema.workspaces.accountId, input.accountId)),
      )
      .limit(1);
    if (personal) {
      found.push({ ...personal, permissions: managedPersonalWorkspacePermissions, personal: true });
    }
  }
  return found;
}

export type OwnRecordingWorkspace = {
  id: string;
  name: string;
  permissions: Permission[];
  /** The person's own Personal workspace, where all their Only me meetings work. */
  personal?: true;
};

/**
 * Which workspace the person's Only me meetings from their other workspaces
 * must reach to show in this one: this workspace, or null when it is their
 * own Personal workspace, where all of them work (docs/design/
 * ownership-and-reach.md: an Only me thing works where its owner turned it
 * on, always in their Personal workspace).
 */
export async function ownMeetingsReaching(
  db: Database,
  input: RecordingActor & { accountId: string },
): Promise<string | null> {
  if (!input.subjectId.startsWith("user:") || !input.accountId) return input.workspaceId;
  const personalId = await namedSubjectPersonalWorkspaceId(db, {
    accountId: input.accountId,
    subjectId: input.subjectId,
  });
  return personalId === input.workspaceId ? null : input.workspaceId;
}

/** An Only me meeting works in this other workspace: listed, or all of them (null). */
function reaches(workspaceId: string) {
  return or(
    isNull(schema.recordings.reachWorkspaceIds),
    sql`${workspaceId}::uuid = ANY(${schema.recordings.reachWorkspaceIds})`,
  )!;
}

/** Whether this workspace has the recording and the person may see it. */
export async function recordingVisible(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({ id: schema.recordings.id })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .limit(1);
    return Boolean(row);
  });
}

/**
 * Which of these workspaces stores the person's own Only me meeting with this
 * id, so it opens in place elsewhere in the organization; null when none does
 * (not theirs, shared, a dictation, being deleted, in another workspace, or
 * not turned on where they look from: `reachingWorkspaceId`, null in their
 * Personal workspace). Each workspace is read as the person, under its
 * row-level security.
 */
export async function ownRecordingHome(
  db: Database,
  input: {
    subjectId: string;
    recordingId: string;
    workspaces: readonly OwnRecordingWorkspace[];
    reachingWorkspaceId: string | null;
  },
): Promise<OwnRecordingWorkspace | null> {
  for (let start = 0; start < input.workspaces.length; start += OWN_ELSEWHERE_CONCURRENCY) {
    const found = await Promise.all(
      input.workspaces.slice(start, start + OWN_ELSEWHERE_CONCURRENCY).map(
        async (workspace) =>
          await withWorkspaceSubjectRls(db, workspace.id, input.subjectId, async (tx) => {
            const [row] = await tx
              .select({ id: schema.recordings.id })
              .from(schema.recordings)
              .where(
                and(
                  eq(schema.recordings.workspaceId, workspace.id),
                  eq(schema.recordings.id, input.recordingId),
                  eq(schema.recordings.ownerSubjectId, input.subjectId),
                  eq(schema.recordings.visibility, "user_private"),
                  eq(schema.recordings.purpose, "meeting"),
                  ne(schema.recordings.state, "deleting"),
                  ...(input.reachingWorkspaceId ? [reaches(input.reachingWorkspaceId)] : []),
                ),
              )
              .limit(1);
            return row ? workspace : null;
          }),
      ),
    );
    const home = found.find((workspace) => workspace !== null);
    if (home) return home;
  }
  return null;
}

/** How many other workspaces are read at once for one request. */
const OWN_ELSEWHERE_CONCURRENCY = 8;

/** At most this many owners' Personal workspaces are read for one workspace's shared meetings. */
const SHARED_SOURCES_MAX = 200;

/** The share is still good: whoever shared it is still a member of the workspace it is shared with. */
function sharerStillMember() {
  return sql`EXISTS (
    SELECT 1 FROM workspace_memberships membership
    WHERE membership.workspace_id = ${schema.recordingShares.workspaceId}
      AND membership.account_id = ${schema.recordingShares.accountId}
      AND membership.subject_id = ${schema.recordingShares.sharedBySubjectId}
  )`;
}

/**
 * Where the meetings shared with this workspace from other workspaces are
 * stored, and by whom: each owner's Personal workspace, with the owners still
 * members of this one. Read in this workspace, as the person.
 */
export async function meetingsSharedWith(
  db: Database,
  input: RecordingActor,
): Promise<Array<{ workspaceId: string; sharedBy: string[] }>> {
  const rows = await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) =>
    tx
      .selectDistinct({
        workspaceId: schema.recordingShares.recordingWorkspaceId,
        sharedBy: schema.recordingShares.sharedBySubjectId,
      })
      .from(schema.recordingShares)
      .where(and(eq(schema.recordingShares.workspaceId, input.workspaceId), sharerStillMember()))
      .orderBy(
        asc(schema.recordingShares.recordingWorkspaceId),
        asc(schema.recordingShares.sharedBySubjectId),
      )
      .limit(SHARED_SOURCES_MAX),
  );
  const sources = new Map<string, string[]>();
  for (const row of rows) {
    const group = sources.get(row.workspaceId);
    if (group) group.push(row.sharedBy);
    else sources.set(row.workspaceId, [row.sharedBy]);
  }
  return [...sources].map(([workspaceId, sharedBy]) => ({ workspaceId, sharedBy }));
}

/**
 * The workspace storing a meeting shared with this one, and its owner; null
 * when it isn't shared here, or its owner has left this workspace. Whether
 * it is still shared and still there is then read where it is stored.
 */
export async function sharedRecordingHome(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<{ workspaceId: string; ownerSubjectId: string } | null> {
  const [row] = await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) =>
    tx
      .select({
        workspaceId: schema.recordingShares.recordingWorkspaceId,
        ownerSubjectId: schema.recordingShares.sharedBySubjectId,
      })
      .from(schema.recordingShares)
      .where(
        and(
          eq(schema.recordingShares.recordingId, input.recordingId),
          eq(schema.recordingShares.workspaceId, input.workspaceId),
          sharerStillMember(),
        ),
      )
      .limit(1),
  );
  return row ?? null;
}

/**
 * The meetings this workspace lists for the person: its own, plus the
 * person's own Only me meetings stored in `elsewhere`, the other workspaces of
 * the same organization the caller checked they may read now, that work in
 * this one (`reachingWorkspaceId`, from `ownMeetingsReaching`), newest first
 * across them, and the meetings shared with this one from their owners'
 * Personal workspaces. `sourceWorkspaces` names the other workspaces the
 * page's own Only me meetings come from.
 */
export async function listRecordingsWithOwnElsewhere(
  db: Database,
  input: Omit<ListRecordingsInput, "reachingWorkspaceId"> & {
    elsewhere: readonly { id: string; name: string }[];
    reachingWorkspaceId: string | null;
  },
): Promise<{
  recordings: Recording[];
  nextBefore: { startedAt: string; id: string } | null;
  sourceWorkspaces: Map<string, string>;
}> {
  const { elsewhere: candidates, reachingWorkspaceId, ...request } = input;
  const limit = Math.min(Math.max(request.limit ?? 50, 1), 200);
  const meetings = (request.purpose ?? "meeting") === "meeting" && !request.ownPrivateOnly;
  // A product's reference names something of this workspace's.
  const elsewhere =
    meetings && !request.externalRef && request.subjectId.startsWith("user:") ? candidates : [];
  // Shared with this workspace: everyone who sees its shared meetings sees them.
  const shared =
    meetings && !request.externalRef
      ? await meetingsSharedWith(db, {
          workspaceId: request.workspaceId,
          subjectId: request.subjectId,
        })
      : [];
  const here = await listRecordings(db, { ...request, limit });
  if (elsewhere.length === 0 && shared.length === 0) {
    return { ...here, sourceWorkspaces: new Map() };
  }
  const pages: Awaited<ReturnType<typeof listRecordings>>[] = [];
  for (let start = 0; start < elsewhere.length; start += OWN_ELSEWHERE_CONCURRENCY) {
    pages.push(
      ...(await Promise.all(
        elsewhere.slice(start, start + OWN_ELSEWHERE_CONCURRENCY).map(
          async (workspace) =>
            await listRecordings(db, {
              ...request,
              workspaceId: workspace.id,
              ownPrivateOnly: true,
              reachingWorkspaceId,
              limit,
            }),
        ),
      )),
    );
  }
  for (let start = 0; start < shared.length; start += OWN_ELSEWHERE_CONCURRENCY) {
    pages.push(
      ...(await Promise.all(
        shared.slice(start, start + OWN_ELSEWHERE_CONCURRENCY).map(
          async (source) =>
            await listRecordings(db, {
              ...request,
              workspaceId: source.workspaceId,
              sharedWith: { workspaceId: request.workspaceId, sharedBy: source.sharedBy },
              limit,
            }),
        ),
      )),
    );
  }
  const seen = new Set<string>();
  const merged = [here, ...pages]
    .flatMap((page) => page.recordings)
    .filter((recording) => !seen.has(recording.id) && Boolean(seen.add(recording.id)))
    .sort((a, b) =>
      // The database's order: start time, then id, both newest first.
      a.startedAt === b.startedAt
        ? a.id < b.id
          ? 1
          : a.id > b.id
            ? -1
            : 0
        : Date.parse(b.startedAt) - Date.parse(a.startedAt),
    );
  const recordings = merged.slice(0, limit);
  const more =
    merged.length > limit ||
    here.nextBefore !== null ||
    pages.some((page) => page.nextBefore !== null);
  const last = recordings.at(-1);
  const names = new Map(elsewhere.map((workspace) => [workspace.id, workspace.name]));
  const sourceWorkspaces = new Map<string, string>();
  for (const recording of recordings) {
    const name = names.get(recording.workspaceId);
    if (name !== undefined) sourceWorkspaces.set(recording.workspaceId, name);
  }
  return {
    recordings,
    nextBefore: more && last ? { startedAt: last.startedAt, id: last.id } : null,
    sourceWorkspaces,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** An ILIKE pattern that finds `text` anywhere, with its wildcards taken literally. */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/gu, (match) => `\\${match}`)}%`;
}

export type RecordingSearchMatch = {
  startMilliseconds: number;
  /** The speaker's resolved name, or null when the model gave no label. */
  speaker: string | null;
  text: string;
};

/**
 * For a page of listed recordings: each one's speakers in its current
 * transcript and, given `query`, its first transcript segments that contain
 * the words. Recordings without a current transcript have neither. Set-based,
 * so a page costs the same few queries however many recordings it holds.
 */
export async function getRecordingSearchDetails(
  db: Database,
  input: RecordingActor & {
    recordingIds: readonly string[];
    query?: string | undefined;
    matchesPerRecording?: number | undefined;
  },
): Promise<Map<string, { speakers: RecordingSpeaker[]; matches: RecordingSearchMatch[] }>> {
  const details = new Map<
    string,
    { speakers: RecordingSpeaker[]; matches: RecordingSearchMatch[] }
  >();
  if (input.recordingIds.length === 0) return details;
  const perRecording = Math.min(Math.max(input.matchesPerRecording ?? 3, 1), 10);
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const versions = (
      await tx
        .select({ version: schema.recordingTranscriptVersions })
        .from(schema.recordingTranscriptVersions)
        .innerJoin(
          schema.recordings,
          and(
            eq(schema.recordings.workspaceId, schema.recordingTranscriptVersions.workspaceId),
            eq(schema.recordings.id, schema.recordingTranscriptVersions.recordingId),
          ),
        )
        .where(
          and(
            eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
            inArray(schema.recordingTranscriptVersions.recordingId, [...input.recordingIds]),
            eq(schema.recordingTranscriptVersions.isCurrent, true),
            ne(schema.recordings.state, "deleting"),
          ),
        )
    ).map((row) => row.version);
    if (versions.length === 0) return details;
    const speakersByVersion = await speakersForVersions(tx, input.workspaceId, versions);
    for (const version of versions) {
      details.set(version.recordingId, {
        speakers: speakersByVersion.get(version.id) ?? [],
        matches: [],
      });
    }
    const words = input.query ? transcriptSearchQuery(input.query) : null;
    if (words === null) return details;
    const versionIds = versions.map((version) => version.id);
    const rows = await rawRows<{
      recording_id: string;
      version_id: string;
      start_milliseconds: number;
      speaker_label: string | null;
      text: string;
    }>(
      tx,
      sql`SELECT recording_id, version_id, start_milliseconds, speaker_label, text FROM (
        SELECT segment.recording_id, segment.version_id, segment.start_milliseconds,
          coalesce(edit.speaker_label, segment.speaker_label) AS speaker_label,
          coalesce(edit.text, segment.text) AS text,
          row_number() OVER (
            PARTITION BY segment.version_id ORDER BY segment.segment_index
          ) AS position
        FROM recording_transcript_segments segment
        LEFT JOIN recording_segment_edits edit
          ON edit.version_id = segment.version_id AND edit.segment_index = segment.segment_index
        WHERE segment.workspace_id = ${input.workspaceId}
          AND segment.version_id IN (${sql.join(
            versionIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
          AND (
            (edit.text IS NULL AND segment.search @@ to_tsquery('simple', ${words}))
            OR to_tsvector('simple', coalesce(edit.text, '')) @@ to_tsquery('simple', ${words})
          )
      ) ranked
      WHERE position <= ${perRecording}
      ORDER BY recording_id, start_milliseconds`,
    );
    for (const row of rows) {
      const entry = details.get(row.recording_id);
      if (!entry) continue;
      entry.matches.push({
        startMilliseconds: Number(row.start_milliseconds),
        speaker:
          row.speaker_label === null
            ? null
            : (entry.speakers.find((speaker) => speaker.label === row.speaker_label)?.name ??
              row.speaker_label),
        text: row.text,
      });
    }
    return details;
  });
}

export type UpdateRecordingInput = RecordingActor & {
  recordingId: string;
  title?: string | undefined;
  visibility?: RecordingVisibility | undefined;
  externalRef?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
  /**
   * The owner's Only me meeting: the other workspaces where it also works,
   * besides the one that stores it and their Personal workspace; null for
   * every workspace they belong to. The caller resolves the list to the
   * owner's own workspaces of this organization first.
   */
  reachWorkspaceIds?: readonly string[] | null | undefined;
  /**
   * With `visibility: "workspace"`, the owner's team workspace of the same
   * organization to share the meeting with instead of the workspace that
   * stores it (their Personal workspace); null shares it there. The caller
   * checks the workspace first. Unsharing removes it.
   */
  sharedWorkspaceId?: string | null | undefined;
};

/**
 * What a recording's recorder said about it on create; null when it said
 * nothing, or for a recording this person can't see.
 */
export async function recordingNameHints(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<RecordingNameHints | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({ nameHints: schema.recordings.nameHints })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    return row?.nameHints ?? null;
  });
}

/**
 * Anyone who can see a recording may rename it; only its owner may share or
 * unshare it, or change where their Only me meeting works.
 */
export async function updateRecording(
  db: Database,
  input: UpdateRecordingInput,
): Promise<Recording> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const row = await lockRecording(tx, input.workspaceId, input.recordingId);
    const visibility = input.visibility === undefined ? undefined : toVisibility(input.visibility);
    if (visibility !== undefined && visibility !== row.visibility) {
      if (row.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
      if (row.purpose === "dictation") {
        throw new RecordingConflictError("A dictation can't be shared", "dictation_private");
      }
      if (row.purpose === "call") {
        throw new RecordingConflictError("A call recording can't be shared", "call_private");
      }
    }
    const reach =
      input.reachWorkspaceIds === undefined
        ? undefined
        : input.reachWorkspaceIds === null
          ? null
          : [...new Set(input.reachWorkspaceIds)].filter((id) => id !== row.workspaceId).sort();
    if (reach !== undefined && row.ownerSubjectId !== input.subjectId) {
      throw new RecordingForbiddenError();
    }
    // The team workspace it is shared with: kept unless it is named again or
    // the meeting turns Only me; changed by its owner only.
    const [current] = await tx
      .select({ workspaceId: schema.recordingShares.workspaceId })
      .from(schema.recordingShares)
      .where(
        and(
          eq(schema.recordingShares.recordingWorkspaceId, input.workspaceId),
          eq(schema.recordingShares.recordingId, input.recordingId),
        ),
      );
    const currentShare = current?.workspaceId ?? null;
    const sharedWorkspaceId =
      (visibility ?? row.visibility) !== "workspace_shared"
        ? null
        : input.sharedWorkspaceId === undefined
          ? // A share left behind while it was Only me never comes back by itself.
            row.visibility === "workspace_shared"
            ? currentShare
            : null
          : input.sharedWorkspaceId && input.sharedWorkspaceId !== row.workspaceId
            ? input.sharedWorkspaceId
            : null;
    if (sharedWorkspaceId !== currentShare) {
      if (row.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
      if (sharedWorkspaceId && row.purpose !== "meeting") {
        throw new RecordingConflictError("Only a meeting can be shared", "dictation_private");
      }
      await tx
        .delete(schema.recordingShares)
        .where(
          and(
            eq(schema.recordingShares.recordingId, input.recordingId),
            eq(schema.recordingShares.recordingWorkspaceId, input.workspaceId),
          ),
        );
      if (sharedWorkspaceId) {
        await tx.insert(schema.recordingShares).values({
          accountId: row.accountId,
          recordingWorkspaceId: row.workspaceId,
          recordingId: row.id,
          workspaceId: sharedWorkspaceId,
          sharedBySubjectId: input.subjectId,
        });
      }
    }
    const [updated] = await tx
      .update(schema.recordings)
      .set({
        // A title someone gives is theirs: nothing names the meeting over it.
        ...(input.title === undefined
          ? {}
          : { title: input.title, titleSource: "person" as const }),
        ...(visibility === undefined ? {} : { visibility }),
        ...(input.externalRef === undefined ? {} : { externalRef: input.externalRef }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        ...(reach === undefined ? {} : { reachWorkspaceIds: reach }),
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .returning();
    const [recording] = await loadViews(tx, input.workspaceId, [updated!]);
    return recording!;
  });
}

export type NameRecordingInput = RecordingActor & {
  recordingId: string;
  title: string;
  source: Exclude<RecordingTitleSource, "person" | "default">;
};

/**
 * Name a meeting automatically: from the owner's calendar, the conversation
 * or the recording app. The title changes only when `source` is better than
 * where its current title came from, so a title a person gave is never
 * replaced. Anyone who can see the meeting may, as they may rename it.
 */
export async function nameRecording(
  db: Database,
  input: NameRecordingInput,
): Promise<{ renamed: boolean; recording: Recording }> {
  const title = input.title.replace(/\s+/gu, " ").trim().slice(0, 300).trim();
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const row = await lockRecording(tx, input.workspaceId, input.recordingId);
    const renamed =
      title.length > 0 &&
      row.purpose === "meeting" &&
      recordingTitleSourceOutranks(input.source, row.titleSource);
    const [current] = renamed
      ? await tx
          .update(schema.recordings)
          .set({ title, titleSource: input.source, updatedAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(schema.recordings.workspaceId, input.workspaceId),
              eq(schema.recordings.id, input.recordingId),
            ),
          )
          .returning()
      : [row];
    const [recording] = await loadViews(tx, input.workspaceId, [current!]);
    return { renamed, recording: recording! };
  });
}

/**
 * Start deleting a recording: it disappears from every read at once, and the
 * deletion workflow then removes its media objects and its rows. Only the
 * person who recorded it may delete it. Its speakers' voices leave the
 * voiceprints they taught in the same step. Repeating it is harmless.
 */
export async function markRecordingDeleting(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<{ ownerSubjectId: string }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .for("update");
    if (!row) throw new RecordingNotFoundError();
    if (row.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    await markLockedRecordingDeleting(tx, row);
    return { ownerSubjectId: row.ownerSubjectId };
  });
}

/** Mark a recording this transaction locked as being deleted; its deletion workflow does the rest. */
async function markLockedRecordingDeleting(tx: Database, row: RecordingRow): Promise<void> {
  // Also on a retry: a recording marked deleting before this step existed
  // still releases its voices.
  await releaseRecordingVoices(tx, { workspaceId: row.workspaceId, recordingId: row.id });
  if (row.state === "deleting") return;
  await tx
    .update(schema.recordings)
    .set({
      state: "deleting",
      captureEndedAt: row.captureEndedAt ?? sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(eq(schema.recordings.workspaceId, row.workspaceId), eq(schema.recordings.id, row.id)),
    );
  await insertEvent(tx, row, "recording.deleted", {});
}

/**
 * The media objects of a recording being deleted, for its deletion workflow.
 * Null when the recording is not being deleted (nothing to do).
 */
export async function listDeletingRecordingObjectKeys(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<string[] | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({ state: schema.recordings.state })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    if (row?.state !== "deleting") return null;
    const [chunks, tracks, images] = await Promise.all([
      tx
        .select({ objectKey: schema.recordingChunks.objectKey })
        .from(schema.recordingChunks)
        .where(
          and(
            eq(schema.recordingChunks.workspaceId, input.workspaceId),
            eq(schema.recordingChunks.recordingId, input.recordingId),
          ),
        ),
      tx
        .select({
          objectKey: schema.recordingTracks.preparedObjectKey,
          kind: schema.recordingTracks.kind,
          trackNumber: schema.recordingTracks.trackNumber,
        })
        .from(schema.recordingTracks)
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, input.recordingId),
          ),
        ),
      tx
        .select({ objectKey: schema.recordingImages.objectKey })
        .from(schema.recordingImages)
        .where(
          and(
            eq(schema.recordingImages.workspaceId, input.workspaceId),
            eq(schema.recordingImages.recordingId, input.recordingId),
          ),
        ),
    ]);
    return [
      ...new Set([
        ...chunks.map((chunk) => chunk.objectKey),
        ...tracks.flatMap((track) => (track.objectKey ? [track.objectKey] : [])),
        // Images, pending ones too: their bytes may be stored unconfirmed.
        ...images.map((image) => image.objectKey),
        // The speaker scan saved while a meeting was still recording.
        ...tracks.flatMap((track) =>
          track.kind === "video"
            ? []
            : [recordingSpeakerScanObjectKey({ ...input, trackNumber: track.trackNumber })],
        ),
        // A browser recording's video and the action log beside it, even if
        // the worker saved them without recording it yet.
        ...(tracks.some((track) => track.kind === "video")
          ? [browserRecordingVideoObjectKey(input), browserRecordingActionLogObjectKey(input)]
          : []),
      ]),
    ];
  });
}

/** Remove a deleted recording's rows once its media is gone. */
export async function purgeDeletingRecording(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const removed = await tx
      .delete(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
          eq(schema.recordings.state, "deleting"),
        ),
      )
      .returning({ id: schema.recordings.id });
    return removed.length > 0;
  });
}

export type ReserveRecordingChunksInput = RecordingActor & {
  recordingId: string;
  trackNumber: number;
  chunks: ReadonlyArray<{
    chunkNumber: number;
    byteLength: number;
    sha256: string;
    startMilliseconds: number;
    durationMilliseconds: number;
    startsRun?: boolean | undefined;
  }>;
};

export function recordingChunkObjectKey(input: {
  workspaceId: string;
  recordingId: string;
  trackNumber: number;
  chunkNumber: number;
  sha256: string;
}): string {
  return `workspaces/${input.workspaceId}/recordings/${input.recordingId}/${input.trackNumber}/${input.chunkNumber}-${input.sha256}`;
}

/** Where the worker stores a track's prepared, seekable audio file. */
export function recordingPreparedTrackObjectKey(input: {
  workspaceId: string;
  recordingId: string;
  trackNumber: number;
  extension: string;
}): string {
  return `workspaces/${input.workspaceId}/recordings/${input.recordingId}/prepared/track-${input.trackNumber}.${input.extension}`;
}

/**
 * Where the worker keeps a meeting track's speaker scan while the meeting is
 * still recording, so the final run only scans the audio after it.
 */
export function recordingSpeakerScanObjectKey(input: {
  workspaceId: string;
  recordingId: string;
  trackNumber: number;
}): string {
  return `workspaces/${input.workspaceId}/recordings/${input.recordingId}/prepared/track-${input.trackNumber}.speakers`;
}

/**
 * Record the worker's prepared file for a track and its measured duration.
 * The recording's duration becomes the longest prepared track.
 */
export async function setRecordingTrackPrepared(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    trackNumber: number;
    objectKey: string;
    bytes: number;
    durationMilliseconds: number;
  },
): Promise<void> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    const duration = Math.max(0, Math.round(input.durationMilliseconds));
    const updated = await tx
      .update(schema.recordingTracks)
      .set({
        preparedObjectKey: input.objectKey,
        preparedBytes: input.bytes,
        durationMilliseconds: duration,
      })
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, input.trackNumber),
        ),
      )
      .returning({ trackNumber: schema.recordingTracks.trackNumber });
    if (updated.length === 0) throw new RecordingNotFoundError("Track not found");
    if (duration > recording.durationMilliseconds) {
      await tx
        .update(schema.recordings)
        .set({ durationMilliseconds: duration, updatedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.recordings.workspaceId, input.workspaceId),
            eq(schema.recordings.id, input.recordingId),
          ),
        );
    }
  });
}

/**
 * A track's prepared file, for playback and re-runs. Null until the worker
 * made it. `chunkObjectsDeleted`: the uploaded pieces are gone, so this
 * file is the track's only audio.
 */
export async function getRecordingTrackPreparedObject(
  db: Database,
  input: RecordingActor & { recordingId: string; trackNumber: number },
): Promise<{ objectKey: string; bytes: number; chunkObjectsDeleted: boolean } | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({
        objectKey: schema.recordingTracks.preparedObjectKey,
        bytes: schema.recordingTracks.preparedBytes,
        chunkObjectsDeletedAt: schema.recordingTracks.chunkObjectsDeletedAt,
        state: schema.recordings.state,
      })
      .from(schema.recordingTracks)
      .innerJoin(
        schema.recordings,
        and(
          eq(schema.recordings.workspaceId, schema.recordingTracks.workspaceId),
          eq(schema.recordings.id, schema.recordingTracks.recordingId),
        ),
      )
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, input.trackNumber),
        ),
      );
    if (!row || row.state === "deleting") throw new RecordingNotFoundError();
    if (!row.objectKey || row.bytes === null) return null;
    return {
      objectKey: row.objectKey,
      bytes: Number(row.bytes),
      chunkObjectsDeleted: row.chunkObjectsDeletedAt !== null,
    };
  });
}

/**
 * The track's uploaded pieces are deleted: its kept file (`objectKey`) holds
 * everything they did. Only while that file is still the track's.
 */
export async function markRecordingTrackChunkObjectsDeleted(
  db: Database,
  input: RecordingActor & { recordingId: string; trackNumber: number; objectKey: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const updated = await tx
      .update(schema.recordingTracks)
      .set({ chunkObjectsDeletedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, input.trackNumber),
          eq(schema.recordingTracks.preparedObjectKey, input.objectKey),
          isNull(schema.recordingTracks.chunkObjectsDeletedAt),
        ),
      )
      .returning({ trackNumber: schema.recordingTracks.trackNumber });
    return updated.length > 0;
  });
}

export type UncompactedRecordingTrack = {
  accountId: string;
  workspaceId: string;
  recordingId: string;
  ownerSubjectId: string;
  trackNumber: number;
};

/**
 * Finished meetings' audio tracks, across every workspace, whose kept file
 * is not yet in the kept format (its key does not end in `keptSuffix`) or
 * whose uploaded pieces are still stored beside it (migration 1240).
 * Identity only; the caller acts on each as its owner.
 */
export async function listUncompactedRecordingTracks(
  db: Database,
  input: { keptSuffix: string; limit?: number },
): Promise<UncompactedRecordingTrack[]> {
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    recording_id: string;
    owner_subject_id: string;
    track_number: number;
  }>(
    db,
    sql`select * from opengeni_private.list_uncompacted_recording_tracks_v1(${input.limit ?? 20}, ${input.keptSuffix})`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    recordingId: row.recording_id,
    ownerSubjectId: row.owner_subject_id,
    trackNumber: Number(row.track_number),
  }));
}

/**
 * Browser recordings. An agent's recording of a browser tab is a recording
 * whose purpose is "browser", with one video track. The track's one chunk is
 * the frame bundle the browser host uploads; the worker encodes it into the
 * track's prepared MP4 and saves the action log beside it.
 */
export const BROWSER_RECORDING_BUNDLE_MIME_TYPE = "application/vnd.opengeni.browser-recording";

/** `text` cut to at most `maxBytes` of UTF-8 without splitting a character. */
function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/** Where the browser host uploads a recording's frame bundle: its one chunk. */
export function browserRecordingBundleObjectKey(input: {
  workspaceId: string;
  recordingId: string;
  sha256: string;
}): string {
  return recordingChunkObjectKey({ ...input, trackNumber: 0, chunkNumber: 0 });
}

/** Where the worker saves a browser recording's MP4. */
export function browserRecordingVideoObjectKey(input: {
  workspaceId: string;
  recordingId: string;
}): string {
  return recordingPreparedTrackObjectKey({ ...input, trackNumber: 0, extension: "mp4" });
}

/** Where the worker saves a browser recording's action log, beside its MP4. */
export function browserRecordingActionLogObjectKey(input: {
  workspaceId: string;
  recordingId: string;
}): string {
  return recordingPreparedTrackObjectKey({ ...input, trackNumber: 0, extension: "actions.json" });
}

export type CreateBrowserRecordingInput = RecordingActor & {
  accountId: string;
  /** The browser host's id for the recording. */
  recordingId: string;
  visibility: RecordingVisibility;
  startedAt: Date;
  durationMilliseconds: number;
  /** The uploaded frame bundle. */
  bundle: { byteLength: number; sha256: string };
};

/**
 * Record a browser recording whose bundle is uploaded; its video is made
 * next. Creating it again with the same bundle returns it as it is now.
 */
export async function createBrowserRecording(
  db: Database,
  input: CreateBrowserRecordingInput,
): Promise<{ recording: Recording; created: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const duration = Math.max(0, Math.round(input.durationMilliseconds));
    const objectKey = browserRecordingBundleObjectKey({
      workspaceId: input.workspaceId,
      recordingId: input.recordingId,
      sha256: input.bundle.sha256,
    });
    const inserted = await tx
      .insert(schema.recordings)
      .values({
        id: input.recordingId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        ownerSubjectId: input.subjectId,
        visibility: toVisibility(input.visibility),
        title: `Browser recording ${input.startedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`,
        titleSource: "default",
        purpose: "browser",
        state: "processing",
        startedAt: input.startedAt,
        captureEndedAt: new Date(input.startedAt.getTime() + duration),
        durationMilliseconds: duration,
      })
      .onConflictDoNothing({ target: schema.recordings.id })
      .returning();
    const created = inserted.length > 0;
    if (created) {
      const scope = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        trackNumber: 0,
      };
      await tx.insert(schema.recordingTracks).values({
        ...scope,
        kind: "video",
        source: "browser_tab",
        mimeType: BROWSER_RECORDING_BUNDLE_MIME_TYPE,
        chunkCount: 1,
        totalBytes: input.bundle.byteLength,
        durationMilliseconds: duration,
      });
      await tx.insert(schema.recordingChunks).values({
        ...scope,
        chunkNumber: 0,
        byteLength: input.bundle.byteLength,
        sha256: input.bundle.sha256,
        startMilliseconds: 0,
        durationMilliseconds: duration,
        objectKey,
        state: "uploaded",
        uploadedAt: sql`clock_timestamp()`,
      });
      await insertEvent(tx, inserted[0]!, "recording.started", {
        startedAt: input.startedAt.toISOString(),
        trackCount: 1,
      });
      await insertEvent(tx, inserted[0]!, "recording.finished", {
        durationMilliseconds: duration,
      });
    }
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    const [chunk] = row
      ? await tx
          .select({ objectKey: schema.recordingChunks.objectKey })
          .from(schema.recordingChunks)
          .where(
            and(
              eq(schema.recordingChunks.workspaceId, input.workspaceId),
              eq(schema.recordingChunks.recordingId, input.recordingId),
              eq(schema.recordingChunks.trackNumber, 0),
              eq(schema.recordingChunks.chunkNumber, 0),
            ),
          )
      : [];
    // A reused id: another workspace's or person's, a meeting, or another bundle.
    if (
      !row ||
      row.ownerSubjectId !== input.subjectId ||
      row.purpose !== "browser" ||
      row.state === "deleting" ||
      chunk?.objectKey !== objectKey
    ) {
      throw new RecordingConflictError("This recording id is already used", "recording_id_taken");
    }
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    return { recording: recording!, created };
  });
}

/** A browser recording's state for its save, with why its video failed if it
 * did; null when there is none yet. */
export async function findBrowserRecording(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<{ recording: Recording; errorMessage: string | null } | null> {
  let recording: Recording;
  try {
    recording = await getRecording(db, input);
  } catch (error) {
    if (error instanceof RecordingNotFoundError) return null;
    throw error;
  }
  if (recording.purpose !== "browser") return null;
  if (recording.state !== "failed") return { recording, errorMessage: null };
  const [row] = await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (tx) =>
      await tx
        .select({ errorMessage: schema.recordings.errorMessage })
        .from(schema.recordings)
        .where(
          and(
            eq(schema.recordings.workspaceId, input.workspaceId),
            eq(schema.recordings.id, input.recordingId),
          ),
        ),
  );
  return { recording, errorMessage: row?.errorMessage ?? null };
}

/** The bundle the worker encodes, while the recording still needs its video. */
export async function claimBrowserRecordingVideo(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<{ recording: Recording; bundle: { objectKey: string; sha256: string } } | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const row = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (row.purpose !== "browser" || row.state !== "processing") return null;
    const [chunk] = await tx
      .select({
        objectKey: schema.recordingChunks.objectKey,
        sha256: schema.recordingChunks.sha256,
      })
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
          eq(schema.recordingChunks.trackNumber, 0),
          eq(schema.recordingChunks.chunkNumber, 0),
        ),
      );
    if (!chunk) throw new RecordingNotFoundError("The recording has no bundle");
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    return { recording: recording!, bundle: chunk };
  });
}

/** The worker made the video: the track is playable and the recording ready. */
export async function completeBrowserRecordingVideo(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    video: {
      objectKey: string;
      bytes: number;
      sha256: string;
      durationMilliseconds: number;
      width: number;
      height: number;
      frameCount: number;
    };
  },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const row = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (row.purpose !== "browser" || row.state !== "processing") return false;
    const duration = Math.max(0, Math.round(input.video.durationMilliseconds));
    await tx
      .update(schema.recordingTracks)
      .set({
        preparedObjectKey: input.video.objectKey,
        preparedBytes: input.video.bytes,
        preparedSha256: input.video.sha256,
        durationMilliseconds: duration,
        videoWidth: input.video.width,
        videoHeight: input.video.height,
        videoFrameCount: input.video.frameCount,
      })
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, 0),
        ),
      );
    await tx
      .update(schema.recordings)
      .set({
        state: "ready",
        durationMilliseconds: duration,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    return true;
  });
}

/** The video could not be made; `errorCode` and `errorMessage` say why. */
export async function failBrowserRecordingVideo(
  db: Database,
  input: RecordingActor & { recordingId: string; errorCode: string; errorMessage: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const row = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (row.purpose !== "browser" || row.state !== "processing") return false;
    await tx
      .update(schema.recordings)
      .set({
        state: "failed",
        errorCode: input.errorCode.slice(0, 128) || "processing_failed",
        errorMessage: truncateUtf8(input.errorMessage, 2048) || null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    return true;
  });
}

/** A browser recording's saved video, for copying it into a chat's files.
 * `readyForMilliseconds` is how long ago it became ready, on the database's
 * clock, so callers can time a grace window without comparing clocks. */
export async function getBrowserRecordingVideo(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<{
  objectKey: string;
  actionLogObjectKey: string;
  bytes: number;
  sha256: string;
  durationMilliseconds: number;
  width: number;
  height: number;
  frameCount: number;
  readyForMilliseconds: number;
} | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({
        track: schema.recordingTracks,
        purpose: schema.recordings.purpose,
        readyForMilliseconds:
          sql<number>`greatest(0, floor(extract(epoch from clock_timestamp() - ${schema.recordings.updatedAt}) * 1000))`.mapWith(
            Number,
          ),
      })
      .from(schema.recordingTracks)
      .innerJoin(
        schema.recordings,
        and(
          eq(schema.recordings.workspaceId, schema.recordingTracks.workspaceId),
          eq(schema.recordings.id, schema.recordingTracks.recordingId),
        ),
      )
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, 0),
          eq(schema.recordings.state, "ready"),
        ),
      );
    const track = row?.purpose === "browser" ? row.track : null;
    if (
      !track?.preparedObjectKey ||
      track.preparedBytes === null ||
      !track.preparedSha256 ||
      track.videoWidth === null ||
      track.videoHeight === null ||
      track.videoFrameCount === null
    ) {
      return null;
    }
    return {
      objectKey: track.preparedObjectKey,
      actionLogObjectKey: browserRecordingActionLogObjectKey(input),
      bytes: Number(track.preparedBytes),
      sha256: track.preparedSha256,
      durationMilliseconds: track.durationMilliseconds,
      width: track.videoWidth,
      height: track.videoHeight,
      frameCount: track.videoFrameCount,
      readyForMilliseconds: row!.readyForMilliseconds,
    };
  });
}

/**
 * Reserve chunk slots before their bytes are uploaded. Reserving a chunk
 * again with the same bytes returns the stored row, so clients can retry.
 */
export async function reserveRecordingChunks(
  db: Database,
  input: ReserveRecordingChunksInput,
): Promise<RecordingChunk[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    if (recording.state !== "capturing") {
      throw new RecordingConflictError("This recording is no longer capturing", "not_capturing");
    }
    const [track] = await tx
      .select()
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, input.trackNumber),
        ),
      );
    if (!track) throw new RecordingConflictError("This recording has no such track", "no_track");
    if (recording.purpose === "call" && input.trackNumber === CALL_RECORDING_FRAMES_TRACK) {
      const tooLarge = input.chunks.find(
        (chunk) => chunk.byteLength > CALL_RECORDING_MAX_FRAME_BYTES,
      );
      if (tooLarge) {
        throw new RecordingConflictError(
          `Frame ${tooLarge.chunkNumber} is larger than ${CALL_RECORDING_MAX_FRAME_BYTES} bytes`,
          "frame_too_large",
        );
      }
    }
    await tx
      .insert(schema.recordingChunks)
      .values(
        input.chunks.map((chunk) => ({
          accountId: recording.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          trackNumber: input.trackNumber,
          chunkNumber: chunk.chunkNumber,
          byteLength: chunk.byteLength,
          sha256: chunk.sha256,
          startMilliseconds: chunk.startMilliseconds,
          durationMilliseconds: chunk.durationMilliseconds,
          startsRun: chunk.startsRun === true,
          objectKey: recordingChunkObjectKey({
            workspaceId: input.workspaceId,
            recordingId: input.recordingId,
            trackNumber: input.trackNumber,
            chunkNumber: chunk.chunkNumber,
            sha256: chunk.sha256,
          }),
        })),
      )
      .onConflictDoNothing();
    const stored = await tx
      .select()
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
          eq(schema.recordingChunks.trackNumber, input.trackNumber),
          inArray(
            schema.recordingChunks.chunkNumber,
            input.chunks.map((chunk) => chunk.chunkNumber),
          ),
        ),
      );
    const byNumber = new Map(stored.map((chunk) => [chunk.chunkNumber, chunk]));
    return input.chunks.map((chunk) => {
      const row = byNumber.get(chunk.chunkNumber);
      if (!row || row.sha256 !== chunk.sha256 || row.byteLength !== chunk.byteLength) {
        throw new RecordingConflictError(
          `Chunk ${chunk.chunkNumber} was already reserved with different bytes`,
          "chunk_conflict",
        );
      }
      return row;
    });
  });
}

/**
 * The shortest stretch without audio that counts as unrecorded. Shorter ones
 * are a reopened microphone's moment of setup, not missing speech.
 */
export const RECORDING_UNRECORDED_MIN_MILLISECONDS = 2_000;

/**
 * Where one track has no audio, from the places its chunks declared on the
 * recording's timeline: before its first chunk, between runs of chunks (its
 * source was lost and came back), and after its last one when the recording
 * went on. `recordingEndMilliseconds` is where the recording's last track ends.
 */
export function recordingUnrecordedStretches(
  chunks: ReadonlyArray<{
    chunkNumber: number;
    startMilliseconds: number;
    durationMilliseconds: number;
  }>,
  recordingEndMilliseconds: number,
): RecordingUnrecordedStretch[] {
  const ordered = [...chunks].sort((left, right) => left.chunkNumber - right.chunkNumber);
  const stretches: RecordingUnrecordedStretch[] = [];
  let covered = 0;
  for (const chunk of ordered) {
    const start = Math.max(0, Math.round(chunk.startMilliseconds));
    if (start - covered >= RECORDING_UNRECORDED_MIN_MILLISECONDS) {
      stretches.push({ startMilliseconds: covered, endMilliseconds: start });
    }
    covered = Math.max(covered, start + Math.max(0, Math.round(chunk.durationMilliseconds)));
  }
  if (recordingEndMilliseconds - covered >= RECORDING_UNRECORDED_MIN_MILLISECONDS) {
    stretches.push({ startMilliseconds: covered, endMilliseconds: null });
  }
  return stretches;
}

/** Work out and save every track's unrecorded stretches from its chunk rows. */
async function saveUnrecordedStretches(
  tx: Database,
  workspaceId: string,
  recordingId: string,
): Promise<void> {
  const tracks = await tx
    .select({ trackNumber: schema.recordingTracks.trackNumber })
    .from(schema.recordingTracks)
    .where(
      and(
        eq(schema.recordingTracks.workspaceId, workspaceId),
        eq(schema.recordingTracks.recordingId, recordingId),
      ),
    );
  const chunks = await tx
    .select({
      trackNumber: schema.recordingChunks.trackNumber,
      chunkNumber: schema.recordingChunks.chunkNumber,
      startMilliseconds: schema.recordingChunks.startMilliseconds,
      durationMilliseconds: schema.recordingChunks.durationMilliseconds,
    })
    .from(schema.recordingChunks)
    .where(
      and(
        eq(schema.recordingChunks.workspaceId, workspaceId),
        eq(schema.recordingChunks.recordingId, recordingId),
      ),
    );
  const end = chunks.reduce(
    (latest, chunk) => Math.max(latest, chunk.startMilliseconds + chunk.durationMilliseconds),
    0,
  );
  for (const track of tracks) {
    const own = chunks.filter((chunk) => chunk.trackNumber === track.trackNumber);
    await tx
      .update(schema.recordingTracks)
      .set({ unrecorded: recordingUnrecordedStretches(own, end) })
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, workspaceId),
          eq(schema.recordingTracks.recordingId, recordingId),
          eq(schema.recordingTracks.trackNumber, track.trackNumber),
        ),
      );
  }
}

/**
 * Work out the unrecorded stretches of a recording finalized before they
 * were saved. Does nothing for one still being captured, or whose tracks
 * already have them. Returns whether it saved any.
 */
export async function fillRecordingUnrecordedStretches(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.state === "capturing") return false;
    const [unfilled] = await tx
      .select({ trackNumber: schema.recordingTracks.trackNumber })
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          isNull(schema.recordingTracks.unrecorded),
        ),
      )
      .limit(1);
    if (!unfilled) return false;
    await saveUnrecordedStretches(tx, input.workspaceId, input.recordingId);
    return true;
  });
}

export async function listRecordingChunks(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    trackNumber?: number | undefined;
    chunkNumbers?: readonly number[] | undefined;
  },
): Promise<RecordingChunk[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const conditions = [
      eq(schema.recordingChunks.workspaceId, input.workspaceId),
      eq(schema.recordingChunks.recordingId, input.recordingId),
    ];
    if (input.trackNumber !== undefined)
      conditions.push(eq(schema.recordingChunks.trackNumber, input.trackNumber));
    if (input.chunkNumbers)
      conditions.push(inArray(schema.recordingChunks.chunkNumber, [...input.chunkNumbers]));
    return await tx
      .select()
      .from(schema.recordingChunks)
      .where(and(...conditions))
      .orderBy(asc(schema.recordingChunks.trackNumber), asc(schema.recordingChunks.chunkNumber));
  });
}

/** Mark chunks whose stored objects the caller has checked. Returns the updated rows. */
export async function markRecordingChunksUploaded(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    trackNumber: number;
    chunkNumbers: readonly number[];
  },
): Promise<RecordingChunk[]> {
  if (input.chunkNumbers.length === 0) return [];
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    if (recording.state !== "capturing") {
      throw new RecordingConflictError("This recording is no longer capturing", "not_capturing");
    }
    await tx
      .update(schema.recordingChunks)
      .set({ state: "uploaded", uploadedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
          eq(schema.recordingChunks.trackNumber, input.trackNumber),
          inArray(schema.recordingChunks.chunkNumber, [...input.chunkNumbers]),
          eq(schema.recordingChunks.state, "pending"),
        ),
      );
    // A call is never finalized: its track totals and its length (the end of
    // its last uploaded audio) follow its chunks as they arrive instead.
    if (recording.purpose === "call") {
      const [totals] = await tx
        .select({
          count: sql<number>`count(*)::int`,
          bytes: sql<number>`coalesce(sum(${schema.recordingChunks.byteLength}), 0)::bigint`,
          end: sql<number>`coalesce(max(${schema.recordingChunks.startMilliseconds} + ${schema.recordingChunks.durationMilliseconds}), 0)::int`,
        })
        .from(schema.recordingChunks)
        .where(
          and(
            eq(schema.recordingChunks.workspaceId, input.workspaceId),
            eq(schema.recordingChunks.recordingId, input.recordingId),
            eq(schema.recordingChunks.trackNumber, input.trackNumber),
            eq(schema.recordingChunks.state, "uploaded"),
          ),
        );
      const end = Number(totals?.end ?? 0);
      await tx
        .update(schema.recordingTracks)
        .set({
          chunkCount: Number(totals?.count ?? 0),
          totalBytes: Number(totals?.bytes ?? 0),
          durationMilliseconds: end,
        })
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, input.recordingId),
            eq(schema.recordingTracks.trackNumber, input.trackNumber),
          ),
        );
      if (input.trackNumber === CALL_RECORDING_AUDIO_TRACK) {
        await tx
          .update(schema.recordings)
          .set({ durationMilliseconds: end })
          .where(
            and(
              eq(schema.recordings.workspaceId, input.workspaceId),
              eq(schema.recordings.id, input.recordingId),
            ),
          );
      }
    }
    return await tx
      .select()
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
          eq(schema.recordingChunks.trackNumber, input.trackNumber),
          inArray(schema.recordingChunks.chunkNumber, [...input.chunkNumbers]),
        ),
      )
      .orderBy(asc(schema.recordingChunks.chunkNumber));
  });
}

/** The provider and model a new transcript version uses, already resolved by the caller. */
export type RecordingTranscriptionChoice = {
  providerId: string;
  model: string;
  options: RecordingTranscriptionOptions;
  /** Who a deployment-funded transcript is billed to, from the request that asked for it. */
  creditAttribution?: CreditDebitAttribution | undefined;
};

export type FinalizeRecordingInput = RecordingActor & {
  recordingId: string;
  endedAt?: Date | undefined;
  tracks: ReadonlyArray<{ trackNumber: number; chunkCount: number }>;
  transcription: RecordingTranscriptionChoice;
  versionId: string;
  /**
   * The transcript can't start, for example because the payer has no credits
   * for the model: capture still ends, and version 1 is stored already
   * failed with this code, so the meeting reads as failed with a reason
   * instead of waiting for a finalize that is refused every time.
   */
  transcriptRefusedCode?: string | undefined;
  /**
   * The name of the owner's calendar event the meeting was of, read before
   * finalizing: saved with the end of capture, so its transcript and notes
   * never start under an earlier name. Kept only while nothing that
   * outranks a calendar named it.
   */
  calendarTitle?: string | undefined;
};

/**
 * End capture. Every track's chunks 0..chunkCount-1 must be uploaded and no
 * other chunk may exist. Queues transcript version 1 and records
 * `recording.finished` (and `recording.transcript.failed` when the transcript
 * was refused). Finalizing again with the same counts returns the existing
 * state.
 */
export async function finalizeRecording(
  db: Database,
  input: FinalizeRecordingInput,
): Promise<{ recording: Recording; version: RecordingTranscriptVersion; finalized: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    const tracks = await tx
      .select()
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
        ),
      );
    const requested = new Map(input.tracks.map((track) => [track.trackNumber, track.chunkCount]));
    if (
      requested.size !== input.tracks.length ||
      tracks.length !== requested.size ||
      tracks.some((track) => !requested.has(track.trackNumber))
    ) {
      throw new RecordingConflictError("Finalize must list every track once", "track_mismatch");
    }
    if (recording.state !== "capturing") {
      const sameCounts = tracks.every(
        (track) => track.chunkCount === requested.get(track.trackNumber),
      );
      const [version] = await tx
        .select()
        .from(schema.recordingTranscriptVersions)
        .where(
          and(
            eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
            eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
          ),
        )
        .orderBy(asc(schema.recordingTranscriptVersions.versionNumber))
        .limit(1);
      if (!sameCounts || !version) {
        throw new RecordingConflictError(
          "This recording is already finalized",
          "already_finalized",
        );
      }
      const [view] = await loadViews(tx, input.workspaceId, [recording]);
      return {
        recording: view!,
        version: recordingTranscriptVersionView(version),
        finalized: false,
      };
    }
    const chunks = await tx
      .select({
        trackNumber: schema.recordingChunks.trackNumber,
        chunkNumber: schema.recordingChunks.chunkNumber,
        state: schema.recordingChunks.state,
        byteLength: schema.recordingChunks.byteLength,
        endMilliseconds: sql<number>`${schema.recordingChunks.startMilliseconds} + ${schema.recordingChunks.durationMilliseconds}`,
      })
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
        ),
      );
    let recordingDuration = 0;
    let totalChunks = 0;
    for (const track of tracks) {
      const count = requested.get(track.trackNumber)!;
      const own = chunks.filter((chunk) => chunk.trackNumber === track.trackNumber);
      const numbers = new Set(own.map((chunk) => chunk.chunkNumber));
      for (let index = 0; index < count; index += 1) {
        if (!numbers.has(index)) {
          throw new RecordingConflictError(
            `Track ${track.trackNumber} is missing chunk ${index}`,
            "missing_chunks",
          );
        }
      }
      if (own.some((chunk) => chunk.chunkNumber >= count)) {
        throw new RecordingConflictError(
          `Track ${track.trackNumber} has chunks past ${count - 1}`,
          "extra_chunks",
        );
      }
      if (own.some((chunk) => chunk.state !== "uploaded")) {
        throw new RecordingConflictError(
          `Track ${track.trackNumber} has chunks that are not uploaded`,
          "chunks_not_uploaded",
        );
      }
      const duration = own.reduce(
        (longest, chunk) => Math.max(longest, Number(chunk.endMilliseconds)),
        0,
      );
      const bytes = own.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      recordingDuration = Math.max(recordingDuration, duration);
      totalChunks += count;
      await tx
        .update(schema.recordingTracks)
        .set({ chunkCount: count, totalBytes: bytes, durationMilliseconds: duration })
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, input.recordingId),
            eq(schema.recordingTracks.trackNumber, track.trackNumber),
          ),
        );
    }
    if (totalChunks === 0) {
      throw new RecordingConflictError("This recording has no audio", "empty_recording");
    }
    await saveUnrecordedStretches(tx, input.workspaceId, input.recordingId);
    const endedAt = input.endedAt ?? new Date();
    const refusedCode = input.transcriptRefusedCode?.slice(0, 128) ?? null;
    const calendarTitle =
      input.calendarTitle?.replace(/\s+/gu, " ").trim().slice(0, 300).trim() ?? "";
    const named =
      calendarTitle.length > 0 &&
      recording.purpose === "meeting" &&
      recordingTitleSourceOutranks("calendar", recording.titleSource);
    const [finalized] = await tx
      .update(schema.recordings)
      .set({
        state: refusedCode ? "failed" : "processing",
        captureEndedAt: endedAt < recording.startedAt ? recording.startedAt : endedAt,
        durationMilliseconds: recordingDuration,
        ...(named ? { title: calendarTitle, titleSource: "calendar" as const } : {}),
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .returning();
    const [version] = await tx
      .insert(schema.recordingTranscriptVersions)
      .values({
        id: input.versionId,
        accountId: recording.accountId,
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        versionNumber: 1,
        providerId: input.transcription.providerId,
        model: input.transcription.model,
        options: input.transcription.options,
        requestedBySubjectId: input.subjectId,
        creditAttribution: input.transcription.creditAttribution ?? null,
        ...(refusedCode
          ? {
              state: "failed" as const,
              errorCode: refusedCode,
              completedAt: sql`clock_timestamp()`,
            }
          : {}),
      })
      .returning();
    await insertEvent(tx, finalized!, "recording.finished", {
      durationMilliseconds: recordingDuration,
      versionId: version!.id,
    });
    if (refusedCode) {
      await insertEvent(tx, finalized!, "recording.transcript.failed", {
        versionId: version!.id,
        versionNumber: version!.versionNumber,
        providerId: version!.providerId,
        model: version!.model,
        errorCode: refusedCode,
      });
    }
    const [view] = await loadViews(tx, input.workspaceId, [finalized!]);
    return { recording: view!, version: recordingTranscriptVersionView(version!), finalized: true };
  });
}

/** The error code of a version a newer one replaced before it finished. */
export const RECORDING_TRANSCRIPT_SUPERSEDED = "superseded";

/**
 * Queue another transcript version over the same audio, for example with a
 * newer model. A version still being made is replaced when the recording's
 * owner or the person who asked for that version asks: it fails as
 * `superseded` in the same transaction, so its worker can neither save nor
 * keep anything more (both need its lease) and stops at its next lease check.
 * Anyone else gets `transcript_pending`, and so does everyone while the
 * version is being charged and saved (`finishingAt`, set by
 * `beginRecordingTranscriptFinish`) or its row is locked by its worker. A
 * dictation's version is charged piece by piece while it is made, so it is
 * never replaced: a pending dictation always gets `transcript_pending`.
 */
export async function createRecordingTranscriptVersion(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    versionId: string;
    transcription: RecordingTranscriptionChoice;
  },
): Promise<RecordingTranscriptVersion> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.purpose === "browser") {
      throw new RecordingConflictError(
        "Only meetings and dictations have transcripts",
        "not_a_meeting",
      );
    }
    if (recording.state === "capturing") {
      throw new RecordingConflictError("This recording is still capturing", "still_capturing");
    }
    if (await recordingWasImported(tx, recording)) throw importedRecordingNoAudioError();
    if (recording.errorCode === RECORDING_NO_AUDIO_RECEIVED) {
      throw new RecordingConflictError(
        "No audio from this meeting reached the server, so there is nothing to transcribe",
        RECORDING_NO_AUDIO_RECEIVED,
      );
    }
    if (recording.audioDeletedAt) throw recordingAudioDeletedError();
    // NOWAIT: a worker updating its version (finishing, saving, failing)
    // locks the row and then the recording, so waiting here could deadlock.
    const pending = await tx
      .select({
        id: schema.recordingTranscriptVersions.id,
        requestedBySubjectId: schema.recordingTranscriptVersions.requestedBySubjectId,
        finishingAt: schema.recordingTranscriptVersions.finishingAt,
      })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
          inArray(schema.recordingTranscriptVersions.state, ["queued", "processing"]),
        ),
      )
      .for("update", { noWait: true })
      .catch((error: unknown) => {
        if (nestedPostgresSqlState(error) !== "55P03") throw error;
        throw transcriptBeingSavedError();
      });
    for (const version of pending) {
      if (
        recording.purpose === "dictation" ||
        (input.subjectId !== recording.ownerSubjectId &&
          input.subjectId !== version.requestedBySubjectId)
      ) {
        throw new RecordingConflictError(
          "A transcript for this recording is already being made",
          "transcript_pending",
        );
      }
      // Charged or about to be: replacing it would throw a paid transcript away.
      if (version.finishingAt) throw transcriptBeingSavedError();
    }
    const superseded = await tx
      .update(schema.recordingTranscriptVersions)
      .set({
        state: "failed",
        errorCode: RECORDING_TRANSCRIPT_SUPERSEDED,
        processingOwner: null,
        processingStartedAt: null,
        completedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
          inArray(schema.recordingTranscriptVersions.state, ["queued", "processing"]),
        ),
      )
      .returning();
    for (const replaced of superseded) {
      await deletePieceResults(tx, input.workspaceId, replaced.id);
      await insertEvent(tx, recording, "recording.transcript.failed", {
        versionId: replaced.id,
        versionNumber: replaced.versionNumber,
        providerId: replaced.providerId,
        model: replaced.model,
        errorCode: replaced.errorCode,
      });
    }
    const [last] = await tx
      .select({ versionNumber: schema.recordingTranscriptVersions.versionNumber })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
        ),
      )
      .orderBy(desc(schema.recordingTranscriptVersions.versionNumber))
      .limit(1);
    const [version] = await tx
      .insert(schema.recordingTranscriptVersions)
      .values({
        id: input.versionId,
        accountId: recording.accountId,
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        versionNumber: (last?.versionNumber ?? 0) + 1,
        providerId: input.transcription.providerId,
        model: input.transcription.model,
        options: input.transcription.options,
        requestedBySubjectId: input.subjectId,
        creditAttribution: input.transcription.creditAttribution ?? null,
      })
      .returning();
    if (recording.state === "failed") {
      await tx
        .update(schema.recordings)
        .set({ state: "processing", updatedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.recordings.workspaceId, input.workspaceId),
            eq(schema.recordings.id, input.recordingId),
          ),
        );
    }
    return recordingTranscriptVersionView(version!);
  });
}

/** A transcript is just being charged and saved, so it can't be replaced. */
function transcriptBeingSavedError(): RecordingConflictError {
  return new RecordingConflictError(
    "The transcript being made is just being saved; try again in a moment",
    "transcript_pending",
  );
}

/**
 * Marks a version as being charged and saved, if this owner still holds its
 * lease; false when a newer version replaced it. From then on it is never
 * replaced, so a version that is charged is also kept.
 */
export async function beginRecordingTranscriptFinish(
  db: Database,
  input: RecordingActor & { versionId: string; processingOwner: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const marked = await tx
      .update(schema.recordingTranscriptVersions)
      .set({ finishingAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      )
      .returning({ id: schema.recordingTranscriptVersions.id });
    return marked.length > 0;
  });
}

/** Refuses transcribing a meeting imported as text again: it has no audio. */
export function importedRecordingNoAudioError(): RecordingConflictError {
  return new RecordingConflictError(
    "This meeting was imported as text, so it has no audio to transcribe again.",
    "no_audio",
  );
}

/** Refuses transcribing a meeting again once its audio was deleted. */
export function recordingAudioDeletedError(): RecordingConflictError {
  return new RecordingConflictError(
    "This meeting's audio was deleted, so it can't be transcribed again.",
    "audio_deleted",
  );
}

/** Whether a meeting was imported as text: its transcript is an import, and it has no audio. */
async function recordingWasImported(tx: Database, recording: RecordingRow): Promise<boolean> {
  const [imported] = await tx
    .select({ id: schema.recordingTranscriptVersions.id })
    .from(schema.recordingTranscriptVersions)
    .where(
      and(
        eq(schema.recordingTranscriptVersions.workspaceId, recording.workspaceId),
        eq(schema.recordingTranscriptVersions.recordingId, recording.id),
        eq(schema.recordingTranscriptVersions.providerId, RECORDING_IMPORT_PROVIDER_ID),
        eq(schema.recordingTranscriptVersions.model, RECORDING_IMPORT_MODEL),
      ),
    )
    .limit(1);
  return imported !== undefined;
}

export type ImportRecordingTranscriptInput = RecordingActor & {
  accountId: string;
  recordingId: string;
  /** The id of the meeting's one transcript version. */
  versionId: string;
  /** Without one the meeting is named after when it started. */
  title?: string | undefined;
  startedAt?: Date | undefined;
  visibility: RecordingVisibility;
  externalRef?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  language?: string | undefined;
  /** In start order, each with its end (importedRecordingTranscriptSegments). */
  segments: readonly ImportedRecordingTranscriptSegment[];
};

/**
 * Make a meeting from a transcript that already exists, in one transaction:
 * a ready meeting with no tracks, one complete current transcript version
 * marked as imported, its segments, one speaker per distinct name (named as
 * given, as a person would), and `recording.started` and
 * `recording.transcript.ready`. Importing the same id again returns it
 * unchanged; an id another recording uses is a conflict.
 */
export async function importRecordingTranscript(
  db: Database,
  input: ImportRecordingTranscriptInput,
): Promise<{ recording: Recording; version: RecordingTranscriptVersion; created: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const startedAt = input.startedAt ?? new Date();
    const durationMilliseconds = input.segments.reduce(
      (longest, segment) => Math.max(longest, segment.endMilliseconds),
      0,
    );
    const options = input.language ? { language: input.language } : {};
    const inserted = await tx
      .insert(schema.recordings)
      .values({
        id: input.recordingId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        ownerSubjectId: input.subjectId,
        purpose: "meeting",
        visibility: toVisibility(input.visibility),
        title: input.title ?? defaultTitle(startedAt),
        titleSource: input.title === undefined ? "default" : "person",
        state: "ready",
        startedAt,
        captureEndedAt: new Date(startedAt.getTime() + durationMilliseconds),
        durationMilliseconds,
        externalRef: input.externalRef ?? null,
        metadata: input.metadata ?? {},
        transcription: options,
      })
      .onConflictDoNothing({ target: schema.recordings.id })
      .returning();
    const created = inserted.length > 0;
    if (created) {
      const recording = inserted[0]!;
      const labels = new Map<string, string>();
      const segments = input.segments.map((segment) => {
        let speakerLabel: string | null = null;
        if (segment.speaker) {
          speakerLabel =
            labels.get(segment.speaker) ?? recordingImportedSpeakerLabel(labels.size + 1);
          labels.set(segment.speaker, speakerLabel);
        }
        return {
          startMilliseconds: segment.startMilliseconds,
          endMilliseconds: segment.endMilliseconds,
          trackNumber: null,
          speakerLabel,
          text: segment.text,
        };
      });
      const languages = input.language ? [input.language] : [];
      const [version] = await tx
        .insert(schema.recordingTranscriptVersions)
        .values({
          id: input.versionId,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          recordingId: recording.id,
          versionNumber: 1,
          providerId: RECORDING_IMPORT_PROVIDER_ID,
          model: RECORDING_IMPORT_MODEL,
          options,
          state: "complete",
          isCurrent: true,
          languages,
          diarized: false,
          diarization: "none",
          audioMilliseconds: durationMilliseconds,
          segmentCount: segments.length,
          costUsdMicros: null,
          requestedBySubjectId: input.subjectId,
          completedAt: sql`clock_timestamp()`,
        })
        .returning();
      await insertTranscriptSegments(tx, recording, version!.id, segments);
      // In batches, like the segments: every segment may name its own speaker.
      const named = [...labels];
      for (let offset = 0; offset < named.length; offset += 500) {
        await tx.insert(schema.recordingSpeakerAssignments).values(
          named.slice(offset, offset + 500).map(([displayName, speakerLabel]) => ({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            recordingId: recording.id,
            versionId: version!.id,
            speakerLabel,
            personId: null,
            displayName,
            source: "confirmed" as const,
            assignedBySubjectId: input.subjectId,
          })),
        );
      }
      await insertEvent(tx, recording, "recording.started", {
        startedAt: startedAt.toISOString(),
        trackCount: 0,
      });
      // Finished as soon as it starts, so whatever waits for a meeting to end
      // treats an imported one like a recorded one.
      await insertEvent(tx, recording, "recording.finished", {
        durationMilliseconds,
        versionId: version!.id,
      });
      await insertEvent(tx, recording, "recording.transcript.ready", {
        versionId: version!.id,
        versionNumber: version!.versionNumber,
        providerId: version!.providerId,
        model: version!.model,
        segmentCount: segments.length,
        languages,
        previousVersionId: null,
      });
    }
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    // A reused id that belongs to another workspace or person is invisible here.
    if (!row || row.ownerSubjectId !== input.subjectId || row.state === "deleting") {
      throw new RecordingConflictError("This recording id is already used", "recording_id_taken");
    }
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    const [version] = await tx
      .select()
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, row.id),
          eq(schema.recordingTranscriptVersions.versionNumber, 1),
        ),
      );
    // The id is a recorded meeting's or a dictation's, not an imported one.
    if (row.purpose !== "meeting" || !version || !recordingTranscriptImported(version)) {
      throw new RecordingConflictError(
        "This recording id is already used by a recording that wasn't imported",
        "recording_id_taken",
      );
    }
    return { recording: recording!, version: recordingTranscriptVersionView(version), created };
  });
}

export async function listRecordingTranscriptVersions(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<RecordingTranscriptVersion[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [recording] = await tx
      .select({ id: schema.recordings.id })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
          ne(schema.recordings.state, "deleting"),
        ),
      );
    if (!recording) throw new RecordingNotFoundError();
    const rows = await tx
      .select()
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
        ),
      )
      .orderBy(desc(schema.recordingTranscriptVersions.versionNumber));
    return rows.map(recordingTranscriptVersionView);
  });
}

/** Everything a transcription worker needs for one version. */
export type RecordingTranscriptionJob = {
  recording: Recording;
  version: RecordingTranscriptVersion;
  /** Who a deployment-funded transcript is billed to; null for versions made before 0962. */
  creditAttribution: CreditDebitAttribution | null;
  chunks: RecordingChunk[];
  processingOwner: string;
  /** How long the version waited before its first attempt; null on later attempts. */
  queuedMilliseconds: number | null;
  /**
   * Which attempt at this version this claim is, from 1. It counts every
   * claim, also those of a workflow started again, so each attempt can ask
   * the provider afresh under its own request identity.
   */
  attempt: number;
};

/**
 * Lease a queued version for processing. Returns null when the version is
 * finished, gone, or leased by a live attempt. The same processing owner
 * (one workflow) may take its own lease back after a crash.
 */
export async function claimRecordingTranscriptVersion(
  db: Database,
  input: RecordingActor & {
    versionId: string;
    processingOwner: string;
    leaseSeconds: number;
  },
): Promise<RecordingTranscriptionJob | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [claimed] = await tx
      .update(schema.recordingTranscriptVersions)
      .set({
        state: "processing",
        processingOwner: input.processingOwner,
        processingStartedAt: sql`clock_timestamp()`,
        attemptCount: sql`${schema.recordingTranscriptVersions.attemptCount} + 1`,
      })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          or(
            eq(schema.recordingTranscriptVersions.state, "queued"),
            and(
              eq(schema.recordingTranscriptVersions.state, "processing"),
              or(
                eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
                sql`${schema.recordingTranscriptVersions.processingStartedAt} < clock_timestamp() - make_interval(secs => ${input.leaseSeconds})`,
              ),
            ),
          ),
        ),
      )
      .returning();
    if (!claimed) return null;
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, claimed.recordingId),
        ),
      );
    if (!row || row.state === "deleting") return null;
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    const chunks = await tx
      .select()
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, claimed.recordingId),
        ),
      )
      .orderBy(asc(schema.recordingChunks.trackNumber), asc(schema.recordingChunks.chunkNumber));
    return {
      recording: recording!,
      version: recordingTranscriptVersionView(claimed),
      creditAttribution: CreditDebitAttribution.safeParse(claimed.creditAttribution).data ?? null,
      chunks,
      processingOwner: input.processingOwner,
      queuedMilliseconds:
        claimed.attemptCount === 1 && claimed.processingStartedAt
          ? Math.max(0, claimed.processingStartedAt.getTime() - claimed.createdAt.getTime())
          : null,
      attempt: claimed.attemptCount,
    };
  });
}

/** Give a leased version back to the queue after a retryable failure. */
export async function releaseRecordingTranscriptVersion(
  db: Database,
  input: RecordingActor & { versionId: string; processingOwner: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const released = await tx
      .update(schema.recordingTranscriptVersions)
      .set({ state: "queued", processingOwner: null, processingStartedAt: null })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      )
      .returning({ id: schema.recordingTranscriptVersions.id });
    return released.length > 0;
  });
}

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
async function insertTranscriptSegments(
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
async function memberPersonId(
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
async function relinkNotesToVersion(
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
async function effectiveTimedLabels(tx: Database, versionId: string): Promise<TimedLabel[]> {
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

/** Record that a version cannot be made. The recording fails only if it has no transcript. */
/** One piece of one track a provider already transcribed for a version still being made. */
export type RecordingTranscriptPieceResult = {
  trackNumber: number;
  pieceIndex: number;
  /** SHA-256 of what was asked; a result is reused only for the same question. */
  requestKey: string;
  result: Record<string, unknown>;
};

/**
 * Whether this owner still holds a version's lease: it is processing and
 * nobody replaced it. A worker that lost it stops instead of paying for
 * pieces it can never save.
 */
export async function recordingTranscriptVersionLeaseHeld(
  db: Database,
  input: RecordingActor & { versionId: string; processingOwner: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [held] = await tx
      .select({ id: schema.recordingTranscriptVersions.id })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      );
    return held !== undefined;
  });
}

/**
 * The pieces a version's earlier attempts already got back, so a retry
 * reuses them instead of asking and paying the provider again. Empty unless
 * the version is processing under this owner.
 */
export async function listRecordingTranscriptPieceResults(
  db: Database,
  input: RecordingActor & { versionId: string; processingOwner: string },
): Promise<RecordingTranscriptPieceResult[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    return await tx
      .select({
        trackNumber: schema.recordingTranscriptPieceResults.trackNumber,
        pieceIndex: schema.recordingTranscriptPieceResults.pieceIndex,
        requestKey: schema.recordingTranscriptPieceResults.requestKey,
        result: schema.recordingTranscriptPieceResults.result,
      })
      .from(schema.recordingTranscriptPieceResults)
      .innerJoin(
        schema.recordingTranscriptVersions,
        and(
          eq(
            schema.recordingTranscriptVersions.workspaceId,
            schema.recordingTranscriptPieceResults.workspaceId,
          ),
          eq(
            schema.recordingTranscriptVersions.id,
            schema.recordingTranscriptPieceResults.versionId,
          ),
        ),
      )
      .where(
        and(
          eq(schema.recordingTranscriptPieceResults.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptPieceResults.versionId, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      );
  });
}

/**
 * Keep a piece a provider transcribed, while the version is still being
 * made by this owner; a later answer for the same piece replaces it.
 * Returns whether it was kept.
 */
export async function saveRecordingTranscriptPieceResult(
  db: Database,
  input: RecordingActor & {
    versionId: string;
    processingOwner: string;
  } & RecordingTranscriptPieceResult,
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [version] = await tx
      .select({
        accountId: schema.recordingTranscriptVersions.accountId,
        recordingId: schema.recordingTranscriptVersions.recordingId,
      })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      )
      .for("share");
    if (!version) return false;
    await tx
      .insert(schema.recordingTranscriptPieceResults)
      .values({
        accountId: version.accountId,
        workspaceId: input.workspaceId,
        recordingId: version.recordingId,
        versionId: input.versionId,
        trackNumber: input.trackNumber,
        pieceIndex: input.pieceIndex,
        requestKey: input.requestKey,
        result: input.result,
      })
      .onConflictDoUpdate({
        target: [
          schema.recordingTranscriptPieceResults.versionId,
          schema.recordingTranscriptPieceResults.trackNumber,
          schema.recordingTranscriptPieceResults.pieceIndex,
        ],
        set: {
          requestKey: input.requestKey,
          result: input.result,
          createdAt: sql`clock_timestamp()`,
        },
      });
    return true;
  });
}

/** A finished version no longer needs the pieces kept for its retries. */
async function deletePieceResults(tx: Database, workspaceId: string, versionId: string) {
  await tx
    .delete(schema.recordingTranscriptPieceResults)
    .where(
      and(
        eq(schema.recordingTranscriptPieceResults.workspaceId, workspaceId),
        eq(schema.recordingTranscriptPieceResults.versionId, versionId),
      ),
    );
}

export async function failRecordingTranscriptVersion(
  db: Database,
  input: RecordingActor & { versionId: string; processingOwner: string; errorCode: string },
): Promise<RecordingTranscriptVersion | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [failed] = await tx
      .update(schema.recordingTranscriptVersions)
      .set({
        state: "failed",
        errorCode: input.errorCode.slice(0, 128),
        processingOwner: null,
        processingStartedAt: null,
        completedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      )
      .returning();
    if (!failed) return null;
    await deletePieceResults(tx, input.workspaceId, failed.id);
    const recording = await lockRecording(tx, input.workspaceId, failed.recordingId);
    const [current] = await tx
      .select({ id: schema.recordingTranscriptVersions.id })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, failed.recordingId),
          eq(schema.recordingTranscriptVersions.isCurrent, true),
        ),
      );
    let eventRecording = recording;
    if (!current) {
      const [updated] = await tx
        .update(schema.recordings)
        .set({ state: "failed", updatedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.recordings.workspaceId, input.workspaceId),
            eq(schema.recordings.id, failed.recordingId),
          ),
        )
        .returning();
      eventRecording = updated!;
    }
    await insertEvent(tx, eventRecording, "recording.transcript.failed", {
      versionId: failed.id,
      versionNumber: failed.versionNumber,
      providerId: failed.providerId,
      model: failed.model,
      errorCode: failed.errorCode,
    });
    return recordingTranscriptVersionView(failed);
  });
}

async function resolveVersion(
  tx: Database,
  workspaceId: string,
  recordingId: string,
  versionId: string | undefined,
): Promise<VersionRow> {
  const [recording] = await tx
    .select({ id: schema.recordings.id })
    .from(schema.recordings)
    .where(
      and(
        eq(schema.recordings.workspaceId, workspaceId),
        eq(schema.recordings.id, recordingId),
        ne(schema.recordings.state, "deleting"),
      ),
    );
  if (!recording) throw new RecordingNotFoundError();
  const conditions = [
    eq(schema.recordingTranscriptVersions.workspaceId, workspaceId),
    eq(schema.recordingTranscriptVersions.recordingId, recordingId),
  ];
  if (versionId) conditions.push(eq(schema.recordingTranscriptVersions.id, versionId));
  else conditions.push(eq(schema.recordingTranscriptVersions.isCurrent, true));
  const [version] = await tx
    .select()
    .from(schema.recordingTranscriptVersions)
    .where(and(...conditions));
  if (!version) throw new RecordingNotFoundError("Transcript not found");
  return version;
}

async function speakersFor(tx: Database, version: VersionRow): Promise<RecordingSpeaker[]> {
  return (await speakersForVersions(tx, version.workspaceId, [version])).get(version.id) ?? [];
}

/** Each version's speakers with their resolved names, in label order. */
async function speakersForVersions(
  tx: Database,
  workspaceId: string,
  versions: readonly VersionRow[],
): Promise<Map<string, RecordingSpeaker[]>> {
  const versionIds = versions.map((version) => version.id);
  const recordingIds = [...new Set(versions.map((version) => version.recordingId))];
  const [labelRows, overrideRows, assignments, tracks] = await Promise.all([
    tx
      .selectDistinct({
        versionId: schema.recordingTranscriptSegments.versionId,
        label: schema.recordingTranscriptSegments.speakerLabel,
      })
      .from(schema.recordingTranscriptSegments)
      .where(
        and(
          inArray(schema.recordingTranscriptSegments.versionId, versionIds),
          isNotNull(schema.recordingTranscriptSegments.speakerLabel),
        ),
      ),
    tx
      .selectDistinct({
        versionId: schema.recordingSegmentEdits.versionId,
        label: schema.recordingSegmentEdits.speakerLabel,
      })
      .from(schema.recordingSegmentEdits)
      .where(inArray(schema.recordingSegmentEdits.versionId, versionIds)),
    tx
      .select({
        versionId: schema.recordingSpeakerAssignments.versionId,
        label: schema.recordingSpeakerAssignments.speakerLabel,
        personId: schema.recordingSpeakerAssignments.personId,
        displayName: schema.recordingSpeakerAssignments.displayName,
        source: schema.recordingSpeakerAssignments.source,
        confidence: schema.recordingSpeakerAssignments.confidence,
        personName: schema.recordingPeople.displayName,
      })
      .from(schema.recordingSpeakerAssignments)
      .leftJoin(
        schema.recordingPeople,
        and(
          eq(schema.recordingPeople.workspaceId, schema.recordingSpeakerAssignments.workspaceId),
          eq(schema.recordingPeople.id, schema.recordingSpeakerAssignments.personId),
        ),
      )
      .where(inArray(schema.recordingSpeakerAssignments.versionId, versionIds)),
    tx
      .select({
        recordingId: schema.recordingTracks.recordingId,
        trackNumber: schema.recordingTracks.trackNumber,
        source: schema.recordingTracks.source,
      })
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, workspaceId),
          inArray(schema.recordingTracks.recordingId, recordingIds),
        ),
      ),
  ]);
  const speakers = new Map<string, RecordingSpeaker[]>();
  for (const version of versions) {
    const labels = new Set<string>();
    for (const row of [...labelRows, ...overrideRows]) {
      if (row.versionId === version.id && row.label) labels.add(row.label);
    }
    const byLabel = new Map(
      assignments
        .filter((assignment) => assignment.versionId === version.id)
        .map((assignment) => [assignment.label, assignment]),
    );
    const versionTracks = tracks.filter((track) => track.recordingId === version.recordingId);
    speakers.set(
      version.id,
      [...labels].sort(compareSpeakerLabels).map((label) => {
        const assignment = byLabel.get(label);
        return {
          label,
          name:
            assignment?.personName ??
            assignment?.displayName ??
            defaultRecordingSpeakerName(label, versionTracks),
          personId: assignment?.personId ?? null,
          source: assignment?.source ?? null,
          confidence: assignment?.confidence ?? null,
        };
      }),
    );
  }
  return speakers;
}

function compareSpeakerLabels(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true });
}

/** One page of a transcript, with speaker names and segment overrides applied. */
export async function getRecordingTranscriptPage(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    versionId?: string | undefined;
    /** Segment index to continue after; omitted starts at the beginning. */
    after?: number | undefined;
    /** Only segments still running at or after this point of the recording. */
    fromMilliseconds?: number | undefined;
    /** Only segments that start before this point of the recording. */
    toMilliseconds?: number | undefined;
    limit?: number | undefined;
  },
): Promise<RecordingTranscriptPage> {
  const limit = Math.min(Math.max(input.limit ?? 500, 1), 2_000);
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const version = await resolveVersion(tx, input.workspaceId, input.recordingId, input.versionId);
    const conditions = [eq(schema.recordingTranscriptSegments.versionId, version.id)];
    if (input.after !== undefined)
      conditions.push(gt(schema.recordingTranscriptSegments.segmentIndex, input.after));
    if (input.fromMilliseconds !== undefined)
      conditions.push(
        gt(schema.recordingTranscriptSegments.endMilliseconds, input.fromMilliseconds),
      );
    if (input.toMilliseconds !== undefined)
      conditions.push(
        lt(schema.recordingTranscriptSegments.startMilliseconds, input.toMilliseconds),
      );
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
      .where(and(...conditions))
      .orderBy(asc(schema.recordingTranscriptSegments.segmentIndex))
      .limit(limit + 1);
    const segments: RecordingTranscriptSegment[] = rows.slice(0, limit);
    return {
      version: recordingTranscriptVersionView(version),
      speakers: await speakersFor(tx, version),
      segments,
      nextAfter: rows.length > limit ? (segments.at(-1)?.index ?? null) : null,
    };
  });
}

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

/**
 * The built-in meeting summary (docs/recordings.md, "Built-in summary"): Opengeni's own
 * chat that writes a meeting's notes once its transcript is ready. It is
 * created by this service, for exactly one meeting, with exactly these tools,
 * and `createSession` refuses any other session claiming to be one.
 */
export const MEETING_SUMMARY_SUBJECT_ID = "meeting-summary";
export const MEETING_SUMMARY_POLICY_ROLE = "meeting_summary";
/** Session metadata naming the one meeting a summary chat may read and write. */
export const MEETING_SUMMARY_RECORDING_METADATA_KEY = "meetingSummaryRecordingId";
export const MEETING_SUMMARY_TOOLS = ["meeting_read", "meeting_notes_save"] as const;

/** Session states in which a summary chat is still on its way to writing the notes. */
const SUMMARY_WRITING_STATUSES = new Set(["queued", "running", "recovering", "waiting_capacity"]);
const SUMMARY_FAILED_STATUSES = new Set(["failed", "cancelled"]);

/**
 * What the built-in summary is doing for a meeting, for its page: whether the
 * workspace writes notes automatically, and the newest summary chat of this
 * meeting the reader can see, with whether it is still writing, has finished
 * or failed. A finished chat may have written nothing (it found nothing worth
 * noting). Read only for the meeting's page; agents read notes, not this.
 */
export async function meetingSummaryStatus(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<RecordingNotesSummary> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [workspace] = await tx
      .select({ settings: schema.workspaces.settings })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, input.workspaceId));
    const settings = workspace?.settings as { recordings?: { autoSummary?: unknown } } | undefined;
    const [session] = await tx
      .select({
        id: schema.sessions.id,
        status: schema.sessions.status,
        createdAt: schema.sessions.createdAt,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.createdByKind, "service"),
          eq(schema.sessions.createdBySubjectId, MEETING_SUMMARY_SUBJECT_ID),
          eq(schema.sessions.policyRole, MEETING_SUMMARY_POLICY_ROLE),
          sql`${schema.sessions.metadata} ->> ${MEETING_SUMMARY_RECORDING_METADATA_KEY} = ${input.recordingId}`,
          isNull(schema.sessions.parentSessionId),
          isNull(schema.sessions.archivedAt),
        ),
      )
      .orderBy(desc(schema.sessions.createdAt))
      .limit(1);
    return {
      automatic: settings?.recordings?.autoSummary !== false,
      chat: session
        ? {
            sessionId: session.id,
            state: SUMMARY_WRITING_STATUSES.has(session.status)
              ? "writing"
              : SUMMARY_FAILED_STATUSES.has(session.status)
                ? "failed"
                : "finished",
            startedAt: session.createdAt.toISOString(),
          }
        : null,
    };
  });
}

/**
 * The built-in summary chats of a meeting that nobody has written in and that
 * are not archived yet. A deleted meeting's summary chat has nothing left to
 * read, so the deletion archives these; a chat someone wrote in is theirs and
 * stays. Read as the meeting's owner, who sees its Only me summary chat.
 */
export async function listUntouchedMeetingSummarySessions(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<string[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const rows = await tx
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.createdByKind, "service"),
          eq(schema.sessions.createdBySubjectId, MEETING_SUMMARY_SUBJECT_ID),
          eq(schema.sessions.policyRole, MEETING_SUMMARY_POLICY_ROLE),
          sql`${schema.sessions.metadata} ->> ${MEETING_SUMMARY_RECORDING_METADATA_KEY} = ${input.recordingId}`,
          isNull(schema.sessions.parentSessionId),
          isNull(schema.sessions.archivedAt),
          isNull(schema.sessions.contentArchiveState),
          sql`not exists (
            select 1 from ${schema.sessionTurns}
            where ${schema.sessionTurns.workspaceId} = ${schema.sessions.workspaceId}
              and ${schema.sessionTurns.sessionId} = ${schema.sessions.id}
              and ${schema.sessionTurns.initiatorKind} <> 'service')`,
        ),
      );
    return rows.map((row) => row.id);
  });
}

export type MeetingSummaryCandidate =
  | {
      start: true;
      recording: {
        id: string;
        title: string;
        titleSource: RecordingTitleSource;
        ownerSubjectId: string;
        visibility: RecordingVisibility;
      };
      /**
       * The revision of the notes this summary replaces: notes an earlier
       * built-in summary wrote that nobody has touched since. Null when the
       * meeting has no notes yet.
       */
      replacesRevision: number | null;
    }
  | {
      start: false;
      reason: "not_a_meeting" | "not_current" | "no_speech" | "turned_off" | "has_notes";
    };

/**
 * Whether a just-completed transcript version should start the built-in
 * summary: a meeting (not a dictation or an agent's browser recording) whose
 * shown transcript is this version and has something said in it, in a
 * workspace that has not turned it off (`settings.recordings.autoSummary:
 * false`), with no notes saved yet. A transcript with no lines (a muted
 * microphone, or silence) starts nothing: the meeting keeps its default name
 * and shows that no speech was found, with no notes and no notes chat. It
 * does not guess whether an automation will write notes: whatever saves notes
 * first keeps them, because the summary only saves the first notes.
 *
 * A re-run also starts it when the notes are an earlier built-in summary's
 * that nobody has touched: last saved by a summary chat of this meeting in
 * which no person or other agent ever started a turn. Those notes describe the
 * transcript the re-run replaced, so the new summary writes them again. Notes
 * a person edited, an automation wrote, or someone talked to the notes chat
 * about are kept.
 */
export async function meetingSummaryCandidate(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    versionId: string;
  },
): Promise<MeetingSummaryCandidate> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [recording] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    if (!recording || recording.purpose !== "meeting" || recording.state === "deleting") {
      return { start: false, reason: "not_a_meeting" };
    }
    const [version] = await tx
      .select({
        id: schema.recordingTranscriptVersions.id,
        segmentCount: schema.recordingTranscriptVersions.segmentCount,
      })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, recording.id),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "complete"),
          eq(schema.recordingTranscriptVersions.isCurrent, true),
        ),
      );
    if (!version) return { start: false, reason: "not_current" };
    if (version.segmentCount === 0) return { start: false, reason: "no_speech" };
    const [workspace] = await tx
      .select({ settings: schema.workspaces.settings })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, input.workspaceId));
    const settings = workspace?.settings as { recordings?: { autoSummary?: unknown } } | undefined;
    if (settings?.recordings?.autoSummary === false) return { start: false, reason: "turned_off" };
    const [notes] = await tx
      .select({
        revision: schema.recordingNotes.revision,
        sessionId: schema.recordingNotes.updatedBySessionId,
      })
      .from(schema.recordingNotes)
      .where(
        and(
          eq(schema.recordingNotes.workspaceId, input.workspaceId),
          eq(schema.recordingNotes.recordingId, recording.id),
          eq(schema.recordingNotes.kind, "notes"),
        ),
      );
    // Any other saved notes, even cleared ones, are kept.
    if (notes && !(await untouchedSummaryNotes(tx, recording, notes.sessionId))) {
      return { start: false, reason: "has_notes" };
    }
    return {
      start: true,
      recording: {
        id: recording.id,
        title: recording.title,
        titleSource: recording.titleSource,
        ownerSubjectId: recording.ownerSubjectId,
        visibility: fromVisibility(recording.visibility),
      },
      replacesRevision: notes?.revision ?? null,
    };
  });
}

/**
 * Whether notes last saved by this chat are a built-in summary's own, never
 * touched: the chat is one this meeting's summary created, and every turn in
 * it was the service's (its first message, or upkeep such as compaction),
 * none a person's or another agent's.
 */
async function untouchedSummaryNotes(
  tx: Database,
  recording: RecordingRow,
  sessionId: string | null,
): Promise<boolean> {
  if (!sessionId) return false;
  const [session] = await tx
    .select({
      createdByKind: schema.sessions.createdByKind,
      createdBySubjectId: schema.sessions.createdBySubjectId,
      policyRole: schema.sessions.policyRole,
      metadata: schema.sessions.metadata,
    })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, recording.workspaceId),
        eq(schema.sessions.id, sessionId),
      ),
    );
  if (
    !session ||
    session.createdByKind !== "service" ||
    session.createdBySubjectId !== MEETING_SUMMARY_SUBJECT_ID ||
    session.policyRole !== MEETING_SUMMARY_POLICY_ROLE ||
    session.metadata[MEETING_SUMMARY_RECORDING_METADATA_KEY] !== recording.id
  ) {
    return false;
  }
  const [touched] = await tx
    .select({ id: schema.sessionTurns.id })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, recording.workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        ne(schema.sessionTurns.initiatorKind, "service"),
      ),
    )
    .limit(1);
  return !touched;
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

export async function listRecordingPeople(
  db: Database,
  input: RecordingActor & { query?: string | undefined; limit?: number | undefined },
): Promise<RecordingPerson[]> {
  const limit = Math.min(Math.max(input.limit ?? 200, 1), 500);
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const conditions = [eq(schema.recordingPeople.workspaceId, input.workspaceId)];
    const query = input.query?.trim();
    if (query) {
      const pattern = `%${query.replace(/[\\%_]/gu, (match) => `\\${match}`)}%`;
      conditions.push(sql`${schema.recordingPeople.displayName} ILIKE ${pattern}`);
    }
    const rows = await tx
      .select()
      .from(schema.recordingPeople)
      .where(and(...conditions))
      .orderBy(asc(schema.recordingPeople.displayName), asc(schema.recordingPeople.id))
      .limit(limit);
    const learned = await voiceprintUpdates(
      tx,
      input.workspaceId,
      rows.filter((row) => row.voiceConsent).map((row) => row.id),
    );
    return rows.map((row) => personView(row, learned.get(row.id)));
  });
}

/**
 * The people in the workspace's speaker directory whose name is exactly
 * `name`, ignoring case, surrounding spaces and runs of spaces. At most two
 * ids come back: enough to tell one person from namesakes.
 */
export async function recordingPeopleNamed(
  db: Database,
  input: RecordingActor & { name: string },
): Promise<string[]> {
  const name = input.name.replace(/\s+/gu, " ").trim();
  if (!name) return [];
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const rows = await tx
      .select({ id: schema.recordingPeople.id })
      .from(schema.recordingPeople)
      .where(
        and(
          eq(schema.recordingPeople.workspaceId, input.workspaceId),
          sql`lower(btrim(regexp_replace(${schema.recordingPeople.displayName}, '\\s+', ' ', 'g'))) = lower(${name})`,
        ),
      )
      .orderBy(asc(schema.recordingPeople.id))
      .limit(2);
    return rows.map((row) => row.id);
  });
}

/**
 * Add a person to the workspace's speaker directory. A member or an
 * external reference that already has a person returns that person.
 */
export async function createRecordingPerson(
  db: Database,
  input: RecordingActor & {
    accountId: string;
    personId: string;
    displayName: string;
    email?: string | undefined;
    memberSubjectId?: string | undefined;
    externalRef?: string | undefined;
  },
): Promise<{ person: RecordingPerson; created: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const inserted = await tx
      .insert(schema.recordingPeople)
      .values({
        id: input.personId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        displayName: input.displayName,
        email: input.email ?? null,
        memberSubjectId: input.memberSubjectId ?? null,
        externalRef: input.externalRef ?? null,
        createdBySubjectId: input.subjectId,
      })
      .onConflictDoNothing()
      .returning();
    if (inserted[0]) return { person: personView(inserted[0]), created: true };
    const matches = [eq(schema.recordingPeople.id, input.personId)];
    if (input.memberSubjectId)
      matches.push(eq(schema.recordingPeople.memberSubjectId, input.memberSubjectId));
    if (input.externalRef) matches.push(eq(schema.recordingPeople.externalRef, input.externalRef));
    const [existing] = await tx
      .select()
      .from(schema.recordingPeople)
      .where(and(eq(schema.recordingPeople.workspaceId, input.workspaceId), or(...matches)))
      .limit(1);
    if (!existing) {
      throw new RecordingConflictError("This person id is already used", "person_id_taken");
    }
    return { person: personView(existing), created: false };
  });
}

async function lockPerson(tx: Database, workspaceId: string, personId: string): Promise<PersonRow> {
  const [person] = await tx
    .select()
    .from(schema.recordingPeople)
    .where(
      and(
        eq(schema.recordingPeople.workspaceId, workspaceId),
        eq(schema.recordingPeople.id, personId),
      ),
    )
    .for("update");
  if (!person) throw new RecordingNotFoundError("Person not found");
  return person;
}

/**
 * Agree to have a person's voice remembered, then learn it from every
 * speaker already confirmed as them. A member agrees only for themselves
 * (`self`); for someone outside the workspace, the caller attests that they
 * agreed (`attested`). The caller checks the workspace recognizes voices.
 */
export async function rememberRecordingPersonVoice(
  db: Database,
  input: RecordingActor & { personId: string; consent: "self" | "attested" },
): Promise<RecordingPerson> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const person = await lockPerson(tx, input.workspaceId, input.personId);
    if (person.memberSubjectId) {
      if (input.consent !== "self" || person.memberSubjectId !== input.subjectId) {
        throw new RecordingForbiddenError(
          `Only ${person.displayName} can agree to have their voice remembered`,
        );
      }
    } else if (input.consent !== "attested") {
      throw new RecordingForbiddenError(
        "Confirm that this person agreed to have their voice remembered",
      );
    }
    const [updated] = await tx
      .update(schema.recordingPeople)
      .set({
        voiceConsent: input.consent,
        voiceConsentBySubjectId: input.subjectId,
        voiceConsentedAt: person.voiceConsentedAt ?? sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(schema.recordingPeople.id, person.id))
      .returning();
    await learnConfirmedVoices(tx, { workspaceId: input.workspaceId, personId: person.id });
    const learned = await voiceprintUpdates(tx, input.workspaceId, [person.id]);
    return personView(updated!, learned.get(person.id));
  });
}

/**
 * Forget a person's voice and withdraw their agreement. Members decide for
 * themselves; anyone in the workspace may forget someone from outside it.
 */
export async function forgetRecordingPersonVoice(
  db: Database,
  input: RecordingActor & { personId: string },
): Promise<RecordingPerson> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const person = await lockPerson(tx, input.workspaceId, input.personId);
    if (person.memberSubjectId && person.memberSubjectId !== input.subjectId) {
      throw new RecordingForbiddenError(`Only ${person.displayName} can forget their own voice`);
    }
    await forgetPersonVoice(tx, { workspaceId: input.workspaceId, personId: person.id });
    const [updated] = await tx
      .select()
      .from(schema.recordingPeople)
      .where(eq(schema.recordingPeople.id, person.id));
    return personView(updated!);
  });
}

/**
 * Forget every voice in the workspace, for when it stops recognizing
 * voices: voiceprints, stored speaker voices, turned-down suggestions and
 * every agreement.
 */
export async function forgetWorkspaceRecordingVoices(
  db: Database,
  input: RecordingActor,
): Promise<void> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    await tx
      .delete(schema.recordingVoiceprints)
      .where(eq(schema.recordingVoiceprints.workspaceId, input.workspaceId));
    await tx
      .delete(schema.recordingSpeakerVoices)
      .where(eq(schema.recordingSpeakerVoices.workspaceId, input.workspaceId));
    await tx
      .delete(schema.recordingVoiceRejections)
      .where(eq(schema.recordingVoiceRejections.workspaceId, input.workspaceId));
    await tx
      .update(schema.recordingPeople)
      .set({
        voiceConsent: null,
        voiceConsentBySubjectId: null,
        voiceConsentedAt: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordingPeople.workspaceId, input.workspaceId),
          isNotNull(schema.recordingPeople.voiceConsent),
        ),
      );
  });
}

/** Work the recovery sweep restarts: a transcript version or a deletion. */
export type StalledRecordingWork = {
  kind: "transcript" | "deletion";
  accountId: string;
  workspaceId: string;
  recordingId: string;
  versionId: string | null;
  ownerSubjectId: string;
};

/**
 * Transcripts and deletions whose workflow may never have started, across
 * every workspace. Identity only; the caller restarts each workflow, which
 * does nothing when it is already running.
 */
export async function listStalledRecordingWork(
  db: Database,
  limit = 50,
): Promise<StalledRecordingWork[]> {
  const rows = await rawRows<{
    kind: "transcript" | "deletion";
    account_id: string;
    workspace_id: string;
    recording_id: string;
    version_id: string | null;
    owner_subject_id: string;
  }>(db, sql`select * from opengeni_private.list_stalled_recording_work_v1(${limit})`);
  return rows.map((row) => ({
    kind: row.kind,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    recordingId: row.recording_id,
    versionId: row.version_id,
    ownerSubjectId: row.owner_subject_id,
  }));
}

export type DueRecordingRetention = {
  /**
   * audio: delete the audio, keep the transcript. recording: delete the
   * meeting (or a dictation whose device never came back).
   * abandoned_capture: a meeting no device has sent audio for in seven days;
   * end it with the audio that arrived ({@link endAbandonedRecordingCapture}).
   */
  kind: "audio" | "recording" | "abandoned_capture";
  accountId: string;
  workspaceId: string;
  recordingId: string;
  ownerSubjectId: string;
};

/**
 * Meetings whose workspace retention has passed, and captures no device has
 * sent audio for in seven days, across every workspace. Identity only; the
 * caller acts on each as its owner.
 */
export async function listDueRecordingRetention(
  db: Database,
  limit = 50,
): Promise<DueRecordingRetention[]> {
  const rows = await rawRows<{
    kind: "audio" | "recording" | "abandoned_capture";
    account_id: string;
    workspace_id: string;
    recording_id: string;
    owner_subject_id: string;
  }>(db, sql`select * from opengeni_private.list_due_recording_retention_v1(${limit})`);
  return rows.map((row) => ({
    kind: row.kind,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    recordingId: row.recording_id,
    ownerSubjectId: row.owner_subject_id,
  }));
}

/** How long a capture may go without new audio before its device is no longer expected back. */
export const RECORDING_ABANDONED_CAPTURE_MILLISECONDS = 7 * 24 * 60 * 60 * 1_000;

/** An abandoned meeting that kept some of its audio: its owner can transcribe it. */
export const RECORDING_CAPTURE_INTERRUPTED = "capture_interrupted";
/** An abandoned meeting none of whose audio reached the server. */
export const RECORDING_NO_AUDIO_RECEIVED = "no_audio_received";

/**
 * End a meeting whose recording device never came back: still capturing, and
 * no audio for {@link RECORDING_ABANDONED_CAPTURE_MILLISECONDS}. Each track
 * keeps its uploaded pieces from the first up to the first one missing; the
 * rest (never uploaded, or after a gap) are dropped. The meeting becomes
 * `failed` with `capture_interrupted`, or `no_audio_received` when nothing
 * arrived, and has no transcript until its owner asks for one. Returns the
 * dropped pieces' object keys to delete, or null when there is nothing to do
 * (it is no longer capturing, or audio arrived since it was listed).
 */
export async function endAbandonedRecordingCapture(
  db: Database,
  input: RecordingActor & { recordingId: string; now?: Date },
): Promise<{ objectKeys: string[]; errorCode: string } | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.purpose !== "meeting" || recording.state !== "capturing") return null;
    const quietSince = new Date(
      (input.now ?? new Date()).getTime() - RECORDING_ABANDONED_CAPTURE_MILLISECONDS,
    );
    const chunks = await tx
      .select({
        trackNumber: schema.recordingChunks.trackNumber,
        chunkNumber: schema.recordingChunks.chunkNumber,
        state: schema.recordingChunks.state,
        byteLength: schema.recordingChunks.byteLength,
        startMilliseconds: schema.recordingChunks.startMilliseconds,
        durationMilliseconds: schema.recordingChunks.durationMilliseconds,
        objectKey: schema.recordingChunks.objectKey,
        createdAt: schema.recordingChunks.createdAt,
        uploadedAt: schema.recordingChunks.uploadedAt,
      })
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
        ),
      );
    const lastActivity = Math.max(
      recording.startedAt.getTime(),
      recording.updatedAt.getTime(),
      ...chunks.map((chunk) =>
        Math.max(chunk.createdAt.getTime(), chunk.uploadedAt?.getTime() ?? 0),
      ),
    );
    if (lastActivity >= quietSince.getTime()) return null;
    const tracks = await tx
      .select({ trackNumber: schema.recordingTracks.trackNumber })
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
        ),
      );
    const dropped: typeof chunks = [];
    let recordingDuration = 0;
    let kept = 0;
    for (const track of tracks) {
      const own = chunks
        .filter((chunk) => chunk.trackNumber === track.trackNumber)
        .sort((a, b) => a.chunkNumber - b.chunkNumber);
      let count = 0;
      while (own[count]?.chunkNumber === count && own[count]!.state === "uploaded") count += 1;
      const keep = own.slice(0, count);
      dropped.push(...own.slice(count));
      const duration = keep.reduce(
        (longest, chunk) => Math.max(longest, chunk.startMilliseconds + chunk.durationMilliseconds),
        0,
      );
      recordingDuration = Math.max(recordingDuration, duration);
      kept += count;
      await tx
        .update(schema.recordingTracks)
        .set({
          chunkCount: count,
          totalBytes: keep.reduce((sum, chunk) => sum + chunk.byteLength, 0),
          durationMilliseconds: duration,
        })
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, input.recordingId),
            eq(schema.recordingTracks.trackNumber, track.trackNumber),
          ),
        );
    }
    for (const chunk of dropped) {
      await tx
        .delete(schema.recordingChunks)
        .where(
          and(
            eq(schema.recordingChunks.workspaceId, input.workspaceId),
            eq(schema.recordingChunks.recordingId, input.recordingId),
            eq(schema.recordingChunks.trackNumber, chunk.trackNumber),
            eq(schema.recordingChunks.chunkNumber, chunk.chunkNumber),
          ),
        );
    }
    await saveUnrecordedStretches(tx, input.workspaceId, input.recordingId);
    const errorCode = kept > 0 ? RECORDING_CAPTURE_INTERRUPTED : RECORDING_NO_AUDIO_RECEIVED;
    const [ended] = await tx
      .update(schema.recordings)
      .set({
        state: "failed",
        captureEndedAt: new Date(recording.startedAt.getTime() + recordingDuration),
        durationMilliseconds: recordingDuration,
        errorCode,
        errorMessage:
          kept > 0
            ? "The device recording this meeting stopped sending audio, and the rest never arrived"
            : "No audio from this meeting reached the server",
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .returning();
    await insertEvent(tx, ended!, "recording.finished", {
      durationMilliseconds: recordingDuration,
      versionId: null,
      interrupted: true,
      errorCode,
    });
    return { objectKeys: dropped.map((chunk) => chunk.objectKey), errorCode };
  });
}

/**
 * A meeting's audio is being deleted, by retention or because its owner
 * asked: stamp it, so nothing plays or transcribes it from now on, and
 * return the audio objects to delete. Repeating it returns the same objects.
 *
 * For retention it is null when there is nothing to do (the meeting is gone,
 * being deleted, still being captured or transcribed). When its owner asks
 * (`requested`), each of those is an error instead, and only the owner may.
 */
export async function beginRecordingAudioExpiry(
  db: Database,
  input: RecordingActor & { recordingId: string; requested?: boolean },
): Promise<string[] | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .for("update");
    const nothingToDo = (refusal: () => Error) => {
      if (input.requested) throw refusal();
      return null;
    };
    if (!row || row.state === "deleting") return nothingToDo(() => new RecordingNotFoundError());
    if (input.requested && row.ownerSubjectId !== input.subjectId) {
      throw new RecordingForbiddenError();
    }
    if (row.purpose !== "meeting") {
      return nothingToDo(
        () => new RecordingConflictError("Only a meeting's audio can be deleted", "not_a_meeting"),
      );
    }
    if (row.state === "capturing") {
      return nothingToDo(
        () => new RecordingConflictError("This recording is still capturing", "still_capturing"),
      );
    }
    if (row.state !== "ready" && row.state !== "failed") {
      return nothingToDo(() => audioInUseError());
    }
    if (!row.audioDeletedAt) {
      const [pending] = await tx
        .select({ id: schema.recordingTranscriptVersions.id })
        .from(schema.recordingTranscriptVersions)
        .where(
          and(
            eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
            eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
            inArray(schema.recordingTranscriptVersions.state, ["queued", "processing"]),
          ),
        )
        .limit(1);
      if (pending) return nothingToDo(() => audioInUseError());
      await tx
        .update(schema.recordings)
        .set({ audioDeletedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.recordings.workspaceId, input.workspaceId),
            eq(schema.recordings.id, input.recordingId),
          ),
        );
    }
    const [chunks, tracks] = await Promise.all([
      tx
        .select({ objectKey: schema.recordingChunks.objectKey })
        .from(schema.recordingChunks)
        .where(
          and(
            eq(schema.recordingChunks.workspaceId, input.workspaceId),
            eq(schema.recordingChunks.recordingId, input.recordingId),
          ),
        ),
      tx
        .select({
          objectKey: schema.recordingTracks.preparedObjectKey,
          kind: schema.recordingTracks.kind,
          trackNumber: schema.recordingTracks.trackNumber,
        })
        .from(schema.recordingTracks)
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, input.recordingId),
          ),
        ),
    ]);
    return [
      ...new Set([
        ...chunks.map((chunk) => chunk.objectKey),
        ...tracks.flatMap((track) => (track.objectKey ? [track.objectKey] : [])),
        // Voice features from a scan the final transcript never collected.
        ...tracks.flatMap((track) =>
          track.kind === "video"
            ? []
            : [recordingSpeakerScanObjectKey({ ...input, trackNumber: track.trackNumber })],
        ),
      ]),
    ];
  });
}

/** A transcript is being made from the audio, so it can't be deleted yet. */
function audioInUseError(): RecordingConflictError {
  return new RecordingConflictError(
    "A transcript is being made from this meeting's audio; try again when it's done",
    "transcript_pending",
  );
}

/**
 * The audio objects are gone: drop the chunk rows and the tracks' pointers
 * at prepared audio, which also takes the meeting off the retention sweep.
 */
export async function completeRecordingAudioExpiry(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<void> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({ audioDeletedAt: schema.recordings.audioDeletedAt })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .for("update");
    if (!row?.audioDeletedAt) return;
    await tx
      .delete(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
        ),
      );
    await tx
      .update(schema.recordingTracks)
      .set({ preparedObjectKey: null, preparedBytes: null, preparedSha256: null })
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
        ),
      );
  });
}

// --- Images ------------------------------------------------------------------------------------
// Images pinned to a moment of a meeting (docs/recordings.md, "Images").

type ImageRow = typeof schema.recordingImages.$inferSelect;

/** A meeting image as the API shows it, before the API adds its short-lived link. */
export type RecordingImageRecord = Omit<RecordingImage, "url" | "urlExpiresAt"> & {
  objectKey: string;
};

function imageView(row: ImageRow): RecordingImageRecord {
  return {
    id: row.id,
    positionMilliseconds: row.positionMilliseconds,
    capturedAt: row.capturedAt.toISOString(),
    source: row.source,
    mimeType: row.mimeType as RecordingImage["mimeType"],
    byteLength: row.byteLength,
    width: row.width,
    height: row.height,
    context: (row.context as RecordingImageContext | null) ?? null,
    state: row.state,
    createdBy: row.createdBySubjectId,
    createdAt: row.createdAt.toISOString(),
    objectKey: row.objectKey,
  };
}

const IMAGE_EXTENSIONS: Record<RecordingImage["mimeType"], string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

/** Where an image's bytes are stored; the hash in the name keeps one id from naming two images. */
export function recordingImageObjectKey(input: {
  workspaceId: string;
  recordingId: string;
  imageId: string;
  sha256: string;
  mimeType: RecordingImage["mimeType"];
}): string {
  return `workspaces/${input.workspaceId}/recordings/${input.recordingId}/images/${input.imageId}-${input.sha256}.${IMAGE_EXTENSIONS[input.mimeType]}`;
}

export const RECORDING_IMAGES_PER_MEETING_MAX = 500;

/**
 * Reserve an image of a meeting, before its bytes are uploaded. The device
 * picks the image's id, so asking again returns the same image; asking with
 * other bytes for the same id is a conflict. Only the person who recorded the
 * meeting adds images, while it records or afterwards.
 */
export async function reserveRecordingImage(
  db: Database,
  input: RecordingActor & { recordingId: string; image: CreateRecordingImageRequest },
): Promise<RecordingImageRecord> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    if (recording.purpose !== "meeting") {
      throw new RecordingConflictError("Only meetings can hold images", "not_a_meeting");
    }
    const { image } = input;
    const [existing] = await tx
      .select()
      .from(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.id, image.imageId),
        ),
      );
    if (existing) {
      if (existing.sha256 !== image.sha256 || existing.byteLength !== image.byteLength) {
        throw new RecordingConflictError(
          "This image id is already used for other bytes",
          "image_changed",
        );
      }
      return imageView(existing);
    }
    const [{ count } = { count: 0 }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
        ),
      );
    if (count >= RECORDING_IMAGES_PER_MEETING_MAX) {
      throw new RecordingConflictError(
        `A meeting can hold at most ${RECORDING_IMAGES_PER_MEETING_MAX} images`,
        "too_many_images",
      );
    }
    const [row] = await tx
      .insert(schema.recordingImages)
      .values({
        accountId: recording.accountId,
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        id: image.imageId,
        positionMilliseconds: image.positionMilliseconds,
        capturedAt: image.capturedAt ? new Date(image.capturedAt) : sql`clock_timestamp()`,
        source: image.source,
        mimeType: image.mimeType,
        byteLength: image.byteLength,
        sha256: image.sha256,
        width: image.width ?? null,
        height: image.height ?? null,
        context: image.context ?? null,
        objectKey: recordingImageObjectKey({
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          imageId: image.imageId,
          sha256: image.sha256,
          mimeType: image.mimeType,
        }),
        createdBySubjectId: input.subjectId,
      })
      .returning();
    return imageView(row!);
  });
}

/**
 * One image of a meeting, pending or uploaded; for confirming and deleting
 * it, so only for the person who recorded the meeting.
 */
export async function getRecordingImage(
  db: Database,
  input: RecordingActor & { recordingId: string; imageId: string },
): Promise<RecordingImageRecord> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [recording] = await tx
      .select({ ownerSubjectId: schema.recordings.ownerSubjectId, state: schema.recordings.state })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    if (!recording || recording.state === "deleting") throw new RecordingNotFoundError();
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    const [row] = await tx
      .select()
      .from(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.id, input.imageId),
        ),
      );
    if (!row) throw new RecordingNotFoundError("Image not found");
    return imageView(row);
  });
}

async function imageCount(tx: Database, workspaceId: string, recordingId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.recordingImages)
    .where(
      and(
        eq(schema.recordingImages.workspaceId, workspaceId),
        eq(schema.recordingImages.recordingId, recordingId),
        eq(schema.recordingImages.state, "uploaded"),
      ),
    );
  return row?.count ?? 0;
}

/**
 * The image's bytes are stored (the API checked their size): it now shows
 * in the meeting. Confirming it again changes nothing.
 */
export async function markRecordingImageUploaded(
  db: Database,
  input: RecordingActor & { recordingId: string; imageId: string },
): Promise<RecordingImageRecord> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    const [updated] = await tx
      .update(schema.recordingImages)
      .set({ state: "uploaded", uploadedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.id, input.imageId),
          eq(schema.recordingImages.state, "pending"),
        ),
      )
      .returning();
    if (updated) {
      await insertEvent(tx, recording, "recording.images.updated", {
        imageId: input.imageId,
        imageChange: "added",
        imageCount: await imageCount(tx, input.workspaceId, input.recordingId),
      });
      return imageView(updated);
    }
    const [row] = await tx
      .select()
      .from(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.id, input.imageId),
        ),
      );
    if (!row) throw new RecordingNotFoundError("Image not found");
    return imageView(row);
  });
}

/** A meeting's uploaded images, in the order they appear in the recording. */
export async function listRecordingImages(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<RecordingImageRecord[]> {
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
      .from(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.state, "uploaded"),
        ),
      )
      .orderBy(
        asc(schema.recordingImages.positionMilliseconds),
        asc(schema.recordingImages.capturedAt),
        asc(schema.recordingImages.id),
      );
    return rows.map(imageView);
  });
}

/**
 * Remove an image from its meeting, once the caller deleted its bytes
 * (getRecordingImage names them). False when there was no such image.
 */
export async function deleteRecordingImage(
  db: Database,
  input: RecordingActor & { recordingId: string; imageId: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    const [deleted] = await tx
      .delete(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.id, input.imageId),
        ),
      )
      .returning({ state: schema.recordingImages.state });
    if (!deleted) return false;
    if (deleted.state === "uploaded") {
      await insertEvent(tx, recording, "recording.images.updated", {
        imageId: input.imageId,
        imageChange: "removed",
        imageCount: await imageCount(tx, input.workspaceId, input.recordingId),
      });
    }
    return true;
  });
}

/** The title every call recording has; calls are never listed, so it is never shown in a list. */
export const CALL_RECORDING_TITLE = "Voice call";
/**
 * How long ago a call's recording may say it started, by the caller's own
 * clock, when it is created; anything longer is cut to this. Only durations
 * cross the wire: the server sets the start on its own clock, so a device
 * clock that is off never shifts the call clock. Retention never reads it
 * (calls go a day after `created_at`).
 */
export const CALL_RECORDING_MAX_STARTED_AGO_MS = 10 * 60_000;

export type CreateCallRecordingInput = RecordingActor & {
  accountId: string;
  sessionId: string;
  /** The call: `session_realtime_modes.id`, owned by `subjectId` in `sessionId`. */
  realtimeId: string;
  recordingId: string;
  audioMimeType: string;
  /** How long ago the caller's capture started, on its own monotonic clock. */
  startedMillisecondsAgo?: number | undefined;
};

/**
 * Create the recording of one voice call, or return the one it has: one per
 * call, whichever id asked first. It is the caller's own (Only me), bound to
 * the chat and the call, with the microphone as track 0 and shared frames as
 * track 1 (one JPEG per chunk). Only the call's owner can create it.
 */
export async function createCallRecording(
  db: Database,
  input: CreateCallRecordingInput,
): Promise<{ recording: Recording; elapsedMilliseconds: number; created: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [mode] = await tx
      .select({
        id: schema.sessionRealtimeModes.id,
        ownerSubjectId: schema.sessionRealtimeModes.ownerSubjectId,
      })
      .from(schema.sessionRealtimeModes)
      .where(
        and(
          eq(schema.sessionRealtimeModes.workspaceId, input.workspaceId),
          eq(schema.sessionRealtimeModes.sessionId, input.sessionId),
          eq(schema.sessionRealtimeModes.id, input.realtimeId),
        ),
      )
      .limit(1);
    if (!mode) throw new RecordingNotFoundError("Voice call not found");
    if (mode.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    const startedAgo = Math.min(
      CALL_RECORDING_MAX_STARTED_AGO_MS,
      Math.max(0, Math.round(input.startedMillisecondsAgo ?? 0)),
    );
    // On the server's clock only: now, less how long the caller has been capturing.
    const startedAt = sql<Date>`clock_timestamp() - make_interval(secs => ${startedAgo / 1000})`;
    const inserted = await tx
      .insert(schema.recordings)
      .values({
        id: input.recordingId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        ownerSubjectId: input.subjectId,
        purpose: "call",
        visibility: toVisibility("private"),
        title: CALL_RECORDING_TITLE,
        titleSource: "app",
        startedAt,
        metadata: {},
        transcription: {},
        sessionId: input.sessionId,
        realtimeId: input.realtimeId,
      })
      // The id, or the call's one recording (recordings_call_realtime_uq).
      .onConflictDoNothing()
      .returning();
    const created = inserted.length > 0;
    if (created) {
      await tx.insert(schema.recordingTracks).values([
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          trackNumber: CALL_RECORDING_AUDIO_TRACK,
          kind: "audio" as const,
          source: "microphone" as const,
          mimeType: input.audioMimeType,
        },
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          trackNumber: CALL_RECORDING_FRAMES_TRACK,
          kind: "video" as const,
          source: "shared_video" as const,
          mimeType: CALL_RECORDING_FRAME_MIME_TYPE,
        },
      ]);
      // Calls are never announced: like a dictation, nothing outside the caller hears of one.
    }
    const [found] = await tx
      .select({
        row: schema.recordings,
        // The call clock now, on the server's clock: an adopting page anchors to it.
        elapsed: sql<string>`round(extract(epoch from (clock_timestamp() - ${schema.recordings.startedAt})) * 1000)::bigint`,
      })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.purpose, "call"),
          eq(schema.recordings.realtimeId, input.realtimeId),
        ),
      )
      .limit(1);
    const row = found?.row;
    if (!row || row.ownerSubjectId !== input.subjectId || row.state === "deleting") {
      throw new RecordingConflictError("This recording id is already used", "recording_id_taken");
    }
    if (row.sessionId !== input.sessionId) {
      throw new RecordingConflictError("This call belongs to another chat", "session_mismatch");
    }
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    // Where this call's recorder continues numbering: a reloaded page (or a
    // second one) must not reuse a number an earlier page reserved.
    const reserved = await tx
      .select({
        trackNumber: schema.recordingChunks.trackNumber,
        last: max(schema.recordingChunks.chunkNumber),
      })
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, row.id),
        ),
      )
      .groupBy(schema.recordingChunks.trackNumber);
    const next = new Map(reserved.map((track) => [track.trackNumber, (track.last ?? -1) + 1]));
    return {
      recording: {
        ...recording!,
        tracks: recording!.tracks.map((track) => ({
          ...track,
          nextChunkNumber: next.get(track.trackNumber) ?? 0,
        })),
      },
      elapsedMilliseconds: Math.max(0, Number(found!.elapsed)),
      created: created && row.id === input.recordingId,
    };
  });
}

/**
 * Take a transcribed dictation into a chat, once: the message its owner then
 * sends there names it, and carries a reference to its audio
 * (attachTakenDictationsToTurn). Any second take, into this chat or another,
 * is refused with `already_taken`, so its text is inserted once.
 */
export async function takeDictation(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    sessionId: string;
    /**
     * False where the workspace keeps no recording audio: the dictation is
     * not taken but deleted now (`taken: false`), as inserting its text
     * always did, so none of its audio stays behind.
     */
    keepAudio?: boolean | undefined;
    now?: Date | undefined;
  },
): Promise<{ taken: boolean; ownerSubjectId: string }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    if (recording.purpose !== "dictation") {
      throw new RecordingConflictError("Only a dictation can be taken", "purpose_mismatch");
    }
    if (recording.sessionId !== null) {
      throw new RecordingConflictError(
        "This dictation was already taken into a chat",
        "already_taken",
      );
    }
    if (input.keepAudio === false) {
      await markLockedRecordingDeleting(tx, recording);
      return { taken: false, ownerSubjectId: recording.ownerSubjectId };
    }
    const [session] = await tx
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    if (!session) throw new RecordingNotFoundError("Chat not found");
    await tx
      .update(schema.recordings)
      .set({ sessionId: input.sessionId, takenAt: input.now ?? new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    return { taken: true, ownerSubjectId: recording.ownerSubjectId };
  });
}

/** A dictation a message was spoken as. */
export type AttachedDictation = { recordingId: string; durationMilliseconds: number };

/**
 * Bind the dictations a message named (`recordingIds`, from its payload) to
 * its turn, and return those bound to it, in the order named. Only dictations
 * its owner took into this chat count, and each is carried by one turn only:
 * a dictation named by another message stays with that message. Atomic and
 * idempotent, so a turn that runs again gets the same list.
 */
export async function attachTakenDictationsToTurn(
  db: Database,
  input: RecordingActor & { sessionId: string; turnId: string; recordingIds: readonly string[] },
): Promise<AttachedDictation[]> {
  if (input.recordingIds.length === 0) return [];
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const named = and(
      eq(schema.recordings.workspaceId, input.workspaceId),
      inArray(schema.recordings.id, [...input.recordingIds]),
      eq(schema.recordings.sessionId, input.sessionId),
      eq(schema.recordings.purpose, "dictation"),
      eq(schema.recordings.ownerSubjectId, input.subjectId),
    );
    await tx
      .update(schema.recordings)
      .set({ attachedTurnId: input.turnId })
      .where(
        and(
          named,
          isNull(schema.recordings.attachedTurnId),
          ne(schema.recordings.state, "deleting"),
        ),
      );
    const rows = await tx
      .select({
        id: schema.recordings.id,
        durationMilliseconds: schema.recordings.durationMilliseconds,
      })
      .from(schema.recordings)
      .where(and(named, eq(schema.recordings.attachedTurnId, input.turnId)));
    const byId = new Map(rows.map((row) => [row.id, row.durationMilliseconds]));
    return input.recordingIds.flatMap((recordingId) => {
      const durationMilliseconds = byId.get(recordingId);
      return durationMilliseconds === undefined ? [] : [{ recordingId, durationMilliseconds }];
    });
  });
}

/** What the chat's agent is told about the recording of the call a hand-off came from. */
export type CallRecordingSummary = {
  recordingId: string;
  /** Where the hand-off fell on the call's clock, as the client stamped it; null when it did not. */
  atMilliseconds: number | null;
  /** Frames of a shared camera or screen were captured before the hand-off. */
  framesRecorded: boolean;
};

/**
 * The recording of a voice call in this chat, if its caller's client made
 * one, as it stood at `asOf` (when the hand-off message was admitted): the
 * same answer however late a retry asks. `callClockMs` is where the client
 * stamped the hand-off on the call's clock; the server never derives it from
 * its own time and the client's start, whose clocks may differ. Frames count
 * once the server confirmed them by `asOf` (a confirmed chunk stays so while
 * the recording lives); a reserved frame may still be refused, so it does not.
 */
export async function getCallRecordingSummary(
  db: Database,
  input: RecordingActor & {
    sessionId: string;
    realtimeId: string;
    asOf: Date;
    callClockMs: number | null;
  },
): Promise<CallRecordingSummary | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({ id: schema.recordings.id })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.purpose, "call"),
          eq(schema.recordings.realtimeId, input.realtimeId),
          eq(schema.recordings.sessionId, input.sessionId),
          eq(schema.recordings.ownerSubjectId, input.subjectId),
          ne(schema.recordings.state, "deleting"),
        ),
      )
      .limit(1);
    if (!row) return null;
    const atMilliseconds =
      input.callClockMs !== null && Number.isFinite(input.callClockMs) && input.callClockMs >= 0
        ? Math.floor(input.callClockMs)
        : null;
    const [frames] = await tx
      .select({ count: sql<number>`count(*)::integer` })
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, row.id),
          eq(schema.recordingChunks.trackNumber, CALL_RECORDING_FRAMES_TRACK),
          // Confirmed frames only: a reserved frame may still be refused.
          eq(schema.recordingChunks.state, "uploaded"),
          lte(schema.recordingChunks.uploadedAt, input.asOf),
          atMilliseconds === null
            ? undefined
            : lte(schema.recordingChunks.startMilliseconds, atMilliseconds),
        ),
      );
    return {
      recordingId: row.id,
      atMilliseconds,
      framesRecorded: Number(frames?.count ?? 0) > 0,
    };
  });
}

/** The most chunks of one recording the media tools read the index of. */
export const RECORDING_MEDIA_INDEX_MAX_CHUNKS = 50_000;

export type RecordingMediaIndex = {
  recordingId: string;
  purpose: RecordingRow["purpose"];
  state: RecordingRow["state"];
  startedAt: Date;
  tracks: Array<{
    trackNumber: number;
    kind: "audio" | "video";
    source: TrackRow["source"];
    mimeType: string;
    /** Uploaded chunks only, by chunk number. */
    chunks: Array<{
      chunkNumber: number;
      startMilliseconds: number;
      durationMilliseconds: number;
      /** Begins a new run: decoding a stretch starts at the run that holds it. */
      startsRun: boolean;
      byteLength: number;
      sha256: string;
      objectKey: string;
    }>;
  }>;
};

/**
 * One recording the chat's agent may fetch media from, with every uploaded
 * chunk's place on its clock. Only the turn's own person's recordings bound
 * to this chat: a call in it, or a dictation taken into it. Null otherwise,
 * and once the recording is being deleted.
 */
export async function readRecordingMediaIndex(
  db: Database,
  input: RecordingActor & { sessionId: string; recordingId: string },
): Promise<RecordingMediaIndex | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
          eq(schema.recordings.sessionId, input.sessionId),
          eq(schema.recordings.ownerSubjectId, input.subjectId),
          inArray(schema.recordings.purpose, ["call", "dictation"]),
          ne(schema.recordings.state, "deleting"),
        ),
      )
      .limit(1);
    if (!row) return null;
    const [tracks, chunks] = await Promise.all([
      tx
        .select()
        .from(schema.recordingTracks)
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, row.id),
          ),
        )
        .orderBy(asc(schema.recordingTracks.trackNumber)),
      tx
        .select({
          trackNumber: schema.recordingChunks.trackNumber,
          chunkNumber: schema.recordingChunks.chunkNumber,
          startMilliseconds: schema.recordingChunks.startMilliseconds,
          durationMilliseconds: schema.recordingChunks.durationMilliseconds,
          startsRun: schema.recordingChunks.startsRun,
          byteLength: schema.recordingChunks.byteLength,
          sha256: schema.recordingChunks.sha256,
          objectKey: schema.recordingChunks.objectKey,
        })
        .from(schema.recordingChunks)
        .where(
          and(
            eq(schema.recordingChunks.workspaceId, input.workspaceId),
            eq(schema.recordingChunks.recordingId, row.id),
            eq(schema.recordingChunks.state, "uploaded"),
          ),
        )
        .orderBy(asc(schema.recordingChunks.trackNumber), asc(schema.recordingChunks.chunkNumber))
        .limit(RECORDING_MEDIA_INDEX_MAX_CHUNKS),
    ]);
    return {
      recordingId: row.id,
      purpose: row.purpose,
      state: row.state,
      startedAt: row.startedAt,
      tracks: tracks.map((track) => ({
        trackNumber: track.trackNumber,
        kind: track.kind,
        source: track.source,
        mimeType: track.mimeType,
        chunks: chunks
          .filter((chunk) => chunk.trackNumber === track.trackNumber)
          .map(({ trackNumber: _track, ...chunk }) => chunk),
      })),
    };
  });
}
