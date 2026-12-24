import type {
  RecordingNotesSummary,
  RecordingTitleSource,
  RecordingVisibility,
} from "@opengeni/contracts";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { type RecordingActor, type RecordingRow, fromVisibility } from "./rows";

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
