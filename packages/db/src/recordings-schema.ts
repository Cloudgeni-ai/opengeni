import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Migration 0930. Visibility mirrors chats: "user_private" is Only me.
export const recordingVisibilityValues = ["user_private", "workspace_shared"] as const;
export const recordingStateValues = [
  "capturing",
  "processing",
  "ready",
  "failed",
  "deleting",
] as const;
export const recordingTrackSourceValues = [
  "microphone",
  "system",
  "mixed",
  "upload",
  // Migration 0945. A browser tab an agent recorded.
  "browser_tab",
  // Migration 2057. The camera or screen a caller shared in a voice call,
  // kept as one JPEG frame per chunk.
  "shared_video",
] as const;
export const recordingTrackKindValues = ["audio", "video"] as const;
// Migration 0945. "browser": an agent's browser recording, kept out of meeting lists.
// Migration 0962. "dictation": speech recorded to type it; private and short-lived.
// Migration 2057. "call": what a caller said and showed in a voice call, on the
// call's clock; private to the caller, never listed, deleted a day after the call.
export const recordingPurposeValues = ["meeting", "browser", "dictation", "call"] as const;
// Migration 1132. Where a recording's title came from; see RecordingTitleSource.
export const recordingTitleSourceValues = [
  "person",
  "calendar",
  "conversation",
  "app",
  "default",
] as const;
export const recordingChunkStateValues = ["pending", "uploaded"] as const;
export const recordingTranscriptVersionStateValues = [
  "queued",
  "processing",
  "complete",
  "failed",
] as const;
export const recordingSpeakerAssignmentSourceValues = [
  "confirmed",
  "suggested",
  "carried_over",
  "track",
] as const;
export const recordingEventTypeValues = [
  "recording.started",
  "recording.finished",
  "recording.transcript.ready",
  "recording.transcript.failed",
  "recording.transcript.current_changed",
  "recording.speakers.updated",
  // Migration 0954.
  "recording.notes.updated",
  // Migration 1918.
  "recording.images.updated",
  "recording.deleted",
] as const;
export const recordingDiarizationValues = ["provider", "ours", "tracks", "none"] as const;
// Migration 0940. The kind of audio a voice was heard in.
export const recordingVoiceChannelValues = ["microphone", "call", "room"] as const;
export const recordingVoiceConsentValues = ["self", "attested"] as const;

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

