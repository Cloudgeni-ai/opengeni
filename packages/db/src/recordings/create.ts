import {
  type Recording,
  type RecordingTranscriptionOptions,
  type RecordingVisibility,
  recordingMicrophoneIsOwner,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import type { RecordingNameHints } from "../recordings-schema";
import { RecordingConflictError } from "./errors";
import {
  type RecordingActor,
  type TrackRow,
  defaultTitle,
  insertEvent,
  loadViews,
  toVisibility,
} from "./rows";
import { memberPersonId } from "./transcript-completion";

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
        limitedCredential: input.limitedCredential || null,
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
