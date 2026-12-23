// Agents find and read recorded meetings, write their notes, and rename,
// share and name the speakers of a meeting as its page does. They act as
// the person the session works for, so an agent sees exactly the meetings
// that person can see: everything shared with the workspace, and their own
// Only me recordings, including those stored in their other workspaces of the
// same organization (never another organization's). Transcripts are given as compact speaker-named lines
// with people's corrections applied, in parts a model can page through.
// Opengeni's own meeting-summary chat is fenced to the one meeting it was
// started for: it cannot search, every other meeting is not found, and it
// writes only the first notes or its own; it never changes the meeting. An
// Only me summary reads that meeting as its owner. Every meeting the tools
// return is linked as `meeting:<id>`, which opens in the conversation's
// workspace: its meeting page shows the same meetings these tools reach there.
import {
  defaultRecordingSpeakerName,
  RECORDING_NOTE_MAX_BYTES,
  meetingSharingDecision,
  type AccessGrant,
  type MeetingSharingRequest,
  type Recording,
  type RecordingNote,
  type RecordingSpeaker,
  type RecordingTranscriptVersion,
} from "@opengeni/contracts";
import {
  creationInitiatorForGrant,
  hasPermission,
  siteViewerForGrant,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  correctRecordingTranscriptWords,
  getRecording,
  getRecordingSearchDetails,
  getRecordingTranscriptPage,
  listRecordingLiveSegments,
  listRecordingImages,
  listRecordingNotes,
  listRecordingsWithOwnElsewhere,
  listRecordingTranscriptVersions,
  meetingSummarySessionScope,
  nameRecording,
  ownRecordingHome,
  ownMeetingsReaching,
  ownRecordingWorkspaces,
  recordingPeopleNamed,
  recordingTitleSourceIsChosen,
  recordingVisible,
  sharedRecordingHome,
  readWorkspacePeople,
  type WorkspacePerson,
  RecordingConflictError,
  RecordingForbiddenError,
  RecordingNotFoundError,
  editRecordingNote,
  saveRecordingNote,
  updateRecording,
  updateRecordingSpeakers,
  type OwnRecordingWorkspace,
  type RecordingActor,
  type RecordingImageRecord,
  type TranscriptWordCorrectionOutcome,
} from "@opengeni/db";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import sharp from "sharp";
import * as z from "zod/v4";

type JsonResult = (value: unknown) => {
  content: { type: "text"; text: string }[];
};

export type RegisterMeetingToolsInput = {
  server: McpServer;
  deps: ApiRouteDeps;
  grant: AccessGrant;
  /** The session whose agent saves notes, recorded with them. */
  sessionId: string;
  authorize: () => Promise<void>;
  json: JsonResult;
};

/** How much transcript one meeting_read returns by default, in characters. */
export const MEETING_READ_DEFAULT_CHARS = 20_000;
export const MEETING_READ_MAX_CHARS = 60_000;
/** The most of each note meeting_read shows; longer notes end with a cut mark. */
export const MEETING_READ_NOTE_CHARS = 20_000;
/** The most pictures one meeting_read returns; more ask for a shorter stretch. */
export const MEETING_READ_IMAGE_LIMIT = 8;
/** The most of an image's window text meeting_read gives with its picture. */
export const MEETING_READ_IMAGE_TEXT_CHARS = 4_000;
/** Pictures are sent at most this many pixels on their long side. */
const MEETING_READ_IMAGE_EDGE = 1_568;
const TRANSCRIPT_FETCH = 2_000;
const LIVE_FETCH = 1_000;

const TIMESTAMP = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/u;

/** "12:31" or "1:05:00" into milliseconds; null when it isn't one. */
export function parseMeetingTimestamp(value: string): number | null {
  const match = TIMESTAMP.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (seconds >= 60 || (match[1] !== undefined && minutes >= 60)) return null;
  return ((hours * 60 + minutes) * 60 + seconds) * 1_000;
}