export const recordings = pgTable(
  "recordings",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    ownerSubjectId: text("owner_subject_id").notNull(),
    visibility: text("visibility", { enum: recordingVisibilityValues })
      .notNull()
      .default("user_private"),
    // Migration 1186. An Only me meeting's other workspaces where it also
    // works, besides this one and its owner's Personal workspace; null for
    // every workspace the owner belongs to (meetings from before 1186).
    reachWorkspaceIds: uuid("reach_workspace_ids")
      .array()
      .default(sql`'{}'::uuid[]`),
    title: text("title").notNull(),
    // Migration 1132. Rows from before it are "person": nothing replaces their titles.
    titleSource: text("title_source", { enum: recordingTitleSourceValues })
      .notNull()
      .default("person"),
    purpose: text("purpose", { enum: recordingPurposeValues }).notNull().default("meeting"),
    // Migration 0945. Why a browser recording's video could not be made.
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    // Migration 2316: made or changed with a credential limited to selected workspaces.
    limitedCredential: boolean("limited_credential"),
    state: text("state", { enum: recordingStateValues }).notNull().default("capturing"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    captureEndedAt: timestamp("capture_ended_at", { withTimezone: true }),
    durationMilliseconds: integer("duration_milliseconds").notNull().default(0),
    externalRef: text("external_ref"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    // Migration 1993. What the recorder said about the meeting when it
    // started, for naming it once it ends; null when it said nothing.
    nameHints: jsonb("name_hints").$type<RecordingNameHints>(),
    transcription: jsonb("transcription").$type<Record<string, unknown>>().notNull().default({}),
    // Migration 0946. When the workspace retention deleted the audio.
    audioDeletedAt: timestamp("audio_deleted_at", { withTimezone: true }),
    // Migration 2057. A call recording's chat and call; the chat a dictation
    // was taken into, when, and the turn whose message carried its reference.
    sessionId: uuid("session_id"),
    realtimeId: uuid("realtime_id"),
    takenAt: timestamp("taken_at", { withTimezone: true }),
    attachedTurnId: uuid("attached_turn_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("recordings_workspace_id_uq").on(table.workspaceId, table.id),
    index("recordings_started_idx").on(table.workspaceId, table.startedAt, table.id),
    index("recordings_external_ref_idx")
      .on(table.workspaceId, table.externalRef)
      .where(sql`${table.externalRef} is not null`),
    // Migrations 2058 and 2059.
    uniqueIndex("recordings_call_realtime_uq")
      .on(table.workspaceId, table.realtimeId)
      .where(sql`${table.purpose} = 'call' and ${table.realtimeId} is not null`),
    index("recordings_session_idx")
      .on(table.workspaceId, table.sessionId)
      .where(sql`${table.sessionId} is not null`),
  ],
);

export const recordingTracks = pgTable(
  "recording_tracks",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    trackNumber: integer("track_number").notNull(),
    kind: text("kind", { enum: recordingTrackKindValues }).notNull().default("audio"),
    source: text("source", { enum: recordingTrackSourceValues }).notNull(),
    mimeType: text("mime_type").notNull(),
    chunkCount: integer("chunk_count").notNull().default(0),
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
    durationMilliseconds: integer("duration_milliseconds").notNull().default(0),
    preparedObjectKey: text("prepared_object_key"),
    preparedBytes: bigint("prepared_bytes", { mode: "number" }),
    // Migration 0945.
    preparedSha256: text("prepared_sha256"),
    // Migration 1240. When the track's uploaded pieces were deleted because
    // its kept file holds everything they did; null while they are kept.
    chunkObjectsDeletedAt: timestamp("chunk_objects_deleted_at", { withTimezone: true }),
    // Migration 1353. The stretches of the recording this track has no audio
    // for, from its chunks' places on the timeline; null until worked out.
    unrecorded:
      jsonb("unrecorded").$type<
        Array<{ startMilliseconds: number; endMilliseconds: number | null }>
      >(),
    videoWidth: integer("video_width"),
    videoHeight: integer("video_height"),
    videoFrameCount: integer("video_frame_count"),
    // Migration 0942. The live transcript streamed for this track, if any.
    liveProviderId: text("live_provider_id"),
    liveModel: text("live_model"),
    liveStreamedMilliseconds: integer("live_streamed_milliseconds").notNull().default(0),
    liveCostUsdMicros: bigint("live_cost_usd_micros", { mode: "number" }),
    // Migration 1131. How far the track's streamed audio is charged in credits,
    // and that audio's list price (never counted by a usage allowance); null
    // until a charged append first sets them.
    liveChargedMilliseconds: integer("live_charged_milliseconds"),
    liveChargedCostUsdMicros: bigint("live_charged_cost_usd_micros", { mode: "number" }),
    // Migration 1131. Live sessions granted for the track, measured per session
    // against the audio the recorder reports (see recording-live.ts).
    liveGrants: integer("live_grants"),
    liveGrantedAt: timestamp("live_granted_at", { withTimezone: true }),
    liveReportedAt: timestamp("live_reported_at", { withTimezone: true }),
    liveCountedAt: timestamp("live_counted_at", { withTimezone: true }),
    liveCoveredMilliseconds: bigint("live_covered_milliseconds", { mode: "number" }),
    liveUnbackedMilliseconds: bigint("live_unbacked_milliseconds", { mode: "number" }),
    liveUnreportedGrants: integer("live_unreported_grants"),
    // Migration 1131. What the track's open session could still stream,
    // counted up front against the person's day, and the hour it was counted in.
    liveProvisionalMilliseconds: bigint("live_provisional_milliseconds", { mode: "number" }),
    liveProvisionalHour: timestamp("live_provisional_hour", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.recordingId, table.trackNumber] }),
    unique("recording_tracks_workspace_uq").on(
      table.workspaceId,
      table.recordingId,
      table.trackNumber,
    ),
  ],
);

