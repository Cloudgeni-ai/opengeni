import {
  CreateRecordingTranscriptRequest,
  RecordingClientTimings,
  UpdateRecordingSegmentsRequest,
  UpdateRecordingSpeakersRequest,
  recordingTranscriptImported,
} from "@opengeni/contracts";
import { type ApiRouteDeps, requireAccessGrant } from "@opengeni/core";
import {
  createRecordingTranscriptVersion,
  getRecording,
  getRecordingTranscriptPage,
  importedRecordingNoAudioError,
  listRecordingTranscriptVersions,
  recordingAudioDeletedError,
  setCurrentRecordingTranscriptVersion,
  updateRecordingSegments,
  updateRecordingSpeakers,
} from "@opengeni/db";
import {
  type RecordingTimingStage,
  recordRecordingTiming,
  recordingTimingContext,
  startRecordingTiming,
} from "@opengeni/observability";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { parseRequestJson } from "../../http/request-body";
import { requireAiProcessingConsent } from "../ai-processing-consent";
import type { RecordingChoices } from "./model-choices";
import { base, guard, invalid, notFound, recordingIdParam } from "./requests";
import type { RecordingRouteContext } from "./route-context";

/** The longest a transcript list waits for a version to finish, under proxy timeouts. */
const TRANSCRIPT_WAIT_MAX_SECONDS = 25;

/** How often a waiting list looks at the version again: often at first, when a dictation finishes. */
const TRANSCRIPT_WAIT_FAST_CHECK_MILLISECONDS = 100;

const TRANSCRIPT_WAIT_FAST_SECONDS = 5;

const TRANSCRIPT_WAIT_SLOW_CHECK_MILLISECONDS = 1_000;

const clientTimingStages = {
  stopToLastPutMs: "stop_to_last_put",
  finalizeMs: "client_finalize",
  transcriptWaitMs: "client_transcript_wait",
  stopToTranscriptMs: "stop_to_transcript",
  stopToComposerMs: "stop_to_composer",
} as const satisfies Record<
  Exclude<keyof RecordingClientTimings, "purpose" | "microphoneSilent">,
  RecordingTimingStage
>;

function versionIdQuery(c: Context, name = "version"): string | undefined {
  const value = c.req.query(name);
  if (value === undefined) return undefined;
  if (!z.string().uuid().safeParse(value).success) throw notFound("Transcript version not found");
  return value;
}