/** Milliseconds as "m:ss", or "h:mm:ss" from an hour on. */
export function formatMeetingTimestamp(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

function meetingStatus(recording: Recording): string {
  switch (recording.state) {
    case "capturing":
      return "recording";
    case "processing":
      return "transcribing";
    case "ready":
      return "ready";
    default:
      return recording.transcript?.state === "failed" ? "transcript failed" : recording.state;
  }
}

function speakerName(speaker: RecordingSpeaker): string {
  return speaker.source === "suggested" ? `${speaker.name} (suggested)` : speaker.name;
}

function versionSummary(version: RecordingTranscriptVersion) {
  return {
    version: version.versionNumber,
    model: version.model,
    state: version.state,
    current: version.isCurrent,
    ...(version.languages.length > 0 ? { languages: version.languages } : {}),
  };
}

type Line = { startMilliseconds: number; speaker: string | null; text: string };

/**
 * Consecutive segments by the same speaker read as one line stamped with its
 * start, so a transcript costs few tokens and still reads like a meeting.
 */
function joinTurns(segments: readonly Line[]): Line[] {
  const lines: Line[] = [];
  for (const segment of segments) {
    const text = segment.text.trim();
    if (!text) continue;
    const previous = lines.at(-1);
    if (previous && previous.speaker === segment.speaker) {
      previous.text = `${previous.text} ${text}`;
    } else {
      lines.push({ ...segment, text });
    }
  }
  return lines;
}

function renderLine(line: Line): string {
  const at = `[${formatMeetingTimestamp(line.startMilliseconds)}]`;
  return line.speaker ? `${at} ${line.speaker}: ${line.text}` : `${at} ${line.text}`;
}

type ReadCursor =
  | {
      kind: "transcript";
      after: number;
      toMilliseconds: number | null;
      /** Where the last line of the part before starts: its images came with it. */
      lastStartMilliseconds: number | null;
    }
  | { kind: "live"; after: number };

function encodeCursor(cursor: ReadCursor): string {
  return cursor.kind === "live"
    ? `live:${cursor.after}`
    : `t:${cursor.after}:${cursor.toMilliseconds ?? ""}:${cursor.lastStartMilliseconds ?? ""}`;
}

function decodeCursor(value: string): ReadCursor | null {
  const live = /^live:(\d+)$/u.exec(value);
  if (live) return { kind: "live", after: Number(live[1]) };
  const transcript = /^t:(\d+):(\d*)(?::(\d*))?$/u.exec(value);
  if (!transcript) return null;
  return {
    kind: "transcript",
    after: Number(transcript[1]),
    toMilliseconds: transcript[2] ? Number(transcript[2]) : null,
    lastStartMilliseconds: transcript[3] ? Number(transcript[3]) : null,
  };
}

function encodeSearchCursor(before: { startedAt: string; id: string }): string {
  return `${before.startedAt}|${before.id}`;
}

function decodeSearchCursor(value: string): { startedAt: Date; id: string } | null {
  const [startedAt, id] = value.split("|");
  const date = new Date(startedAt ?? "");
  if (Number.isNaN(date.getTime()) || !id || !z.uuid().safeParse(id).success) return null;
  return { startedAt: date, id };
}

function failure(json: JsonResult, code: string, message: string) {
  return { ...json({ error: { code, message } }), isError: true };
}

/** Transcript word corrections that could not be placed; nothing was saved. */
class CorrectionRefused extends Error {
  constructor(readonly outcome: Extract<TranscriptWordCorrectionOutcome, { ok: false }>) {
    super(outcome.refusal);
  }
}

/** Corrected or refused lines as meeting_read shows them. */
function correctionLines(
  outcome: TranscriptWordCorrectionOutcome,
  lines: TranscriptWordCorrectionOutcome["lines"],
): string[] {
  const names = new Map(outcome.speakers.map((speaker) => [speaker.label, speakerName(speaker)]));
  return lines.flatMap((line) =>
    joinTurns(
      line.map((segment) => ({
        startMilliseconds: segment.startMilliseconds,
        speaker: segment.speakerLabel
          ? (names.get(segment.speakerLabel) ?? segment.speakerLabel)
          : null,
        text: segment.text,
      })),
    ).map(renderLine),
  );
}

/** How a meeting is linked for the person in chat Markdown. */
export function meetingLink(recordingId: string): string {
  return `meeting:${recordingId}`;
}

/** Same name, ignoring case and spacing. */
function sameName(left: string, right: string): boolean {
  const normal = (value: string) => value.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
  return normal(left) === normal(right);
}

export function registerMeetingTools(input: RegisterMeetingToolsInput): void {
  const { server, deps, grant, sessionId, authorize, json } = input;

  /**
   * The person the agent acts for; without one it sees only shared meetings.
   * `only` is the one meeting a meeting-summary chat may reach.
   */
  async function actor(): Promise<RecordingActor & { only: string | null }> {
    await authorize();
    const summary = await meetingSummarySessionScope(deps.db, {
      workspaceId: grant.workspaceId,
      sessionId,
      createdByActor: creationInitiatorForGrant(grant).actor ?? null,
    });
    if (summary?.ownerSubjectId) {
      return {
        workspaceId: grant.workspaceId,
        subjectId: summary.ownerSubjectId,
        only: summary.recordingId,
      };
    }
    const viewer = await siteViewerForGrant(deps.db, grant);
    return {
      workspaceId: grant.workspaceId,
      subjectId: viewer.privateSubject ?? grant.subjectId,
      only: summary?.recordingId ?? null,
    };
  }

  /**
   * The person's other workspaces of this organization where they may do
   * this now: their own live permissions there (their membership, or their
   * Personal workspace), never only this session's.
   */
  async function ownElsewhere(
    who: RecordingActor,
    permission: "sessions:read" | "sessions:create",
  ): Promise<OwnRecordingWorkspace[]> {
    const workspaces = await ownRecordingWorkspaces(deps.db, {
      ...who,
      accountId: grant.accountId,
    });
    return workspaces.filter((workspace) => hasPermission(workspace.permissions, permission));
  }

  /** This workspace, or null when it is the person's Personal workspace (see `ownMeetingsReaching`). */
  async function reachingHere(who: RecordingActor): Promise<string | null> {
    return await ownMeetingsReaching(deps.db, { ...who, accountId: grant.accountId });
  }

  /**
   * The person, in the workspace storing the meeting: this one, or for their
   * own Only me meeting, another workspace of this organization where they
   * hold the permission themselves.
   */
  async function actorForMeeting(
    meetingId: string,
    permission: "sessions:read" | "sessions:create",
  ): Promise<{
    who: RecordingActor & { only: string | null };
    recordedIn: string | null;
    /** Shared with this workspace to read: only its owner changes it. */
    readOnly?: boolean;
  }> {
    const who = await actor();
    // A meeting-summary chat reaches its one meeting, here, and nothing else.
    if (who.only) return { who, recordedIn: null };
    if (await recordingVisible(deps.db, { ...who, recordingId: meetingId })) {
      return { who, recordedIn: null };
    }
    // Shared with this workspace from its owner's Personal workspace: read
    // there, and changed only by its owner.
    const shared = await sharedRecordingHome(deps.db, { ...who, recordingId: meetingId });
    if (shared && shared.ownerSubjectId !== who.subjectId) {
      return permission === "sessions:read"
        ? { who: { ...who, workspaceId: shared.workspaceId }, recordedIn: null }
        : { who, recordedIn: null, readOnly: true };
    }
    const workspaces = await ownElsewhere(who, permission);
    const home = await ownRecordingHome(deps.db, {
      subjectId: who.subjectId,
      recordingId: meetingId,
      workspaces,
      reachingWorkspaceId: await reachingHere(who),
    });
    const own =
      home ??
      (shared
        ? (workspaces.find((workspace) => workspace.id === shared.workspaceId) ?? null)
        : null);
    return own
      ? { who: { ...who, workspaceId: own.id }, recordedIn: own.name }
      : { who, recordedIn: null };
  }

  const notVisible = () =>
    json({
      found: false,
      message: "No meeting with this id is visible to the person you act for.",
    });

  server.registerTool(
    "meetings_search",
    {
      description:
        "Find recorded meetings the person you act for can see: those shared with the workspace (including from members' Personal workspaces) and their own, including their own Only me meetings from their other workspaces of this organization (marked recordedIn). Filter by words said or in the title, a named speaker, when they started, or a product's reference. Newest first, with each meeting's speakers and, when searching for words, the first transcript lines that contain them. Each meeting's named is true when a person or a calendar event gave it its title, and false while its title is only a stand-in (the default, or one guessed from the app or from what was said). Read a meeting with meeting_read. Link a meeting for the person as [its title](meeting:<id>).",
      inputSchema: {
        query: z
          .string()
          .max(200)
          .optional()
          .describe("Words said in the meeting or in its title."),
        person: z
          .string()
          .max(200)
          .optional()
          .describe("A speaker's name or part of it, or their people id."),
        startedFrom: z.iso
          .datetime({ offset: true })
          .optional()
          .describe("Only meetings started at or after this ISO date and time."),
        startedTo: z.iso
          .datetime({ offset: true })
          .optional()
          .describe("Only meetings started before this ISO date and time."),
        externalRef: z
          .string()
          .max(512)
          .optional()
          .describe("The reference a product stored with its meetings, such as a project id."),
        limit: z.number().int().min(1).max(25).default(10),
        cursor: z.string().max(200).optional().describe("nextCursor from the previous page."),
      },
    },
    async (request) => {
      const before = request.cursor ? decodeSearchCursor(request.cursor) : undefined;
      if (before === null) {
        return failure(json, "invalid_cursor", "Pass nextCursor exactly as it was returned.");
      }
      const who = await actor();
      if (who.only) {
        return failure(
          json,
          "not_allowed",
          "This chat writes the notes of one meeting; read it with meeting_read.",
        );
      }
      const page = await listRecordingsWithOwnElsewhere(deps.db, {
        ...who,
        elsewhere: await ownElsewhere(who, "sessions:read"),
        reachingWorkspaceId: await reachingHere(who),
        query: request.query?.trim() || undefined,
        person: request.person?.trim() || undefined,
        startedFrom: request.startedFrom ? new Date(request.startedFrom) : undefined,
        startedTo: request.startedTo ? new Date(request.startedTo) : undefined,
        externalRef: request.externalRef?.trim() || undefined,
        before,
        limit: request.limit,
      });
      // Each meeting's details are read in the workspace that stores it.
      const byWorkspace = new Map<string, string[]>();
      for (const recording of page.recordings) {
        byWorkspace.set(recording.workspaceId, [
          ...(byWorkspace.get(recording.workspaceId) ?? []),
          recording.id,
        ]);
      }
      const searchDetails = new Map(
        (
          await Promise.all(
            [...byWorkspace].map(async ([workspaceId, recordingIds]) => [
              ...(
                await getRecordingSearchDetails(deps.db, {
                  ...who,
                  workspaceId,
                  recordingIds,
                  query: request.query,
                })
              ).entries(),
            ]),
          )
        ).flat(),
      );
      // Who recorded each meeting, as in meeting_read.
      const recorders = await readWorkspacePeople(
        deps.db,
        grant.workspaceId,
        page.recordings.map((recording) => recording.ownerSubjectId),
      );
      return json({
        meetings: page.recordings.map((recording) => {
          const found = searchDetails.get(recording.id);
          const recorder = recorders.get(recording.ownerSubjectId);
          return {
            id: recording.id,
            title: recording.title,
            named: recordingTitleSourceIsChosen(recording.titleSource),
            startedAt: recording.startedAt,
            duration: formatMeetingTimestamp(recording.durationMilliseconds),
            status: meetingStatus(recording),
            visibility: recording.visibility === "private" ? "only_me" : "workspace",
            ...(page.sourceWorkspaces.has(recording.workspaceId)
              ? { recordedIn: page.sourceWorkspaces.get(recording.workspaceId) }
              : {}),
            ...recordedByFields(recorder),
            speakers: (found?.speakers ?? []).map(speakerName),
            ...(recording.externalRef ? { externalRef: recording.externalRef } : {}),
            ...(found && found.matches.length > 0
              ? {
                  matches: found.matches.map((match) =>
                    renderLine({
                      startMilliseconds: match.startMilliseconds,
                      speaker: match.speaker,
                      text: match.text,
                    }),
                  ),
                }
              : {}),
            link: meetingLink(recording.id),
          };
        }),
        nextCursor: page.nextBefore ? encodeSearchCursor(page.nextBefore) : null,
      });
    },
  );

  server.registerTool(
    "meeting_read",
    {
      description:
        'Read a recorded meeting the person you act for can see: its details, speakers (each with its label, and its personId when it is a person from the workspace), notes and transcript, as lines like "[12:31] Ingrid Solberg: …" with names and corrections applied. Its named is true when a person or a calendar event gave it its title, and false while its title is only a stand-in (the default, or one guessed from the app or from what was said). The notepad is what people jotted down during the meeting; the notes are its written-up summary, with their revision for meeting_notes_save. Long notes or a long notepad end with a mark saying how much is not shown; pass notesFrom or notepadFrom to read on from that character. Long transcripts come in parts: pass nextCursor to continue, or from and to (such as "12:00" and "1:05:00") to read one stretch. While a meeting is still being recorded, the lines are its rough live preview if one is on. Images people added at a moment (screenshots and photos) show as lines like "[12:40] Image 2: screenshot of Safari, …"; pass images true to also get those pictures, each with the text of the window it shows. Link a meeting for the person as [its title](meeting:<id>).',
      inputSchema: {
        meetingId: z.uuid().describe("A meeting id from meetings_search."),
        from: z
          .string()
          .max(12)
          .optional()
          .describe('Start of the stretch to read, as "m:ss" or "h:mm:ss".'),
        to: z.string().max(12).optional().describe('End of the stretch, as "m:ss" or "h:mm:ss".'),
        versionId: z
          .uuid()
          .optional()
          .describe("An earlier transcript version to read instead of the current one."),
        cursor: z
          .string()
          .max(64)
          .optional()
          .describe("nextCursor from the previous part; from is then not needed."),
        maxChars: z
          .number()
          .int()
          .min(1_000)
          .max(MEETING_READ_MAX_CHARS)
          .default(MEETING_READ_DEFAULT_CHARS),
        images: z
          .boolean()
          .default(false)
          .describe(
            `Also return the pictures of the images in what this call reads (at most ${MEETING_READ_IMAGE_LIMIT}), each with its window's text. A picture costs about 1,000 to 2,000 tokens.`,
          ),
        notesFrom: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Read only the notes, from this character on (the number in their cut mark), with their revision.",
          ),
        notepadFrom: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Read only the notepad, from this character on (the number in its cut mark)."),
      },
    },
    async (request) => {
      const cursor = request.cursor ? decodeCursor(request.cursor) : undefined;
      if (cursor === null) {
        return failure(json, "invalid_cursor", "Pass nextCursor exactly as it was returned.");
      }
      const from = request.from ? parseMeetingTimestamp(request.from) : undefined;
      const to = request.to ? parseMeetingTimestamp(request.to) : undefined;
      if (from === null || to === null) {
        return failure(json, "invalid_time", 'Give from and to as "m:ss" or "h:mm:ss".');
      }
      const { who, recordedIn } = await actorForMeeting(request.meetingId, "sessions:read");
      if (who.only && who.only !== request.meetingId) return notVisible();
      let recording: Recording;
      try {
        recording = await getRecording(deps.db, { ...who, recordingId: request.meetingId });
      } catch (error) {
        if (error instanceof RecordingNotFoundError) return notVisible();
        throw error;
      }
      if (request.notesFrom !== undefined || request.notepadFrom !== undefined) {
        const notes = await listRecordingNotes(deps.db, { ...who, recordingId: recording.id });
        const written = notes.find((note) => note.kind === "notes");
        const notepad = notes.find((note) => note.kind === "notepad");
        return json({
          ...(request.notesFrom !== undefined
            ? {
                notes: written
                  ? {
                      revision: written.revision,
                      text: noteText(written, "notesFrom", request.notesFrom),
                    }
                  : { revision: 0, text: null },
              }
            : {}),
          ...(request.notepadFrom !== undefined
            ? {
                notepad: notepad ? noteText(notepad, "notepadFrom", request.notepadFrom) : null,
              }
            : {}),
        });
      }
      // Details come with the first part only; later parts carry just lines.
      const first = cursor === undefined;
      const transcriptReady =
        request.versionId !== undefined ||
        (recording.transcript?.isCurrent === true && recording.transcript.state === "complete");

      if (!transcriptReady || cursor?.kind === "live") {
        const live =
          recording.state === "capturing" || recording.state === "processing"
            ? await listRecordingLiveSegments(deps.db, {
                ...who,
                recordingId: recording.id,
                after: cursor?.kind === "live" ? cursor.after : 0,
                limit: LIVE_FETCH,
              })
            : null;
        const segments = (live?.segments ?? []).filter(
          (segment) =>
            (from === undefined || segment.endMilliseconds > from) &&
            (to === undefined || segment.startMilliseconds < to),
        );
        const rendered = renderWithin(
          segments.map((segment) => ({
            key: segment.sequence,
            startMilliseconds: segment.startMilliseconds,
            speaker: defaultRecordingSpeakerName(`track-${segment.trackNumber}`, recording.tracks),
            text: segment.text,
          })),
          request.maxChars,
        );
        // A stretch can filter out a whole fetched page, so a full page
        // continues after its last line even when none of it was shown.
        const after = rendered.truncated
          ? rendered.lastKey
          : (live?.segments.length ?? 0) === LIVE_FETCH
            ? live!.segments.at(-1)!.sequence
            : null;
        return json({
          ...(first ? { meeting: await details(recording, who, [], recordedIn) } : {}),
          transcript:
            live && live.segments.length > 0
              ? "live preview: rough text while recording; speakers are not told apart"
              : transcriptNote(recording),
          lines: rendered.text,
          nextCursor: after !== null ? encodeCursor({ kind: "live", after }) : null,
        });
      }

      const toMilliseconds =
        cursor?.kind === "transcript" ? (cursor.toMilliseconds ?? undefined) : to;
      let page;
      try {
        page = await getRecordingTranscriptPage(deps.db, {
          ...who,
          recordingId: recording.id,
          versionId: request.versionId,
          after: cursor?.kind === "transcript" ? cursor.after : undefined,
          fromMilliseconds: cursor ? undefined : from,
          toMilliseconds,
          limit: TRANSCRIPT_FETCH,
        });
      } catch (error) {
        if (error instanceof RecordingNotFoundError) {
          return failure(json, "version_not_found", "This meeting has no such transcript version.");
        }
        throw error;
      }
      const names = new Map(page.speakers.map((speaker) => [speaker.label, speakerName(speaker)]));
      const rendered = renderWithin(
        page.segments.map((segment) => ({
          key: segment.index,
          startMilliseconds: segment.startMilliseconds,
          speaker: segment.speakerLabel
            ? (names.get(segment.speakerLabel) ?? segment.speakerLabel)
            : null,
          text: segment.text,
        })),
        request.maxChars,
      );
      const more = rendered.lastKey !== null && (rendered.truncated || page.nextAfter !== null);
      const lastStart = rendered.kept.at(-1)?.startMilliseconds ?? null;
      // Each image goes before the first line at its moment or later, so a
      // part holds the images after the part before's last line, up to its
      // own last line (all the rest, in the last part).
      const allImages = await listRecordingImages(deps.db, {
        ...who,
        recordingId: recording.id,
      });
      const previousLast = cursor?.kind === "transcript" ? cursor.lastStartMilliseconds : null;
      const firstStart = rendered.kept[0]?.startMilliseconds ?? 0;
      const afterPrevious = (at: number) =>
        cursor?.kind === "transcript"
          ? previousLast !== null
            ? at > previousLast
            : at >= firstStart
          : from === undefined || at >= from;
      const beforeNext = (at: number) =>
        more ? at <= lastStart! : toMilliseconds === undefined || at < toMilliseconds;
      const shown = allImages.flatMap((image, index) =>
        afterPrevious(image.positionMilliseconds) && beforeNext(image.positionMilliseconds)
          ? [{ number: index + 1, image }]
          : [],
      );
      const pictures = request.images ? shown.slice(0, MEETING_READ_IMAGE_LIMIT) : [];
      const result = json({
        ...(first
          ? {
              meeting: await details(recording, who, page.speakers, recordedIn, allImages.length),
            }
          : {}),
        transcript: versionSummary(page.version),
        lines: renderWithImages(rendered.kept, shown),
        ...(request.images && shown.length > pictures.length
          ? {
              imagesNotShown: shown.length - pictures.length,
              imagesNote: `Only the first ${pictures.length} pictures are here; read a shorter stretch with from and to for the rest.`,
            }
          : {}),
        nextCursor: more
          ? encodeCursor({
              kind: "transcript",
              after: rendered.lastKey!,
              toMilliseconds: toMilliseconds ?? null,
              lastStartMilliseconds: lastStart,
            })
          : null,
      });
      if (pictures.length === 0) return result;
      const content: Array<
        { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
      > = [...result.content];
      for (const { number, image } of pictures) {
        content.push({ type: "text", text: JSON.stringify(imageDetails(number, image)) });
        const picture = await modelPicture(image);
        if (picture) content.push({ type: "image", ...picture });
        else content.push({ type: "text", text: `Image ${number}: its picture can't be read.` });
      }
      return { content };
    },
  );

  server.registerTool(
    "meeting_notes_save",
    {
      description:
        "Save a meeting's notes: its written-up summary, decisions and action items in Markdown, shown on the meeting page to everyone who can see the meeting. Pass notes to replace them as a whole, or edits to change only parts of them and keep the rest as it is, which is how to add to or fix notes someone already wrote. Read the meeting with meeting_read first and pass the notes' revision as expectedRevision (0 when it has none), so edits someone made meanwhile are not overwritten. The notepad people wrote during the meeting is never changed. Pass title to name the meeting after what it was about; it is used only while nobody gave the meeting a name and no calendar event named it.",
      inputSchema: {
        meetingId: z.uuid().describe("A meeting id from meetings_search."),
        notes: z
          .string()
          .min(1)
          .max(RECORDING_NOTE_MAX_BYTES)
          .optional()
          .describe("The complete notes, in Markdown. Give notes or edits, not both."),
        edits: z
          .array(
            z.object({
              oldText: z
                .string()
                .min(1)
                .max(RECORDING_NOTE_MAX_BYTES)
                .describe(
                  "Exact text from the notes as they are now, occurring exactly once; include enough of it to be unique.",
                ),
              newText: z
                .string()
                .max(RECORDING_NOTE_MAX_BYTES)
                .describe(
                  "What replaces it: to add after a line, repeat that line and append; empty removes it.",
                ),
            }),
          )
          .min(1)
          .max(50)
          .optional()
          .describe(
            "Changes to make in order, each to the notes as the changes before it left them. If one doesn't fit, nothing is saved.",
          ),
        expectedRevision: z
          .number()
          .int()
          .min(0)
          .describe("The notes' revision from meeting_read, or 0 when it showed none."),
        title: z
          .string()
          .max(1_000)
          .optional()
          .describe(
            'A short name for the meeting saying what it was about, in the language it was held in, such as "Q3 pricing review with Acme". Kept only while the meeting has no name from a person or a calendar event.',
          ),
      },
    },
    async (request) => {
      if ((request.notes === undefined) === (request.edits === undefined)) {
        return failure(json, "notes_or_edits", "Pass either notes or edits.");
      }
      if (
        request.notes !== undefined &&
        new TextEncoder().encode(request.notes).length > RECORDING_NOTE_MAX_BYTES
      ) {
        return failure(json, "notes_too_long", "Notes can be at most 256 KiB; shorten them.");
      }
      const { who, readOnly } = await actorForMeeting(request.meetingId, "sessions:create");
      if (readOnly) {
        return failure(
          json,
          "read_only",
          "This meeting is shared with the workspace to read; only the person who recorded it can change it.",
        );
      }
      if (who.only && who.only !== request.meetingId) return notVisible();
      // A summary chat writes the first notes and may revise only its own,
      // whatever revision it passes; the revision check below then refuses
      // anyone's save in between.
      if (who.only && request.expectedRevision > 0) {
        const notes = (await listRecordingNotes(deps.db, { ...who, recordingId: who.only })).find(
          (note) => note.kind === "notes",
        );
        if (notes?.revision !== request.expectedRevision || notes.updatedBy.sessionId !== sessionId)
          return failure(
            json,
            "notes_changed",
            "Someone else saved these notes; leave them as they are.",
          );
      }
      try {
        const saved =
          request.edits !== undefined
            ? await editRecordingNote(deps.db, {
                ...who,
                recordingId: request.meetingId,
                kind: "notes",
                edits: request.edits,
                expectedRevision: request.expectedRevision,
                sessionId,
              })
            : await saveRecordingNote(deps.db, {
                ...who,
                recordingId: request.meetingId,
                kind: "notes",
                body: request.notes!,
                expectedRevision: request.expectedRevision,
                sessionId,
              });
        // Named from the conversation only over a date or app name; a
        // person's or a calendar event's name stays. The notes are saved
        // whatever happens to the name: a blank one is ignored, a long one
        // shortened, and a failure only means the name isn't used.
        const named = request.title?.trim()
          ? await nameRecording(deps.db, {
              ...who,
              recordingId: request.meetingId,
              title: request.title,
              source: "conversation",
            }).catch(() => ({ renamed: false }))
          : request.title === undefined
            ? null
            : { renamed: false };
        return json({
          saved: true,
          revision: saved.revision,
          ...(named ? { titleUsed: named.renamed } : {}),
        });
      } catch (error) {
        if (error instanceof RecordingNotFoundError) return notVisible();
        if (
          error instanceof RecordingConflictError &&
          (error.code === "edit_not_found" || error.code === "edit_ambiguous")
        ) {
          return failure(
            json,
            error.code,
            `${error.message}. Nothing was saved. Read the notes again with meeting_read and give exact text that occurs once.`,
          );
        }
        if (error instanceof RecordingConflictError && error.code === "notes_too_long") {
          return failure(json, "notes_too_long", "Notes can be at most 256 KiB; shorten them.");
        }
        if (error instanceof RecordingConflictError && error.code === "notes_changed") {
          if (who.only)
            return failure(
              json,
              "notes_changed",
              "Someone else saved these notes; leave them as they are.",
            );
          const current = (
            await listRecordingNotes(deps.db, { ...who, recordingId: request.meetingId })
          ).find((note) => note.kind === "notes");
          return failure(
            json,
            "notes_changed",
            `Someone saved these notes since revision ${request.expectedRevision}; they are now at revision ${current?.revision ?? 0}. Read them with meeting_read, merge your changes in and save again.`,
          );
        }
        throw error;
      }
    },
  );

  server.registerTool(
    "meeting_update",
    {
      description:
        "Change a meeting for the person you act for, as they could on its page: rename it, share it with this workspace or make it Only me, name its speakers, or correct misheard words in its transcript. Everyone who can see the meeting sees the change at once. Only the person who recorded a meeting can share it or make it Only me; meeting_read's recordedByYou says whether they did. A word correction changes only those words in that one line, never its speaker or the notes, and correcting them back restores what was transcribed.",
      inputSchema: {
        meetingId: z.uuid().describe("A meeting id from meetings_search."),
        title: z
          .string()
          .max(300)
          .optional()
          .describe(
            "The meeting's new name, given by the person. It replaces any name from a calendar event or the conversation.",
          ),
        visibility: z
          .enum(["workspace", "only_me"])
          .optional()
          .describe(
            '"workspace" shares it with everyone in this workspace; "only_me" makes it visible only to the person who recorded it.',
          ),
        speakers: z
          .array(
            z.union([
              z.object({
                label: z.string().min(1).max(128),
                name: z.string().min(1).max(200),
              }),
              z.object({
                label: z.string().min(1).max(128),
                personId: z.uuid(),
              }),
            ]),
          )
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Speakers to name, by the label meeting_read gave: { label, name } for a plain name, or { label, personId } for a person from the workspace. Naming a suggested speaker confirms the suggestion. A name that matches exactly one person in the workspace's people directory is linked to that person.",
          ),
        corrections: z
          .array(
            z.object({
              at: z
                .string()
                .max(12)
                .describe('The stamp of the line as meeting_read shows it, such as "12:31".'),
              words: z
                .string()
                .min(1)
                .max(1_000)
                .describe(
                  "The words to correct, exactly as the line reads now; they must occur in it once.",
                ),
              correction: z
                .string()
                .max(1_000)
                .describe("What they should say; empty removes them."),
            }),
          )
          .min(1)
          .max(20)
          .optional()
          .describe(
            "Misheard words to correct in the current transcript, each in the line at its stamp. All are saved or none: words not found once in the line, or changed by someone since, are refused with the line as it reads now.",
          ),
        transcriptVersion: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "The transcript's version from meeting_read, required with corrections; they are refused when the meeting's transcript is no longer that version.",
          ),
      },
    },
    async (request) => {
      const title = request.title?.replace(/\s+/gu, " ").trim();
      if (request.title !== undefined && !title) {
        return failure(json, "invalid_title", "Give the meeting a name that isn't blank.");
      }
      if (
        title === undefined &&
        request.visibility === undefined &&
        !request.speakers &&
        !request.corrections
      ) {
        return failure(
          json,
          "nothing_to_change",
          "Pass a title, a visibility, speakers or corrections.",
        );
      }
      const corrections: Array<{ atMilliseconds: number; words: string; correction: string }> = [];
      if (request.corrections) {
        if (request.transcriptVersion === undefined) {
          return failure(
            json,
            "version_required",
            "Pass transcriptVersion, the transcript's version from meeting_read, with corrections.",
          );
        }
        for (const correction of request.corrections) {
          const atMilliseconds = parseMeetingTimestamp(correction.at);
          if (atMilliseconds === null) {
            return failure(
              json,
              "invalid_time",
              'Give each correction\'s at as the line\'s stamp, "m:ss" or "h:mm:ss".',
            );
          }
          corrections.push({ ...correction, atMilliseconds });
        }
      }
      const { who, recordedIn, readOnly } = await actorForMeeting(
        request.meetingId,
        "sessions:create",
      );
      // The meeting-summary chat writes notes; it never changes the meeting.
      if (who.only) {
        return failure(
          json,
          "not_allowed",
          "This chat writes the notes of one meeting; it can't change the meeting.",
        );
      }
      if (readOnly) {
        return failure(
          json,
          "read_only",
          "This meeting is shared with the workspace to read; only the person who recorded it can change it.",
        );
      }
      let recording: Recording;
      try {
        recording = await getRecording(deps.db, { ...who, recordingId: request.meetingId });
      } catch (error) {
        if (error instanceof RecordingNotFoundError) return notVisible();
        throw error;
      }

      // Only its recorder shares it or makes it Only me, even to what it is
      // already: the page shows them alone the Share menu.
      if (request.visibility !== undefined && recording.ownerSubjectId !== who.subjectId) {
        return notOwner();
      }

      // Who can open it, decided as the meeting page's Share menu decides,
      // then sent as its request to the recording's PATCH.
      let sharing: MeetingSharingRequest | undefined;
      if (request.visibility !== undefined) {
        const here = grant.workspaceId;
        const storing = recording.workspaceId;
        const person = { subjectId: who.subjectId, accountId: grant.accountId };
        // The person's workspaces of the organization, the storing one included.
        const [personalStoring, others] = await Promise.all([
          reachingHere({ ...person, workspaceId: storing }).then((reach) => reach === null),
          ownRecordingWorkspaces(deps.db, { ...person, workspaceId: storing }),
        ]);
        const decision = meetingSharingDecision({
          target: request.visibility === "only_me" ? null : here,
          meeting: recording,
          viewingWorkspaceId: here,
          workspaces: [
            { id: storing, personal: personalStoring },
            ...others.map((workspace) => ({
              id: workspace.id,
              personal: workspace.personal === true,
              shareable: hasPermission(workspace.permissions, "sessions:create"),
            })),
          ],
        });
        if (!decision.ok) {
          if (decision.code === "not_allowed") {
            return failure(
              json,
              "not_allowed",
              "The person can't share meetings with this workspace.",
            );
          }
          return failure(
            json,
            "not_shareable",
            decision.because === "other_workspace"
              ? `This meeting belongs to ${recordedIn ?? "another workspace"}, so it can be shared only there.`
              : "This is the person's Personal workspace, where nobody else sees a meeting. Share it from a chat in the team workspace to share it with.",
          );
        }
        sharing = decision.request;
      }

      // Speakers are named by the labels meeting_read gave, in the transcript it reads.
      let assignments: Array<{ label: string; name?: string; personId?: string }> | undefined;
      let before = new Map<string, RecordingSpeaker>();
      if (request.speakers) {
        let current: RecordingSpeaker[];
        try {
          const page = await getRecordingTranscriptPage(deps.db, {
            ...who,
            recordingId: recording.id,
            limit: 1,
          });
          if (page.version.state !== "complete") throw new RecordingNotFoundError();
          current = page.speakers;
        } catch (error) {
          if (!(error instanceof RecordingNotFoundError)) throw error;
          return failure(
            json,
            "transcript_not_ready",
            "This meeting has no finished transcript yet; name its speakers once it has.",
          );
        }
        const byLabel = new Map(current.map((speaker) => [speaker.label, speaker]));
        before = byLabel;
        const unknown = request.speakers.filter((speaker) => !byLabel.has(speaker.label));
        if (unknown.length > 0) {
          return failure(
            json,
            "unknown_speaker",
            `This meeting has no speaker ${unknown.map((speaker) => speaker.label).join(", ")}; its labels are ${[...byLabel.keys()].join(", ") || "none"}.`,
          );
        }
        assignments = await Promise.all(
          request.speakers.map(async (speaker) => {
            if ("personId" in speaker) return { label: speaker.label, personId: speaker.personId };
            // The suggested person, by name: confirmed, as the page's confirm does.
            const suggested = byLabel.get(speaker.label)!;
            if (
              suggested.source === "suggested" &&
              suggested.personId &&
              sameName(suggested.name, speaker.name)
            ) {
              return { label: speaker.label, personId: suggested.personId };
            }
            // Else the one person in the meeting's people directory by that name.
            const personId = await personNamed(who, speaker.name);
            return personId
              ? { label: speaker.label, personId }
              : { label: speaker.label, name: speaker.name.trim() };
          }),
        );
      }

      try {
        // One transaction: a refused speaker leaves the name and sharing as
        // they were. Each write keeps its own checks and events.
        // What is already so is not written again, so who changed it, when,
        // and the events stay as they were.
        const renaming =
          title !== undefined && (title !== recording.title || recording.titleSource !== "person");
        const resharing =
          sharing !== undefined &&
          (sharing.visibility !== recording.visibility ||
            sharing.reachWorkspaceIds !== undefined ||
            (sharing.sharedWorkspaceId ?? null) !== (recording.sharedWorkspaceId ?? null));
        const naming = assignments?.filter((assignment) => {
          const was = before.get(assignment.label);
          return !(
            was?.source === "confirmed" &&
            (assignment.personId
              ? was.personId === assignment.personId
              : was.personId === null && was.name === assignment.name)
          );
        });
        const { updated, named, corrected } = await deps.db.transaction(async (tx) => {
          // Corrections first: one that can't be placed leaves everything as it was.
          let words: Extract<TranscriptWordCorrectionOutcome, { ok: true }> | undefined;
          if (corrections.length > 0) {
            const outcome = await correctRecordingTranscriptWords(tx, {
              ...who,
              recordingId: recording.id,
              versionNumber: request.transcriptVersion!,
              corrections,
            });
            if (!outcome.ok) throw new CorrectionRefused(outcome);
            words = outcome;
          }
          const saved =
            renaming || resharing
              ? await updateRecording(tx, {
                  ...who,
                  recordingId: recording.id,
                  ...(renaming ? { title } : {}),
                  ...(resharing ? sharing : {}),
                })
              : recording;
          let speakers: RecordingSpeaker[] | undefined;
          if (assignments) {
            const all =
              naming && naming.length > 0
                ? await updateRecordingSpeakers(tx, {
                    ...who,
                    recordingId: recording.id,
                    assignments: naming,
                  })
                : [...before.values()];
            const labels = new Set(assignments.map((assignment) => assignment.label));
            speakers = all.filter((speaker) => labels.has(speaker.label));
          }
          return { updated: saved, named: speakers, corrected: words };
        });
        // Truthful when it was already so: the same name, sharing or speakers.
        const changed =
          updated.title !== recording.title ||
          updated.titleSource !== recording.titleSource ||
          updated.visibility !== recording.visibility ||
          (updated.sharedWorkspaceId ?? null) !== (recording.sharedWorkspaceId ?? null) ||
          JSON.stringify(updated.reachWorkspaceIds ?? null) !==
            JSON.stringify(recording.reachWorkspaceIds ?? null) ||
          (corrected?.changedSegments ?? 0) > 0 ||
          (named ?? []).some((speaker) => {
            const was = before.get(speaker.label);
            return (
              !was ||
              was.name !== speaker.name ||
              was.personId !== speaker.personId ||
              was.source !== speaker.source
            );
          });
        return json({
          updated: changed,
          ...(title !== undefined ? { title: updated.title } : {}),
          ...(sharing
            ? { visibility: updated.visibility === "private" ? "only_me" : "workspace" }
            : {}),
          ...(named
            ? {
                speakers: named.map((speaker) => ({
                  label: speaker.label,
                  name: speaker.name,
                  ...(speaker.personId ? { personId: speaker.personId } : {}),
                })),
              }
            : {}),
          ...(corrected
            ? {
                transcriptVersion: corrected.version.versionNumber,
                corrected: correctionLines(corrected, corrected.lines),
              }
            : {}),
          link: meetingLink(recording.id),
        });
      } catch (error) {
        if (error instanceof CorrectionRefused) {
          return correctionRefused(
            error.outcome,
            request.corrections ?? [],
            request.transcriptVersion,
          );
        }
        if (
          (error instanceof RecordingNotFoundError && error.message === "Transcript not found") ||
          (error instanceof RecordingConflictError && error.code === "transcript_not_ready")
        ) {
          return failure(
            json,
            "transcript_not_ready",
            "This meeting has no finished transcript yet; correct its words once it has.",
          );
        }
        if (error instanceof RecordingNotFoundError && error.message === "Person not found") {
          return failure(
            json,
            "person_not_found",
            "No person with that personId is in this meeting's workspace; name the speaker instead.",
          );
        }
        if (error instanceof RecordingNotFoundError) return notVisible();
        if (error instanceof RecordingForbiddenError) return notOwner();
        if (error instanceof RecordingConflictError) {
          return failure(json, error.code, error.message);
        }
        throw error;
      }
    },
  );

  function notOwner() {
    return failure(
      json,
      "not_owner",
      "Only the person who recorded this meeting can share it or make it Only me.",
    );
  }

  /** Why corrections were refused, with the lines as they read now; nothing was saved. */
  function correctionRefused(
    outcome: Extract<TranscriptWordCorrectionOutcome, { ok: false }>,
    asked: ReadonlyArray<{ at: string; words: string }>,
    askedVersion: number | undefined,
  ) {
    const fix = asked[outcome.correction];
    const quoted = JSON.stringify(fix?.words ?? "");
    const at = fix?.at ?? "";
    const message = (() => {
      switch (outcome.refusal) {
        case "version_changed":
          return `The transcript is now version ${outcome.version.versionNumber}, not ${askedVersion}. Read the lines again with meeting_read and correct them there.`;
        case "line_not_found":
          return `No line starts at ${at}. Give the stamp of the line as meeting_read shows it; lines starting near it are below.`;
        case "words_not_found":
          return `${quoted} is not in the line at ${at}. It reads as below now (someone may have corrected it since); pass the words exactly as it reads.`;
        case "words_ambiguous":
          return `${quoted} is in the line at ${at} more than once. Include enough of the words around it that it occurs once.`;
        case "words_span_segments":
          return `${quoted} runs across two parts of the line at ${at}, which are corrected separately. Correct the words in each part (below) as two corrections.`;
        case "segment_emptied":
          return `Correcting ${quoted} would leave a part of the line at ${at} with no words. Correct it to something instead.`;
      }
    })();
    const which =
      asked.length > 1 ? `Correction ${outcome.correction + 1} of ${asked.length}: ` : "";
    return {
      ...json({
        error: {
          code: outcome.refusal,
          message: `${which}${message} Nothing was saved.`,
        },
        ...(outcome.lines.length > 0
          ? {
              lines: correctionLines(outcome, outcome.lines),
              ...(outcome.refusal === "words_span_segments"
                ? {
                    parts: [
                      ...new Map(
                        outcome.lines
                          .flat()
                          .map((segment) => [segment.index, segment.text.trim()] as const),
                      ).values(),
                    ],
                  }
                : {}),
            }
          : {}),
      }),
      isError: true,
    };
  }

  /** The one person in the meeting's people directory with this name, if exactly one. */
  async function personNamed(who: RecordingActor, name: string): Promise<string | null> {
    const matches = await recordingPeopleNamed(deps.db, { ...who, name });
    return matches.length === 1 ? matches[0]! : null;
  }

  /** An image's picture as the model gets it; null when it can't be read. */
  async function modelPicture(
    image: RecordingImageRecord,
  ): Promise<{ data: string; mimeType: string } | null> {
    if (!deps.objectStorage) return null;
    try {
      const stored = await deps.objectStorage.getObjectBytes(image.objectKey);
      return stored ? await shrinkMeetingPicture(stored.bytes) : null;
    } catch {
      return null;
    }
  }

  async function details(
    recording: Recording,
    who: RecordingActor,
    speakers: readonly RecordingSpeaker[],
    /** The other workspace of the organization storing the person's own meeting. */
    recordedIn: string | null,
    /** How many images people added to it. */
    imageCount = 0,
  ) {
    const recorder = (
      await readWorkspacePeople(deps.db, grant.workspaceId, [recording.ownerSubjectId])
    ).get(recording.ownerSubjectId);
    const versions = (
      await listRecordingTranscriptVersions(deps.db, { ...who, recordingId: recording.id })
    ).filter((version) => version.state === "complete");
    const notes = await listRecordingNotes(deps.db, { ...who, recordingId: recording.id });
    const notepad = notes.find((note) => note.kind === "notepad");
    const written = notes.find((note) => note.kind === "notes");
    const metadata = Object.keys(recording.metadata).length > 0 ? recording.metadata : null;
    return {
      id: recording.id,
      title: recording.title,
      named: recordingTitleSourceIsChosen(recording.titleSource),
      startedAt: recording.startedAt,
      duration: formatMeetingTimestamp(recording.durationMilliseconds),
      status: meetingStatus(recording),
      visibility: recording.visibility === "private" ? "only_me" : "workspace",
      ...(recordedIn ? { recordedIn } : {}),
      ...recordedByFields(recorder),
      recordedByYou: recording.ownerSubjectId === who.subjectId,
      speakers: speakers.map((speaker) => ({
        label: speaker.label,
        name: speaker.name,
        ...(speaker.personId ? { personId: speaker.personId } : {}),
        ...(speaker.source === "suggested" ? { suggested: true } : {}),
      })),
      ...(versions.length > 1
        ? {
            versions: versions.map((version) => ({
              id: version.id,
              ...versionSummary(version),
            })),
          }
        : {}),
      ...(recording.externalRef ? { externalRef: recording.externalRef } : {}),
      ...(metadata ? { metadata } : {}),
      ...(notepad && notepad.body.trim() ? { notepad: noteText(notepad) } : {}),
      notes: written
        ? { revision: written.revision, text: noteText(written) }
        : { revision: 0, text: null },
      ...(imageCount > 0 ? { images: imageCount } : {}),
      link: meetingLink(recording.id),
    };
  }
}