// Migration 1131. Live transcript time no reported audio accounts for
// (provisional time of open sessions included), and live audio charged in
// credits, per person (`api_key` for every API key of the workspace together)
// and hour, for the daily bound (see recording-live.ts). RLS: own rows only.
export const recordingLiveUnbackedHours = pgTable(
  "recording_live_unbacked_hours",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    boundSubjectId: text("bound_subject_id").notNull(),
    hourStart: timestamp("hour_start", { withTimezone: true }).notNull(),
    unbackedMilliseconds: bigint("unbacked_milliseconds", { mode: "number" }).notNull(),
    chargedMilliseconds: bigint("charged_milliseconds", { mode: "number" }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.boundSubjectId, table.hourStart] })],
);

export const recordingChunks = pgTable(
  "recording_chunks",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    trackNumber: integer("track_number").notNull(),
    chunkNumber: integer("chunk_number").notNull(),
    byteLength: integer("byte_length").notNull(),
    sha256: text("sha256").notNull(),
    startMilliseconds: integer("start_milliseconds").notNull(),
    durationMilliseconds: integer("duration_milliseconds").notNull(),
    /** The chunk begins a new run (a new container, or a new share); see RecordingChunkDescriptor. */
    startsRun: boolean("starts_run").notNull().default(false),
    objectKey: text("object_key").notNull(),
    state: text("state", { enum: recordingChunkStateValues }).notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.recordingId, table.trackNumber, table.chunkNumber] }),
    uniqueIndex("recording_chunks_object_key_uq").on(table.objectKey),
  ],
);

export const recordingTranscriptVersions = pgTable(
  "recording_transcript_versions",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    versionNumber: integer("version_number").notNull(),
    providerId: text("provider_id").notNull(),
    model: text("model").notNull(),
    options: jsonb("options").$type<Record<string, unknown>>().notNull().default({}),
    state: text("state", { enum: recordingTranscriptVersionStateValues })
      .notNull()
      .default("queued"),
    isCurrent: boolean("is_current").notNull().default(false),
    languages: text("languages")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    diarized: boolean("diarized").notNull().default(false),
    diarization: text("diarization", { enum: recordingDiarizationValues }),
    audioMilliseconds: integer("audio_milliseconds").notNull().default(0),
    segmentCount: integer("segment_count").notNull().default(0),
    costUsdMicros: bigint("cost_usd_micros", { mode: "number" }),
    // Migration 0960. Credits charged for a deployment-funded model; null when not charged in credits.
    creditCostMicros: bigint("credit_cost_micros", { mode: "number" }),
    requestedBySubjectId: text("requested_by_subject_id").notNull(),
    // Migration 0962. The credit debit attribution of the request that asked for this version.
    creditAttribution: jsonb("credit_attribution").$type<Record<string, unknown>>(),
    attemptCount: integer("attempt_count").notNull().default(0),
    processingOwner: uuid("processing_owner"),
    processingStartedAt: timestamp("processing_started_at", { withTimezone: true }),
    // Migration 1705. Set by the worker right before it charges and saves; such a version is never replaced.
    finishingAt: timestamp("finishing_at", { withTimezone: true }),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    unique("recording_transcript_versions_workspace_uq").on(
      table.workspaceId,
      table.recordingId,
      table.id,
    ),
    unique("recording_transcript_versions_number_uq").on(table.recordingId, table.versionNumber),
  ],
);

export const recordingTranscriptSegments = pgTable(
  "recording_transcript_segments",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    versionId: uuid("version_id").notNull(),
    segmentIndex: integer("segment_index").notNull(),
    startMilliseconds: integer("start_milliseconds").notNull(),
    endMilliseconds: integer("end_milliseconds").notNull(),
    trackNumber: integer("track_number"),
    speakerLabel: text("speaker_label"),
    text: text("text").notNull(),
    words: jsonb("words").$type<RecordingWordTiming[] | null>(),
    search: tsvector("search").generatedAlwaysAs(sql`to_tsvector('simple', text)`),
  },
  (table) => [primaryKey({ columns: [table.versionId, table.segmentIndex] })],
);