export function registerRecordingTranscriptRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
  choices: RecordingChoices,
): void {
  const { db, observability } = deps;
  const { count, actorFor } = helpers;
  const { admitRecordingUsage, versionChoice, startTranscript } = choices;
  app.post(`${base}/:recordingId/timings`, async (c) => {
    // Authenticated diagnostic data, not a read or mutation of the recording.
    // A dictation must already be deleted when its composer insertion is measured.
    await requireAccessGrant(c, deps, c.req.param("workspaceId"), "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, RecordingClientTimings);
    const context = recordingTimingContext(recordingId, body.purpose);
    const microphone =
      body.microphoneSilent === undefined
        ? {}
        : { recordingMicrophone: body.microphoneSilent ? "silent" : "sound" };
    for (const key of Object.keys(clientTimingStages) as Array<keyof typeof clientTimingStages>) {
      const duration = body[key];
      if (duration !== undefined) {
        recordRecordingTiming(observability, context, clientTimingStages[key], duration, {
          recordingTimingSource: "client",
          ...microphone,
        });
      }
    }
    return c.body(null, 204);
  });

  app.get(`${base}/:recordingId/transcripts`, async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const recordingId = recordingIdParam(c);
    const waitFor = versionIdQuery(c, "waitFor");
    const waitSeconds = c.req.query("waitSeconds");
    const wait = waitSeconds === undefined ? 0 : Number(waitSeconds);
    if (!(Number.isFinite(wait) && wait >= 0 && wait <= TRANSCRIPT_WAIT_MAX_SECONDS)) {
      throw invalid(`waitSeconds must be between 0 and ${TRANSCRIPT_WAIT_MAX_SECONDS}`);
    }
    const list = () => guard(() => listRecordingTranscriptVersions(db, { ...actor, recordingId }));
    const timing = recordingTimingContext(recordingId);
    const workStarted = performance.now();
    let sleepingMs = 0;
    let endWait: ReturnType<typeof startRecordingTiming> | undefined;
    let versions = await list();
    // Answer the moment the awaited version (or the newest) is heard or fails,
    // so a client learns its text is ready without checking every second.
    const started = Date.now();
    const deadline = started + wait * 1_000;
    const signal = c.req.raw.signal;
    const awaitedVersion = () =>
      waitFor
        ? versions.find((version) => version.id === waitFor)
        : [...versions].sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    try {
      while (Date.now() < deadline && !signal.aborted) {
        const awaited = awaitedVersion();
        if (!awaited || awaited.state === "complete" || awaited.state === "failed") break;
        const check =
          Date.now() - started < TRANSCRIPT_WAIT_FAST_SECONDS * 1_000
            ? TRANSCRIPT_WAIT_FAST_CHECK_MILLISECONDS
            : TRANSCRIPT_WAIT_SLOW_CHECK_MILLISECONDS;
        endWait ??= startRecordingTiming(observability, timing, "transcript_long_poll_wait");
        const sleepStarted = performance.now();
        await new Promise((resolve) => setTimeout(resolve, Math.min(check, deadline - Date.now())));
        sleepingMs += performance.now() - sleepStarted;
        versions = await list();
      }
      const awaited = endWait ? awaitedVersion() : undefined;
      endWait?.(
        signal.aborted
          ? "cancelled"
          : awaited?.state === "failed"
            ? "failed"
            : awaited?.state === "complete" || !awaited
              ? "ready"
              : "timeout",
      );
    } catch (error) {
      endWait?.("failed");
      throw error;
    } finally {
      recordRecordingTiming(
        observability,
        timing,
        "transcript_list_work",
        performance.now() - workStarted - sleepingMs,
      );
    }
    return c.json({ versions });
  });

  app.post(`${base}/:recordingId/transcripts`, async (c) => {
    await requireAiProcessingConsent(c, deps);
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, CreateRecordingTranscriptRequest);
    const recording = await guard(() => getRecording(db, { ...actor, recordingId }));
    if (recording.purpose === "dictation" && body.transcription) {
      throw invalid("A dictation uses the workspace's voice input model");
    }
    // Said before choosing a model or checking credits, which a meeting
    // without audio never needs.
    if (recordingTranscriptImported(recording.transcript)) {
      await guard(async () => {
        throw importedRecordingNoAudioError();
      });
    }
    if (recording.audioDeletedAt) {
      await guard(async () => {
        throw recordingAudioDeletedError();
      });
    }
    // Dictations are paid for with credits, which their ledger debit counts.
    if (recording.purpose !== "dictation") await admitRecordingUsage(actor);
    const { refused, ...transcription } = await versionChoice(
      actor,
      recording,
      body.transcription ?? recording.transcription,
    );
    if (refused) throw refused;
    const version = await guard(() =>
      createRecordingTranscriptVersion(db, {
        ...actor,
        recordingId,
        versionId: crypto.randomUUID(),
        transcription,
      }),
    );
    await startTranscript(actor.accountId, recording, version.id);
    // Asking again is the clearest sign a transcript wasn't good enough.
    count("opengeni_recording_transcript_reruns_total", "Transcripts asked for again.", {
      purpose: recording.purpose,
      provider: version.providerId,
      model: version.model,
    });
    return c.json(version, 202);
  });

  app.get(`${base}/:recordingId/transcript`, async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const recordingId = recordingIdParam(c);
    const after = c.req.query("after");
    const limit = c.req.query("limit");
    const afterIndex = after === undefined ? undefined : Number(after);
    if (afterIndex !== undefined && !(Number.isInteger(afterIndex) && afterIndex >= 0)) {
      throw invalid("after must be a segment index");
    }
    return c.json(
      await guard(() =>
        getRecordingTranscriptPage(db, {
          ...actor,
          recordingId,
          versionId: versionIdQuery(c),
          after: afterIndex,
          limit: limit === undefined ? undefined : Number(limit) || undefined,
        }),
      ),
    );
  });

  app.post(`${base}/:recordingId/transcripts/:versionId/current`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const versionId = c.req.param("versionId") ?? "";
    if (!z.string().uuid().safeParse(versionId).success)
      throw notFound("Transcript version not found");
    return c.json(
      await guard(() =>
        setCurrentRecordingTranscriptVersion(db, { ...actor, recordingId, versionId }),
      ),
    );
  });

  app.patch(`${base}/:recordingId/speakers`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, UpdateRecordingSpeakersRequest);
    return c.json({
      speakers: await guard(() =>
        updateRecordingSpeakers(db, {
          ...actor,
          recordingId,
          versionId: versionIdQuery(c),
          assignments: body.assignments,
          segmentOverrides: body.segmentOverrides,
          rejectSuggestions: body.rejectSuggestions,
        }),
      ),
    });
  });

  app.patch(`${base}/:recordingId/segments`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, UpdateRecordingSegmentsRequest);
    return c.json({
      segments: await guard(() =>
        updateRecordingSegments(db, {
          ...actor,
          recordingId,
          versionId: versionIdQuery(c),
          edits: body.edits,
        }),
      ),
    });
  });
}