/**
 * A note's text from `start`, cut at MEETING_READ_NOTE_CHARS with a mark
 * saying how much is left and how to read on from where it was cut.
 */
function noteText(
  note: RecordingNote,
  readOn: "notesFrom" | "notepadFrom" = note.kind === "notes" ? "notesFrom" : "notepadFrom",
  start = 0,
): string {
  const end = start + MEETING_READ_NOTE_CHARS;
  const text = note.body.slice(start, end);
  if (end >= note.body.length) return text;
  return `${text}\n\n[… ${note.body.length - end} more characters not shown; pass ${readOn} ${end} to read on]`;
}

function transcriptNote(recording: Recording): string {
  if (recording.state === "capturing") return "still recording; no live preview is on";
  if (recording.state === "processing" || recording.transcript?.state === "processing") {
    return "transcribing; read again shortly";
  }
  if (recording.transcript?.state === "failed") return "the transcript failed";
  return "no transcript";
}

/** Lines that fit in `maxChars`, and the last segment they include. */
function renderWithin(
  segments: ReadonlyArray<Line & { key: number }>,
  maxChars: number,
): { text: string; kept: Line[]; lastKey: number | null; truncated: boolean } {
  let lastKey: number | null = null;
  // Turns are joined after choosing what fits, so a cut never splits a segment.
  const kept: Array<Line & { key: number }> = [];
  let used = 0;
  for (const segment of segments) {
    const cost = segment.text.length + 24 + (segment.speaker?.length ?? 0);
    if (kept.length > 0 && used + cost > maxChars) {
      const text = joinTurns(kept).map(renderLine).join("\n");
      return { text, kept, lastKey: kept.at(-1)!.key, truncated: true };
    }
    kept.push(segment);
    used += cost;
    lastKey = segment.key;
  }
  const text = joinTurns(kept).map(renderLine).join("\n");
  return { text, kept, lastKey, truncated: false };
}