/** Word timing inside a segment, in milliseconds from the recording start. */
export type RecordingWordTiming = { text: string; startMs: number; endMs: number };

/**
 * What a recorder said about a meeting as it started (migration 1993): the
 * app its call was in, and the calendar event it was started for.
 */
export type RecordingNameHints = {
  callApp?: string;
  calendarEvent?: { provider: string; id: string };
};

/**
 * Migration 1227. One transcribed piece of one track, kept with its version
 * while the version is processing so a retry reuses it instead of asking
 * (and paying) the provider again. Removed when the version completes or fails.
 */
export const recordingTranscriptPieceResults = pgTable(
  "recording_transcript_piece_results",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    versionId: uuid("version_id").notNull(),
    trackNumber: integer("track_number").notNull(),
    pieceIndex: integer("piece_index").notNull(),
    /** SHA-256 of what was asked: model, options, the piece and the audio. */
    requestKey: text("request_key").notNull(),
    result: jsonb("result").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.versionId, table.trackNumber, table.pieceIndex] })],
);

export const recordingPeople = pgTable(
  "recording_people",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    displayName: text("display_name").notNull(),
    memberSubjectId: text("member_subject_id"),
    email: text("email"),
    externalRef: text("external_ref"),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    voiceConsent: text("voice_consent", { enum: recordingVoiceConsentValues }),
    voiceConsentBySubjectId: text("voice_consent_by_subject_id"),
    voiceConsentedAt: timestamp("voice_consented_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("recording_people_workspace_id_uq").on(table.workspaceId, table.id)],
);

export const recordingVoiceprints = pgTable(
  "recording_voiceprints",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    personId: uuid("person_id").notNull(),
    channel: text("channel", { enum: recordingVoiceChannelValues }).notNull(),
    model: text("model").notNull(),
    embedding: real("embedding").array().notNull(),
    speechMilliseconds: bigint("speech_milliseconds", { mode: "number" }).notNull().default(0),
    sampleCount: integer("sample_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.personId, table.channel, table.model] }),
  ],
);

export const recordingSpeakerVoices = pgTable(
  "recording_speaker_voices",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    versionId: uuid("version_id").notNull(),
    speakerLabel: text("speaker_label").notNull(),
    channel: text("channel", { enum: recordingVoiceChannelValues }).notNull(),
    model: text("model").notNull(),
    embedding: real("embedding").array().notNull(),
    speechMilliseconds: integer("speech_milliseconds").notNull(),
    learnedPersonId: uuid("learned_person_id"),
  },
  (table) => [primaryKey({ columns: [table.versionId, table.speakerLabel] })],
);

export const recordingVoiceRejections = pgTable("recording_voice_rejections", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id").notNull(),
  workspaceId: uuid("workspace_id").notNull(),
  recordingId: uuid("recording_id").notNull(),
  personId: uuid("person_id").notNull(),
  model: text("model").notNull(),
  embedding: real("embedding").array().notNull(),
  rejectedBySubjectId: text("rejected_by_subject_id").notNull(),
  rejectedAt: timestamp("rejected_at", { withTimezone: true }).notNull().defaultNow(),
});

export const recordingSpeakerAssignments = pgTable(
  "recording_speaker_assignments",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    versionId: uuid("version_id").notNull(),
    speakerLabel: text("speaker_label").notNull(),
    personId: uuid("person_id"),
    displayName: text("display_name"),
    source: text("source", { enum: recordingSpeakerAssignmentSourceValues }).notNull(),
    confidence: real("confidence"),
    assignedBySubjectId: text("assigned_by_subject_id"),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.versionId, table.speakerLabel] })],
);

