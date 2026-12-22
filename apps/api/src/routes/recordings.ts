import {
  CreateCallRecordingRequest,
  CreateRecordingPersonRequest,
  CreateRecordingRequest,
  ImportRecordingTranscriptRequest,
  RecordingCapturePurpose,
  RecordingNoteKind,
  RememberRecordingPersonVoiceRequest,
  SaveRecordingNoteRequest,
  TakeDictationRequest,
  UpcomingMeetingsResponse,
  UpdateRecordingRequest,
  importedRecordingTranscriptSegments,
  recordingMediaRetention,
  recordingMicrophoneIsOwner,
  resolveWorkspaceRecordingSettings,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type ApiRouteDeps,
  requireAccessGrant,
  requireSessionAuthorization,
  withResolvedSessionAuthorization,
} from "@opengeni/core";
import {
  type SpeechToTextDeployment,
  dictationChoiceOf,
} from "@opengeni/core/transcription-service";
import {
  RecordingForbiddenError,
  createCallRecording,
  createRecording,
  createRecordingPerson,
  forgetRecordingPersonVoice,
  getRecording,
  getRecordingTrackPreparedObject,
  getWorkspace,
  importRecordingTranscript,
  listRecordingNotes,
  listRecordingPeople,
  listRecordingsWithOwnElsewhere,
  markRecordingDeleting,
  meetingSummaryStatus,
  ownMeetingsReaching,
  ownRecordingWorkspaces,
  recordAuditEvent,
  rememberRecordingPersonVoice,
  saveRecordingNote,
  takeDictation,
  updateRecording,
  workspaceMemberDisplayName,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { ApiHttpError } from "../http/api-error";
import { parseRequestJson } from "../http/request-body";
import { userContentSignedGetUrlOptions } from "../http/user-content";
import {
  meetingCalendarLookup,
  meetingCalendarTitle,
  upcomingMeetings,
} from "../meeting-calendar-title";
import { requireAiProcessingConsent } from "./ai-processing-consent";
import { registerLiveRecordingRoutes } from "./recordings/live";
import {
  type RecordingChoices,
  createRecordingChoices,
  meetingLanguage,
  registerRecordingModelRoutes,
} from "./recordings/model-choices";
import {
  PLAYBACK_URL_SECONDS,
  base,
  guard,
  invalid,
  notFound,
  recordingIdParam,
  shownHere,
  storedTranscription,
} from "./recordings/requests";
import {
  type RecordingRouteContext,
  createRecordingRouteContext,
} from "./recordings/route-context";
import { registerRecordingTranscriptRoutes } from "./recordings/transcripts";
import { registerRecordingImageRoutes, registerRecordingUploadRoutes } from "./recordings/uploads";
import { sessionAuthorizationHttpError } from "./sessions";

export { meetingLanguage, meetingKeyterms } from "./recordings/model-choices";

/** The type the worker stored a prepared track with, read from its key's extension. */
function preparedTrackContentType(objectKey: string): string {
  return objectKey.endsWith(".m4a") ? "audio/mp4" : "audio/webm";
}

function personIdParam(c: Context): string {
  const personId = c.req.param("personId") ?? "";
  if (!z.string().uuid().safeParse(personId).success) throw notFound("Person not found");
  return personId;
}

function registerRecordingCollectionRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
  choices: RecordingChoices,
): void {
  const { db, observability } = deps;
  const { deployment, ownerCalendar, actorFor, sameGrantIn } = helpers;
  const { admitRecordingUsage, transcriptionChoice, dictationPolicy } = choices;
  /** The person's other workspaces of the organization this request may list meetings in. */
  async function ownListableElsewhere(
    c: Context,
    actor: { workspaceId: string; subjectId: string; accountId: string },
  ): Promise<{ id: string; name: string }[]> {
    const candidates = await ownRecordingWorkspaces(db, actor);
    const allowed: { id: string; name: string }[] = [];
    for (let start = 0; start < candidates.length; start += 8) {
      const batch = candidates.slice(start, start + 8);
      const grants = await Promise.all(
        batch.map((workspace) => sameGrantIn(c, workspace.id, "sessions:read", actor)),
      );
      batch.forEach((workspace, index) => {
        if (grants[index]) allowed.push({ id: workspace.id, name: workspace.name });
      });
    }
    return allowed;
  }

  app.get(base, async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const beforeStartedAt = c.req.query("beforeStartedAt");
    const beforeId = c.req.query("beforeId");
    const limit = Number(c.req.query("limit") ?? 50);
    let before: { startedAt: Date; id: string } | undefined;
    if (beforeStartedAt || beforeId) {
      const startedAt = new Date(beforeStartedAt ?? "");
      if (Number.isNaN(startedAt.getTime()) || !z.string().uuid().safeParse(beforeId).success) {
        throw invalid("beforeStartedAt and beforeId must be given together");
      }
      before = { startedAt, id: beforeId! };
    }
    const query = c.req.query("query")?.slice(0, 200);
    const externalRef = c.req.query("externalRef")?.slice(0, 512);
    const person = c.req.query("person")?.slice(0, 200);
    // Dictations are private, so listing them shows the caller's own.
    const purpose = RecordingCapturePurpose.safeParse(c.req.query("purpose") ?? "meeting");
    if (!purpose.success) throw invalid("purpose must be meeting or dictation");
    const instant = (name: string): Date | undefined => {
      const value = c.req.query(name);
      if (!value) return undefined;
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) throw invalid(`${name} must be a date and time`);
      return parsed;
    };
    // With the person's own Only me meetings from their other workspaces of
    // this organization, each saying where it is stored.
    const page = await listRecordingsWithOwnElsewhere(db, {
      elsewhere:
        (purpose.data ?? "meeting") === "meeting" && !externalRef
          ? await ownListableElsewhere(c, actor)
          : [],
      reachingWorkspaceId: await ownMeetingsReaching(db, actor),
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      query: query || undefined,
      person: person || undefined,
      startedFrom: instant("startedFrom"),
      startedTo: instant("startedTo"),
      externalRef: externalRef || undefined,
      purpose: purpose.data,
      before,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    return c.json({
      recordings: page.recordings.map((recording) => {
        const name = page.sourceWorkspaces.get(recording.workspaceId);
        return name === undefined
          ? recording
          : { ...recording, sourceWorkspace: { id: recording.workspaceId, name } };
      }),
      nextBefore: page.nextBefore,
    });
  });

  app.post(base, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const body = await parseRequestJson(c, CreateRecordingRequest);
    if (body.purpose === "dictation") {
      // Dictation is typing by voice: the workspace's voice input decides
      // whether and how it is heard, and only its owner ever sees it.
      await dictationPolicy(actor.workspaceId);
      if (body.tracks.length !== 1 || body.tracks[0]!.source !== "microphone") {
        throw invalid("A dictation has exactly one microphone track");
      }
      // The workspace's voice input picks the model unless the dictation
      // names one (a desktop shortcut's own model); it also names the
      // language it is spoken in (or none to detect it) and the words to
      // listen for.
      const { language, keyterms, providerId, model, ...other } = body.transcription ?? {};
      if (Object.keys(other).length > 0) {
        throw invalid("A dictation can set only its provider, model, language and keyterms");
      }
      if (model && !providerId) throw invalid("A dictation's model needs its provider");
      const named = providerId ? dictationChoiceOf(deployment, providerId, model) : null;
      if (providerId && !named) {
        throw new ApiHttpError(400, {
          code: "validation_failed",
          message: "This transcription model is not offered for dictation here.",
          retryable: false,
          details: { code: "unknown_model", providerId, model: model ?? null },
        });
      }
      const result = await guard(() =>
        createRecording(db, {
          ...actor,
          purpose: "dictation",
          recordingId: body.recordingId,
          title: body.title ?? "Dictation",
          visibility: "private",
          startedAt: body.startedAt ? new Date(body.startedAt) : undefined,
          externalRef: body.externalRef,
          metadata: body.metadata,
          tracks: body.tracks,
          ...(named || language || keyterms?.length
            ? {
                transcription: {
                  ...(named ? { providerId: named.id, model: named.model.model } : {}),
                  ...(language ? { language } : {}),
                  ...(keyterms?.length ? { keyterms } : {}),
                },
              }
            : {}),
        }),
      );
      if (result.recording.purpose !== "dictation") {
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "This recording id is already a meeting.",
          retryable: false,
          details: { code: "purpose_mismatch" },
        });
      }
      return c.json(result.recording, result.created ? 201 : 200);
    }
    await admitRecordingUsage(actor);
    const workspace = await getWorkspace(db, actor.workspaceId);
    const settings = resolveWorkspaceRecordingSettings(workspace?.settings);
    if (body.transcription) await transcriptionChoice(actor, body.transcription);
    const language = meetingLanguage(body.transcription?.language, settings);
    const transcription =
      body.transcription || language
        ? {
            ...storedTranscription(body.transcription ?? {}),
            ...(language ? { language } : {}),
          }
        : undefined;
    // Computer or tab audio makes the microphone the owner, named in the live
    // preview and the transcript. The name Opengeni has for them comes first;
    // an embedding app's own users may have none, so theirs is next.
    const startedAt = body.startedAt ? new Date(body.startedAt) : new Date();
    // Both lookups run at once; neither failing stops the recording.
    const [memberName, calendarTitle] = await Promise.all([
      recordingMicrophoneIsOwner(body.tracks)
        ? workspaceMemberDisplayName(db, actor).catch((error: unknown) => {
            // The recording starts regardless; the microphone stays unnamed until then.
            observability?.warn("couldn't read the recording owner's name", {
              workspaceId: actor.workspaceId,
              error: errorMessage(error),
            });
            return null;
          })
        : null,
      // Without a name from the person, the owner's calendar event at the
      // time names it: the one it was started for, or one under way. One
      // about to start names it only once it ends, if it mostly fell in it.
      // Capture is already running, so this never delays it.
      body.title === undefined || body.titleSource === "app"
        ? meetingCalendarTitle(ownerCalendar(actor), {
            subjectId: actor.subjectId,
            at: startedAt,
            ...(body.calendarEvent ? { event: body.calendarEvent } : {}),
            ...(body.callApp ? { callApp: body.callApp } : {}),
          })
        : null,
    ]);
    const ownerName = recordingMicrophoneIsOwner(body.tracks)
      ? (memberName ?? body.ownerName ?? null)
      : null;
    const result = await guard(() =>
      createRecording(db, {
        ...actor,
        recordingId: body.recordingId,
        ...(calendarTitle
          ? { title: calendarTitle, titleSource: "calendar" as const }
          : { title: body.title, titleSource: body.titleSource }),
        visibility: body.visibility ?? settings.defaultVisibility ?? "private",
        startedAt,
        externalRef: body.externalRef,
        // The calendar event it was started for stays with it.
        metadata: body.calendarEvent
          ? { ...body.metadata, calendarEvent: body.calendarEvent }
          : body.metadata,
        // Both, for naming it when it ends, where replacing the product's
        // metadata can't drop them.
        nameHints: {
          ...(body.calendarEvent ? { calendarEvent: body.calendarEvent } : {}),
          ...(body.callApp ? { callApp: body.callApp } : {}),
        },
        tracks: body.tracks,
        transcription,
        ownerName,
      }),
    );
    if (result.recording.purpose !== "meeting") {
      throw new ApiHttpError(409, {
        code: "conflict",
        message: "This recording id is already a dictation.",
        retryable: false,
        details: { code: "purpose_mismatch" },
      });
    }
    return c.json(result.recording, result.created ? 201 : 200);
  });

  /**
   * The recording of one voice call: what its caller says and shows, on the
   * call's clock, for the chat's agent to fetch exact stretches of. Only the
   * call's owner creates it; it is theirs only, never listed or transcribed,
   * and deleted a day after the call. A workspace that keeps no recording
   * audio (`retention.audioDays` 0) records no calls: this refuses, and the
   * caller's client stops recording quietly. Chunks go up through `uploads`
   * and `chunks/complete`; it needs no finalize.
   */
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId/recording",
    async (c) => {
      const actor = await actorFor(c, "sessions:create");
      const sessionId = c.req.param("sessionId") ?? "";
      const realtimeId = c.req.param("realtimeId") ?? "";
      if (!z.string().uuid().safeParse(sessionId).success) throw notFound("Session not found");
      if (!z.string().uuid().safeParse(realtimeId).success) throw notFound("Voice call not found");
      const body = await parseRequestJson(c, CreateCallRecordingRequest);
      // This route is registered outside the session module, so it calls the
      // session authorization seam itself (the chat's ACL, its owner fence
      // and agent-attempt scopes), before anything else answers.
      const grant = await requireAccessGrant(c, deps, actor.workspaceId, "sessions:create");
      const authorization = await requireSessionAuthorization(deps, grant, {
        sessionId,
        operation: "session.realtime.control",
        surface: "http",
      }).catch((error: unknown) => {
        throw sessionAuthorizationHttpError(error);
      });
      const workspace = await getWorkspace(db, actor.workspaceId);
      if (!recordingMediaRetention(workspace?.settings).record) {
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "This workspace keeps no recording audio, so voice calls are not recorded.",
          retryable: false,
          details: { code: "call_recording_off" },
        });
      }
      const create = () =>
        guard(() =>
          guardHidden(() =>
            createCallRecording(db, {
              ...actor,
              sessionId,
              realtimeId,
              recordingId: body.recordingId,
              audioMimeType: body.audioMimeType,
              startedMillisecondsAgo: body.startedMillisecondsAgo,
            }),
          ),
        );
      const result = authorization
        ? await withResolvedSessionAuthorization(authorization, create)
        : await create();
      return c.json(
        {
          recording: result.recording,
          elapsedMilliseconds: result.elapsedMilliseconds,
          created: result.created,
        },
        result.created ? 201 : 200,
      );
    },
  );

  /**
   * Take a transcribed dictation into a chat, once. The message its owner
   * then sends there names it (`dictationRecordingIds`) and carries a
   * reference to its audio for the chat's agent. A workspace that keeps no
   * recording audio takes none: the dictation is deleted now, as inserting
   * its text always did, and the answer is `taken: false` (the message is
   * its text alone). A second take answers 409 `already_taken`.
   */
  app.post(`${base}/:recordingId/take`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, TakeDictationRequest);
    // The chat the dictation is taken into goes through the session seam.
    const grant = await requireAccessGrant(c, deps, actor.workspaceId, "sessions:create");
    const authorization = await requireSessionAuthorization(deps, grant, {
      sessionId: body.sessionId,
      operation: "session.composer.write",
      surface: "http",
    }).catch((error: unknown) => {
      throw sessionAuthorizationHttpError(error);
    });
    const workspace = await getWorkspace(db, actor.workspaceId);
    const keepAudio = recordingMediaRetention(workspace?.settings).record;
    const take = () =>
      guard(() =>
        guardHidden(() =>
          takeDictation(db, { ...actor, recordingId, sessionId: body.sessionId, keepAudio }),
        ),
      );
    const result = authorization
      ? await withResolvedSessionAuthorization(authorization, take)
      : await take();
    if (!result.taken) {
      await deps.workflowClient.startRecordingWorkflow?.({
        kind: "deletion",
        accountId: actor.accountId,
        workspaceId: actor.workspaceId,
        recordingId,
        versionId: null,
        ownerSubjectId: result.ownerSubjectId,
      });
    }
    return c.json({ taken: result.taken });
  });

  /**
   * A meeting from a transcript that already exists, such as one exported
   * from another meeting tool, or a fixture for tests: ready at once, with
   * no audio and nothing to pay for. Its notes are written as a recorded
   * meeting's are once its transcript is ready.
   */
  app.post(`${base}/import-transcript`, async (c) => {
    await requireAiProcessingConsent(c, deps);
    const actor = await actorFor(c, "sessions:create");
    const body = await parseRequestJson(c, ImportRecordingTranscriptRequest);
    const workspace = await getWorkspace(db, actor.workspaceId);
    const settings = resolveWorkspaceRecordingSettings(workspace?.settings);
    const result = await guard(() =>
      importRecordingTranscript(db, {
        ...actor,
        recordingId: body.recordingId ?? crypto.randomUUID(),
        versionId: crypto.randomUUID(),
        title: body.title,
        startedAt: body.startedAt ? new Date(body.startedAt) : undefined,
        visibility: body.visibility ?? settings.defaultVisibility ?? "private",
        externalRef: body.externalRef,
        metadata: body.metadata,
        language: body.language,
        segments: importedRecordingTranscriptSegments(body.segments),
      }),
    );
    // Starting it again for a repeated import does nothing once it has run,
    // and starts it when the first attempt's start was lost.
    await deps.workflowClient.startImportedRecordingSummary?.({
      accountId: actor.accountId,
      workspaceId: result.recording.workspaceId,
      recordingId: result.recording.id,
      versionId: result.version.id,
      ownerSubjectId: result.recording.ownerSubjectId,
    });
    return c.json(result.recording, result.created ? 201 : 200);
  });

  // The caller's own meetings about to start, with the links that join them,
  // for a reminder that joins one and starts its recording (the desktop app's).
  app.get("/v1/workspaces/:workspaceId/upcoming-meetings", async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const result = await upcomingMeetings(
      meetingCalendarLookup({
        db,
        settings: deps.settings,
        workspaceId: actor.workspaceId,
        subjectId: actor.subjectId,
        ...(deps.meetingCalendarFetch ? { fetch: deps.meetingCalendarFetch } : {}),
        onProblem: (problem) =>
          observability?.warn("couldn't read the caller's calendar for upcoming meetings", {
            workspaceId: actor.workspaceId,
            providerDomain: problem.providerDomain,
            reason: problem.reason,
          }),
      }),
      { subjectId: actor.subjectId, now: new Date() },
    );
    c.header("Cache-Control", "no-store");
    return c.json(UpcomingMeetingsResponse.parse(result));
  });
}

function registerRecordingAccessRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
): void {
  const { db } = deps;
  const { actorFor, sameGrantIn } = helpers;
  app.get(`${base}/:recordingId`, async (c) => {
    const actor = await actorFor(c, "sessions:read");
    return c.json(
      shownHere(
        await guard(() => getRecording(db, { ...actor, recordingId: recordingIdParam(c) })),
        actor,
      ),
    );
  });

  app.patch(`${base}/:recordingId`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, UpdateRecordingRequest);
    // A team workspace to share it with implies sharing it.
    const sharedWorkspaceId =
      body.sharedWorkspaceId === actor.workspaceId ? null : body.sharedWorkspaceId;
    if (sharedWorkspaceId && body.visibility === "private") {
      throw invalid("sharedWorkspaceId needs visibility workspace");
    }
    const visibility = body.sharedWorkspaceId ? (body.visibility ?? "workspace") : body.visibility;
    // Sharing without naming a workspace shares with the one that stores the
    // meeting, so it is done there, where everyone it is shared with sees it.
    if (
      actor.sourceWorkspace &&
      visibility === "workspace" &&
      body.sharedWorkspaceId === undefined
    ) {
      throw new ApiHttpError(409, {
        code: "conflict",
        message: "Share this meeting from the workspace it was recorded in.",
        retryable: false,
      });
    }
    // Another workspace to share it with: one of the owner's team workspaces
    // of the organization where they may start work, for a meeting stored in
    // their Personal workspace. A meeting a team workspace stores is shared
    // only there, where it always shows once shared.
    if (sharedWorkspaceId) {
      // A meeting this person can't change here is not found, as elsewhere.
      await guard(() => getRecording(db, { ...actor, recordingId }));
      if ((await ownMeetingsReaching(db, actor)) !== null) {
        throw new ApiHttpError(409, {
          code: "conflict",
          message: actor.sourceWorkspace
            ? `This meeting belongs to ${actor.sourceWorkspace.name}, so it can be shared only there.`
            : "This meeting belongs to this workspace, so it can be shared only here.",
          retryable: false,
        });
      }
      const target = (await ownRecordingWorkspaces(db, actor)).find(
        (workspace) => workspace.id === sharedWorkspaceId && workspace.personal !== true,
      );
      if (!target || !(await sameGrantIn(c, target.id, "sessions:create", actor))) {
        throw invalid(
          "sharedWorkspaceId must be a team workspace of this organization you belong to",
        );
      }
    }
    // Where an Only me meeting works: the owner's own other workspaces of the
    // organization. Its own workspace and their Personal workspace always
    // have it, so they aren't stored.
    let reachWorkspaceIds = body.reachWorkspaceIds;
    if (reachWorkspaceIds) {
      const own = await ownRecordingWorkspaces(db, actor);
      const known = new Map(own.map((workspace) => [workspace.id, workspace]));
      const unknown = reachWorkspaceIds.filter((id) => id !== actor.workspaceId && !known.has(id));
      if (unknown.length > 0) {
        throw invalid("reachWorkspaceIds must be workspaces of this organization you belong to");
      }
      reachWorkspaceIds = reachWorkspaceIds.filter((id) => known.get(id)?.personal !== true);
    }
    return c.json(
      shownHere(
        await guard(() =>
          updateRecording(db, {
            ...actor,
            recordingId,
            ...body,
            visibility,
            ...(body.sharedWorkspaceId === undefined ? {} : { sharedWorkspaceId }),
            ...(reachWorkspaceIds === undefined ? {} : { reachWorkspaceIds }),
          }),
        ),
        actor,
      ),
    );
  });

  app.delete(`${base}/:recordingId`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const { ownerSubjectId } = await guard(() =>
      markRecordingDeleting(db, { ...actor, recordingId }),
    );
    await deps.workflowClient.startRecordingWorkflow?.({
      kind: "deletion",
      accountId: actor.accountId,
      workspaceId: actor.workspaceId,
      recordingId,
      versionId: null,
      ownerSubjectId,
    });
    return c.body(null, 204);
  });
}

function registerRecordingNoteRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
): void {
  const { db } = deps;
  const { actorFor } = helpers;
  /** The meeting's notepad and written-up notes. */
  app.get(`${base}/:recordingId/notes`, async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const recordingId = recordingIdParam(c);
    // The summary first: a chat read as finished has saved its notes before the notes are read.
    const summary = await guard(() => meetingSummaryStatus(db, { ...actor, recordingId }));
    const notes = await guard(() => listRecordingNotes(db, { ...actor, recordingId }));
    return c.json({ notes, summary });
  });

  app.put(`${base}/:recordingId/notes/:kind`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const kind = RecordingNoteKind.safeParse(c.req.param("kind"));
    if (!kind.success) throw notFound("Notes not found");
    const body = await parseRequestJson(c, SaveRecordingNoteRequest);
    return c.json(
      await guard(() =>
        saveRecordingNote(db, {
          ...actor,
          recordingId,
          kind: kind.data,
          body: body.body,
          expectedRevision: body.expectedRevision,
        }),
      ),
    );
  });
}

function registerRecordingPeopleRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
): void {
  const { db } = deps;
  const { actorFor, storage } = helpers;
  /** A short-lived link to a track's prepared audio, for playback. */
  app.get(`${base}/:recordingId/tracks/:trackNumber/audio`, async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const recordingId = recordingIdParam(c);
    const trackNumber = Number(c.req.param("trackNumber"));
    if (!Number.isInteger(trackNumber) || trackNumber < 0 || trackNumber > 7)
      throw notFound("Track not found");
    const prepared = await guard(() =>
      getRecordingTrackPreparedObject(db, { ...actor, recordingId, trackNumber }),
    );
    if (!prepared) {
      // Deleted audio is never coming back; anything else is still being prepared.
      if ((await guard(() => getRecording(db, { ...actor, recordingId }))).audioDeletedAt) {
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "This meeting's audio was deleted.",
          retryable: false,
          details: { code: "audio_deleted" },
        });
      }
      throw new ApiHttpError(409, {
        code: "conflict",
        message: "This track's audio is still being prepared.",
        retryable: true,
        details: { code: "audio_not_ready" },
      });
    }
    const link = await storage().createGetUrl({
      key: prepared.objectKey,
      expiresInSeconds: PLAYBACK_URL_SECONDS,
      audience: "public",
      ...userContentSignedGetUrlOptions(preparedTrackContentType(prepared.objectKey)),
    });
    await recordAuditEvent(db, {
      accountId: actor.accountId,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      action: "recording.signed_audio.issued",
      targetType: "recording",
      targetId: recordingId,
      metadata: { recordingId, trackNumber, expiresAt: link.expiresAt.toISOString() },
    });
    return c.json({
      url: link.url,
      expiresAt: link.expiresAt.toISOString(),
      mimeType: prepared.objectKey.endsWith(".m4a") ? "audio/mp4" : "audio/webm",
      bytes: prepared.bytes,
    });
  });

  app.get("/v1/workspaces/:workspaceId/recording-people", async (c) => {
    const actor = await actorFor(c, "sessions:read");
    return c.json({
      people: await listRecordingPeople(db, {
        ...actor,
        query: c.req.query("query")?.slice(0, 200),
      }),
    });
  });

  app.post("/v1/workspaces/:workspaceId/recording-people", async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const body = await parseRequestJson(c, CreateRecordingPersonRequest);
    const { personId, ...person } = body;
    const result = await guard(() =>
      createRecordingPerson(db, { ...actor, personId: personId ?? crypto.randomUUID(), ...person }),
    );
    return c.json(result.person, result.created ? 201 : 200);
  });

  /** Agree to have a person's voice remembered (members for themselves). */
  app.put("/v1/workspaces/:workspaceId/recording-people/:personId/voice", async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const personId = personIdParam(c);
    const body = await parseRequestJson(c, RememberRecordingPersonVoiceRequest);
    const workspace = await getWorkspace(db, actor.workspaceId);
    if (resolveWorkspaceRecordingSettings(workspace?.settings).voiceprints !== true) {
      throw new ApiHttpError(409, {
        code: "conflict",
        message:
          "This workspace does not recognize voices. An admin can turn it on in Meetings settings.",
        retryable: false,
        details: { code: "voice_recognition_off" },
      });
    }
    const person = await guard(() =>
      rememberRecordingPersonVoice(db, { ...actor, personId, consent: body.consent }),
    );
    await recordAuditEvent(db, {
      accountId: actor.accountId,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      action: "recording.voice.remembered",
      targetType: "recording_person",
      targetId: personId,
      metadata: { personId, consent: body.consent },
    });
    return c.json(person);
  });

  /** Forget a person's voice and withdraw their agreement. */
  app.delete("/v1/workspaces/:workspaceId/recording-people/:personId/voice", async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const personId = personIdParam(c);
    const person = await guard(() => forgetRecordingPersonVoice(db, { ...actor, personId }));
    await recordAuditEvent(db, {
      accountId: actor.accountId,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      action: "recording.voice.forgotten",
      targetType: "recording_person",
      targetId: personId,
      metadata: { personId },
    });
    return c.json(person);
  });
}