type NumberedImage = { number: number; image: RecordingImageRecord };

/**
 * The lines with each image's line before the first line at its moment or
 * later (after them all when none is). A turn is never joined across an
 * image, so its line sits where it was taken.
 */
export function renderWithImages(segments: readonly Line[], images: readonly NumberedImage[]) {
  const out: string[] = [];
  let run: Line[] = [];
  let next = 0;
  const flush = () => {
    out.push(...joinTurns(run).map(renderLine));
    run = [];
  };
  for (const segment of segments) {
    while (
      next < images.length &&
      images[next]!.image.positionMilliseconds <= segment.startMilliseconds
    ) {
      flush();
      out.push(imageLine(images[next]!));
      next += 1;
    }
    run.push(segment);
  }
  flush();
  for (; next < images.length; next += 1) out.push(imageLine(images[next]!));
  return out.join("\n");
}

/** `[12:40] Image 2: screenshot of Safari, "Pull request #12" (example.com)`. */
function imageLine({ number, image }: NumberedImage): string {
  const context = image.context;
  const kind = image.source === "camera" ? "photo" : image.source;
  const what = [
    context?.app ? `${kind} of ${context.app}` : kind,
    context?.title
      ? `"${context.title.replace(/\s+/gu, " ").replaceAll('"', "'").slice(0, 200)}"`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  const host = context?.url ? hostOf(context.url) : null;
  return `[${formatMeetingTimestamp(image.positionMilliseconds)}] Image ${number}: ${what}${host ? ` (${host})` : ""}`;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

/** What goes with a picture: when, what kind, and the text of its window. */
export function imageDetails(number: number, image: RecordingImageRecord) {
  const context = image.context;
  const text = context?.text ?? "";
  const cut = text.length > MEETING_READ_IMAGE_TEXT_CHARS;
  return {
    image: number,
    at: formatMeetingTimestamp(image.positionMilliseconds),
    source: image.source,
    ...(context?.app ? { app: context.app } : {}),
    ...(context?.title ? { title: context.title } : {}),
    ...(context?.url ? { url: context.url } : {}),
    ...(text
      ? {
          windowText: cut ? text.slice(0, MEETING_READ_IMAGE_TEXT_CHARS) : text,
          ...(cut || context?.textTruncated ? { windowTextCut: true } : {}),
        }
      : {}),
  };
}

/** A picture at most MEETING_READ_IMAGE_EDGE pixels on its long side, as JPEG. */
export async function shrinkMeetingPicture(
  bytes: Uint8Array,
): Promise<{ data: string; mimeType: string }> {
  const output = await sharp(bytes, { limitInputPixels: 100_000_000 })
    .rotate()
    .resize({
      width: MEETING_READ_IMAGE_EDGE,
      height: MEETING_READ_IMAGE_EDGE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 82 })
    .toBuffer();
  return { data: output.toString("base64"), mimeType: "image/jpeg" };
}

/**
 * Who recorded a meeting: their name, when known, and next to it their person
 * id, which notify_user and other tools that take a person accept.
 */
function recordedByFields(recorder: WorkspacePerson | undefined): {
  recordedBy?: string;
  recordedById?: string;
} {
  if (!recorder) return {};
  return {
    ...(recorder.name ? { recordedBy: recorder.name } : {}),
    recordedById: recorder.personId,
  };
}