export const recordingSegmentEdits = pgTable(
  "recording_segment_edits",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    versionId: uuid("version_id").notNull(),
    segmentIndex: integer("segment_index").notNull(),
    speakerLabel: text("speaker_label"),
    text: text("text"),
    editedBySubjectId: text("edited_by_subject_id").notNull(),
    editedAt: timestamp("edited_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.versionId, table.segmentIndex] })],
);

// Migration 0942. Finished live text per track while recording, a preview
// that is removed once the first transcript is ready.
export const recordingLiveSegments = pgTable(
  "recording_live_segments",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    trackNumber: integer("track_number").notNull(),
    segmentNumber: integer("segment_number").notNull(),
    startMilliseconds: integer("start_milliseconds").notNull(),
    endMilliseconds: integer("end_milliseconds").notNull(),
    text: text("text").notNull(),
    sequence: bigint("sequence", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.recordingId, table.trackNumber, table.segmentNumber] }),
    index("recording_live_segments_sequence_idx").on(
      table.workspaceId,
      table.recordingId,
      table.sequence,
    ),
  ],
);

// Migration 0954. A meeting's notepad (jotted while recording) and its notes
// (written up afterwards), as Markdown, one row each.
export const recordingNoteKindValues = ["notepad", "notes"] as const;

export const recordingNotes = pgTable(
  "recording_notes",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    kind: text("kind", { enum: recordingNoteKindValues }).notNull(),
    body: text("body").notNull(),
    revision: integer("revision").notNull().default(1),
    updatedBySubjectId: text("updated_by_subject_id").notNull(),
    updatedBySessionId: uuid("updated_by_session_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.recordingId, table.kind] }),
    index("recording_notes_workspace_idx").on(table.workspaceId, table.recordingId),
  ],
);

export const recordingEvents = pgTable(
  "recording_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    ownerSubjectId: text("owner_subject_id").notNull(),
    visibility: text("visibility", { enum: recordingVisibilityValues }).notNull(),
    type: text("type", { enum: recordingEventTypeValues }).notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    // Migration 1911: the writing transaction, the feed's commit-safe position.
    writerXactId: bigint("writer_xact_id", { mode: "bigint" }).default(
      sql`(pg_current_xact_id()::text)::bigint`,
    ),
    // Migration 2316: its recording was marked when it happened.
    limitedCredential: boolean("limited_credential"),
  },
  (table) => [
    index("recording_events_workspace_idx").on(table.workspaceId, table.occurredAt),
    // The feed's page order (writer first, facts without one first).
    index("recording_events_writer_xact_idx").on(
      table.workspaceId,
      table.writerXactId.asc().nullsFirst(),
      table.occurredAt,
      table.id,
    ),
  ],
);

// Migration 1570. The team workspace a meeting stored in its owner's Personal
// workspace is shared with: its members open it there, read only.
export const recordingShares = pgTable(
  "recording_shares",
  {
    accountId: uuid("account_id").notNull(),
    recordingWorkspaceId: uuid("recording_workspace_id").notNull(),
    recordingId: uuid("recording_id").primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    sharedBySubjectId: text("shared_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("recording_shares_workspace_idx").on(
      table.workspaceId,
      table.recordingWorkspaceId,
      table.sharedBySubjectId,
    ),
    index("recording_shares_recording_workspace_idx").on(
      table.recordingWorkspaceId,
      table.recordingId,
    ),
  ],
);

// Migration 1918. Images pinned to a moment of a meeting; their bytes are in
// object storage at `objectKey`, pending until the API confirmed the upload.
export const recordingImageSourceValues = ["camera", "screenshot", "upload"] as const;
export const recordingImageStateValues = ["pending", "uploaded"] as const;
export const recordingImages = pgTable(
  "recording_images",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    id: uuid("id").notNull(),
    positionMilliseconds: integer("position_milliseconds").notNull(),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull(),
    source: text("source", { enum: recordingImageSourceValues }).notNull(),
    mimeType: text("mime_type").notNull(),
    byteLength: integer("byte_length").notNull(),
    sha256: text("sha256").notNull(),
    width: integer("width"),
    height: integer("height"),
    context: jsonb("context").$type<Record<string, unknown>>(),
    objectKey: text("object_key").notNull(),
    state: text("state", { enum: recordingImageStateValues }).notNull().default("pending"),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.recordingId, table.id] }),
    uniqueIndex("recording_images_object_key_uq").on(table.objectKey),
    index("recording_images_recording_idx").on(
      table.workspaceId,
      table.recordingId,
      table.positionMilliseconds,
    ),
  ],
);