/**
 * Recordings: captured conversations made of audio tracks. Clients record
 * locally, upload chunks straight to storage with presigned URLs, then
 * finalize; the worker prepares the audio and makes transcript versions.
 */
export function registerRecordingRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  options: { deployment?: SpeechToTextDeployment } = {},
): void {
  const helpers = createRecordingRouteContext(deps, options);
  const choices = createRecordingChoices(deps, helpers);
  registerRecordingCollectionRoutes(app, deps, helpers, choices);
  registerRecordingAccessRoutes(app, deps, helpers);
  registerRecordingUploadRoutes(app, deps, helpers, choices);
  registerRecordingTranscriptRoutes(app, deps, helpers, choices);
  registerRecordingNoteRoutes(app, deps, helpers);
  registerRecordingImageRoutes(app, deps, helpers);
  registerRecordingPeopleRoutes(app, deps, helpers);
  registerRecordingModelRoutes(app, deps, helpers);
  registerLiveRecordingRoutes(app, deps, helpers, choices);
}

/** Map the data layer's errors to public API errors. */
/**
 * `guard` for the call and dictation routes: a recording the requester may
 * not see is not found (404), so another participant of a shared chat learns
 * nothing about a call recording or dictation that is not theirs.
 */
async function guardHidden<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof RecordingForbiddenError) throw notFound("Recording not found");
    throw error;
  }
}
