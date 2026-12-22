import {
  AppendRecordingLiveSegmentsRequest,
  CompleteRecordingChunksRequest,
  CreateRecordingImageRequest,
  CreateRecordingLiveSessionRequest,
  CreateRecordingPersonRequest,
  CreateRecordingRequest,
  CreateCallRecordingRequest,
  TakeDictationRequest,
  UpcomingMeetingsResponse,
  CreateRecordingTranscriptRequest,
  CreateRecordingUploadsRequest,
  ImportRecordingTranscriptRequest,
  importedRecordingTranscriptSegments,
  RecordingCapturePurpose,
  RecordingClientTimings,
  recordingTranscriptImported,
  RECORDING_UPLOAD_BATCH_MAX,
  FinalizeRecordingRequest,
  RecordingNoteKind,
  RememberRecordingPersonVoiceRequest,
  resolveWorkspaceVoiceInputEnabled,
  recordingMicrophoneIsOwner,
  recordingMediaRetention,
  callRecordingFrameProblem,
  CALL_RECORDING_FRAMES_TRACK,
  resolveWorkspaceRecordingSettings,
  SaveRecordingNoteRequest,
  UpdateRecordingRequest,
  UpdateRecordingSegmentsRequest,
  UpdateRecordingSpeakersRequest,
  WorkspaceVoiceInputSettings,
  type Recording,
  type RecordingChunkUpload,
  type RecordingImage,
  type RecordingLiveSession,
  type RecordingTranscriptionModel,
  type RecordingTranscriptionOptions,
  type RecordingTranscriptionRequest,
  type WorkspaceRecordingSettings,
  REGION_RESTRICTED,
} from "@opengeni/contracts";
import {
  estimateRecordingTranscriptionCostMicros,
  findRecordingTranscriptionModel,
  RecordingTranscriptionError,
  requireAccessGrant,
  requireSessionAuthorization,
  TranscriptionBillingRefusedError,
  TranscriptionServiceError,
  withResolvedSessionAuthorization,
  type ApiRouteDeps,
  type TranscriptionBilling,
  type TranscriptionSettlement,
} from "@opengeni/core";
import {
  appendRecordingLiveSegments,
  checkWorkspaceAllowance,
  createCallRecording,
  createRecording,
  createRecordingPerson,
  createRecordingTranscriptVersion,
  deleteRecordingImage,
  finalizeRecording,
  forgetRecordingPersonVoice,
  getRecording,
  getRecordingImage,
  getRecordingTrackPreparedObject,
  getRecordingTranscriptPage,
  getWorkspace,
  importRecordingTranscript,
  importedRecordingNoAudioError,
  recordingAudioDeletedError,
  takeDictation,
  workspaceMemberDisplayName,
  listRecordingChunks,
  listRecordingImages,
  listRecordingLiveSegments,
  listRecordingNotes,
  listRecordingPeople,
  listRecordingsWithOwnElsewhere,
  meetingSummaryStatus,
  ownRecordingHome,
  ownMeetingsReaching,
  ownRecordingWorkspaces,
  recordingVisible,
  sharedRecordingHome,
  listRecordingTranscriptVersions,
  markRecordingChunksUploaded,
  markRecordingImageUploaded,
  markRecordingDeleting,
  beginRecordingAudioExpiry,
  completeRecordingAudioExpiry,
  recordAuditEvent,
  RecordingConflictError,
  rememberRecordingPersonVoice,
  RecordingForbiddenError,
  RecordingNotFoundError,
  reserveRecordingChunks,
  reserveRecordingImage,
  type RecordingImageRecord,
  saveRecordingNote,
  setCurrentRecordingTranscriptVersion,
  startRecordingLiveTrack,
  updateRecording,
  updateRecordingSegments,
  updateRecordingSpeakers,
  recordingNameHints,
  type CreditDebitAttribution,
  releaseRecordingLiveGrant,
  type RecordingLiveModel,
  type RecordingLiveRange,
} from "@opengeni/db";
import {
  isLegacyBillingAccount,
  voiceInputCreditBillingActive,
  type VoiceInputPricing,
} from "@opengeni/config";
import {
  recordRecordingTiming,
  recordingTimingContext,
  startRecordingTiming,
  type RecordingTimingStage,
} from "@opengeni/observability";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { ApiHttpError } from "../http/api-error";
import { parseRequestJson } from "../http/request-body";
import { aiProcessingConsentRefusal, requireAiProcessingConsent } from "./ai-processing-consent";
import { userContentSignedGetUrlOptions } from "../http/user-content";
import {
  createSpeechToTextDeployment,
  dictationChoiceOf,
  dictationProviders,
  meetingModelFor,
  meetingModelWithoutCreditsFor,
  speechToTextServesMeetings,
  type SpeechToTextDeployment,
} from "@opengeni/core/transcription-service";
import { creditDebitAttributionForGrant } from "../access-grant-rls";
import { sessionAuthorizationHttpError } from "./sessions";
import {
  meetingCalendarLookup,
  meetingCalendarTitle,
  upcomingMeetings,
} from "../meeting-calendar-title";
import { errorMessage } from "@opengeni/contracts/values";

const UPLOAD_URL_SECONDS = 15 * 60;
const PLAYBACK_URL_SECONDS = 60 * 60;
/** How many of a meeting's audio objects are deleted at once when its owner deletes the audio. */
const AUDIO_DELETE_CONCURRENCY = 16;
/** The longest a transcript list waits for a version to finish, under proxy timeouts. */
const TRANSCRIPT_WAIT_MAX_SECONDS = 25;
/** How often a waiting list looks at the version again: often at first, when a dictation finishes. */
const TRANSCRIPT_WAIT_FAST_CHECK_MILLISECONDS = 100;
const TRANSCRIPT_WAIT_FAST_SECONDS = 5;
const TRANSCRIPT_WAIT_SLOW_CHECK_MILLISECONDS = 1_000;

const putTimingsSchema = z.object({
  purpose: RecordingCapturePurpose,
  puts: z
    .array(
      z.tuple([
        z.number().int().nonnegative(),
        z
          .number()
          .min(0)
          .max(7 * 24 * 60 * 60 * 1_000),
      ]),
    )
    .max(RECORDING_UPLOAD_BATCH_MAX),
});

function readPutTimings(query: string | undefined) {
  if (!query || query.length > 4_096) return undefined;
  try {
    return putTimingsSchema.safeParse(JSON.parse(query)).data;
  } catch {
    // Advisory data: malformed observations never change upload acceptance.
    return undefined;
  }
}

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

/** The type the worker stored a prepared track with, read from its key's extension. */
function preparedTrackContentType(objectKey: string): string {
  return objectKey.endsWith(".m4a") ? "audio/mp4" : "audio/webm";
}

/**
 * A new recording's language: the request's, else the workspace's meeting
 * language. Null asks to detect it even when the workspace names one. It is
 * settled when recording starts, because the live transcript streams from
 * the first second, and kept with the recording.
 */
export function meetingLanguage(
  requested: string | null | undefined,
  settings: WorkspaceRecordingSettings,
): string | undefined {
  if (requested === null) return undefined;
  return requested ?? settings.language;
}

/** Options as stored: a null language (detect) is the same as none. */
function storedTranscription(
  requested: RecordingTranscriptionRequest,
): RecordingTranscriptionOptions {
  const { language, ...rest } = requested;
  return { ...rest, ...(language ? { language } : {}) };
}

/** A request takes at most this many keyterms, as the contract allows. */
const MAX_KEYTERMS = 100;

/**
 * The words a meeting transcript listens for: the recording's own first,
 * then the workspace's, each once whatever its case, cut at what one
 * request takes.
 */
export function meetingKeyterms(
  own: readonly string[] | undefined,
  workspace: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const term of [...(own ?? []), ...(workspace ?? [])]) {
    const key = term.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length === MAX_KEYTERMS) break;
  }
  return terms;
}

/** The billing code a credit refusal carries (insufficient_credits, allowance_exhausted, ...). */
function refusalCode(refused: ApiHttpError): string {
  const code = refused.details?.code;
  return typeof code === "string" && code ? code : refused.code;
}

const base = "/v1/workspaces/:workspaceId/recordings";

/** A meeting as the workspace the request came through shows it. */
function shownHere<T extends Recording>(
  recording: T,
  actor: { sourceWorkspace: { id: string; name: string } | null },
): T {
  return actor.sourceWorkspace
    ? { ...recording, sourceWorkspace: actor.sourceWorkspace }
    : recording;
}

function recordingIdParam(c: Context): string {
  const recordingId = c.req.param("recordingId") ?? "";
  if (!z.string().uuid().safeParse(recordingId).success) throw notFound();
  return recordingId;
}

function imageIdParam(c: Context): string {
  const imageId = c.req.param("imageId") ?? "";
  if (!z.string().uuid().safeParse(imageId).success) throw notFound("Image not found");
  return imageId;
}

function versionIdQuery(c: Context, name = "version"): string | undefined {
  const value = c.req.query(name);
  if (value === undefined) return undefined;
  if (!z.string().uuid().safeParse(value).success) throw notFound("Transcript version not found");
  return value;
}

function dictationUnavailable(): ApiHttpError {
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: "Voice input isn't available on this deployment right now.",
    retryable: true,
    details: { code: "unavailable" },
  });
}

/** A credit refusal as the same 402 or 429 a session admission gives; null when admitted. */
async function creditRefusal(admit: () => Promise<void> | undefined): Promise<ApiHttpError | null> {
  try {
    await admit();
    return null;
  } catch (error) {
    // Credits turned off in the workspace, or a payer that can't be
    // identified: a policy refusal, final until that changes (403).
    if (error instanceof TranscriptionServiceError && error.code === "policy_blocked") {
      return new ApiHttpError(403, {
        code: "forbidden",
        message: error.message,
        retryable: false,
        outcomeUnknown: false,
        details: { code: "policy_blocked" },
      });
    }
    if (!(error instanceof TranscriptionBillingRefusedError)) throw error;
    return new ApiHttpError(error.status, {
      code:
        error.code === "allowance_exhausted"
          ? "allowance_exhausted"
          : error.code === "insufficient_credits"
            ? "payment_required"
            : "limit_exceeded",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: { ...error.details, code: error.code },
    });
  }
}

/**
 * The charge for one range of a track's live audio. The audio goes from the
 * recorder straight to the provider, so the total the recorder reports (it
 * never shrinks) is the measure, labelled `client_reported_duration` on the
 * ledger. Each range is its own unit, named by both ends.
 */
function liveSettlement(
  actor: { accountId: string; workspaceId: string; creditAttribution: CreditDebitAttribution },
  input: {
    recordingId: string;
    trackNumber: number;
    live: RecordingLiveModel;
    pricing: VoiceInputPricing;
    range: RecordingLiveRange;
  },
): TranscriptionSettlement {
  const { fromMilliseconds, toMilliseconds } = input.range;
  return {
    accountId: actor.accountId,
    workspaceId: actor.workspaceId,
    providerId: input.live.providerId,
    model: input.live.model,
    pricing: input.pricing,
    usage: null,
    billing: {
      sourceId: `${input.recordingId}:live:${input.trackNumber}:${fromMilliseconds}-${toMilliseconds}`,
      attribution: actor.creditAttribution,
      clientReportedDurationSeconds: (toMilliseconds - fromMilliseconds) / 1_000,
    },
  };
}

function personIdParam(c: Context): string {
  const personId = c.req.param("personId") ?? "";
  if (!z.string().uuid().safeParse(personId).success) throw notFound("Person not found");
  return personId;
}

/** State and helpers that several of the route groups below share. */
function createRecordingRouteContext(
  deps: ApiRouteDeps,
  options: { deployment?: SpeechToTextDeployment },
) {
  const { db, observability } = deps;
  /** Telemetry failures never reach the request. */
  const count = (name: string, help: string, labels: Record<string, string>, amount = 1) => {
    try {
      observability?.incrementCounter({ name, help, labels, amount });
    } catch {
      // Product execution never inherits an observability failure.
    }
  };

  const deployment =
    options.deployment ??
    deps.speechToText ??
    createSpeechToTextDeployment({ settings: deps.settings, db });

  const registry = deployment.registry;

  /** The recording owner's own calendars, for naming their meeting. */
  const ownerCalendar = (actor: { workspaceId: string; subjectId: string }) =>
    meetingCalendarLookup({
      db,
      settings: deps.settings,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      ...(deps.meetingCalendarFetch ? { fetch: deps.meetingCalendarFetch } : {}),
      onProblem: (problem) =>
        observability?.warn("couldn't read the recording owner's calendar", {
          workspaceId: actor.workspaceId,
          providerDomain: problem.providerDomain,
          reason: problem.reason,
        }),
    });

  /**
   * Who is asking, in which workspace. On a meeting's own routes that is the
   * workspace storing it: the person's own Only me meeting from another
   * workspace of the same organization opens in place in every workspace of it
   * they belong to, so it is read and changed where it is stored, as them, and
   * only with the access this request has there (the same permission, for the
   * same person). Without it the meeting is not found.
   *
   * A meeting shared with this workspace from its owner's Personal workspace
   * is read there too, as the person, with this workspace's access: it is
   * read only for them, so only its owner may change it, with their own
   * access there.
   */
  async function actorFor(c: Context, permission: "sessions:read" | "sessions:create") {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, permission);
    const actor = {
      workspaceId,
      subjectId: grant.subjectId,
      accountId: grant.accountId,
      /** Who a deployment-funded transcript this request asks for is billed to. */
      creditAttribution: creditDebitAttributionForGrant(grant),
      /** The workspace that stores the meeting, when it is another than this one. */
      sourceWorkspace: null as { id: string; name: string } | null,
    };
    const recordingId = c.req.param("recordingId");
    if (
      !recordingId ||
      !z.string().uuid().safeParse(recordingId).success ||
      (await recordingVisible(db, { ...actor, recordingId }))
    ) {
      return actor;
    }
    const shared = await sharedRecordingHome(db, { ...actor, recordingId });
    if (shared && shared.ownerSubjectId !== actor.subjectId) {
      if (permission !== "sessions:read") {
        throw new ApiHttpError(403, {
          code: "forbidden",
          message: "Only the person who recorded this meeting can change it.",
          retryable: false,
        });
      }
      return { ...actor, workspaceId: shared.workspaceId };
    }
    const home = await ownRecordingHome(db, {
      subjectId: actor.subjectId,
      recordingId,
      workspaces: await ownRecordingWorkspaces(db, actor),
      reachingWorkspaceId: await ownMeetingsReaching(db, actor),
    });
    // Their own meeting they shared with this workspace opens as their own.
    const own =
      home ??
      (shared
        ? ((await ownRecordingWorkspaces(db, actor)).find(
            (workspace) => workspace.id === shared.workspaceId,
          ) ?? null)
        : null);
    const there = own ? await sameGrantIn(c, own.id, permission, actor) : null;
    if (!own || !there) {
      // Their own meeting shared here, on access that reaches only here: they
      // read it here as everyone it is shared with does.
      return shared && permission === "sessions:read"
        ? { ...actor, workspaceId: shared.workspaceId }
        : actor;
    }
    return {
      ...actor,
      workspaceId: own.id,
      accountId: there.accountId,
      creditAttribution: creditDebitAttributionForGrant(there),
      sourceWorkspace: { id: own.id, name: own.name },
    };
  }

  /**
   * This request's grant in another workspace of the organization, for the
   * same person, with the permission; null without one (a key or delegation
   * scoped to this workspace, a narrower role there, or no access).
   */
  async function sameGrantIn(
    c: Context,
    workspaceId: string,
    permission: "sessions:read" | "sessions:create",
    actor: { subjectId: string; accountId: string },
  ) {
    const grant = await requireAccessGrant(c, deps, workspaceId, permission).catch(() => null);
    return grant && grant.subjectId === actor.subjectId && grant.accountId === actor.accountId
      ? grant
      : null;
  }

  function storage() {
    if (!deps.objectStorage) {
      throw new ApiHttpError(503, {
        code: "upstream_unavailable",
        message: "Recording storage is not configured on this deployment.",
        retryable: false,
      });
    }
    return deps.objectStorage;
  }

  /**
   * Live audio on a model the deployment pays for is charged in credits while
   * they're billed; an account on legacy billing (CloudGeni) keeps it free.
   */
  function liveChargedInCredits(
    provider: { funding: string } | undefined,
    accountId: string,
  ): boolean {
    return (
      provider?.funding === "deployment" &&
      voiceInputCreditBillingActive(deps.settings) &&
      !isLegacyBillingAccount(deps.settings, accountId)
    );
  }

  return {
    count,
    deployment,
    registry,
    ownerCalendar,
    actorFor,
    sameGrantIn,
    storage,
    liveChargedInCredits,
  };
}

type RecordingRouteContext = ReturnType<typeof createRecordingRouteContext>;

/** State and helpers that several of the route groups below share. */
function createRecordingChoices(deps: ApiRouteDeps, helpers: RecordingRouteContext) {
  const { db, observability } = deps;
  const { deployment, registry } = helpers;
  /**
   * Transcripts and live previews count toward the workspace's usage
   * allowance at the provider's list price (0976), so new transcription work
   * is refused once the workspace's or the person's allowance is used up.
   * Work already started finishes.
   */
  async function admitRecordingUsage(actor: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
  }): Promise<void> {
    const exhausted = await checkWorkspaceAllowance(db, {
      accountId: actor.accountId,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      fundedWithoutCredits: true,
    });
    if (!exhausted) return;
    throw new ApiHttpError(402, {
      code: exhausted.code,
      message: exhausted.message,
      retryable: false,
      outcomeUnknown: false,
      details: {
        scope: exhausted.scope,
        resetsAt: exhausted.resetsAt,
        ...(exhausted.subjectId ? { subjectId: exhausted.subjectId } : {}),
      },
    });
  }

  /**
   * The deployment's pinned model, else the request's, else the workspace's
   * default, else the first model this workspace can use (meetingModelFor).
   * A pinned deployment refuses any other model a request names.
   */
  async function transcriptionChoice(
    actor: { workspaceId: string; accountId: string; subjectId: string },
    requested: RecordingTranscriptionRequest,
  ): Promise<{
    providerId: string;
    model: string;
    options: RecordingTranscriptionOptions;
    /** Nobody chose the model: not the request, the workspace or a pinned deployment. */
    automatic: boolean;
  }> {
    const workspace = await getWorkspace(db, actor.workspaceId);
    const settings = resolveWorkspaceRecordingSettings(workspace?.settings);
    // A request that names its provider takes no default, not even its model.
    const defaults = requested.providerId
      ? null
      : await meetingModelFor(
          deployment,
          settings.transcription,
          {
            accountId: actor.accountId,
            workspaceId: actor.workspaceId,
            subjectId: actor.subjectId,
          },
          true,
        );
    const providerId = requested.providerId ?? defaults!.providerId;
    await deployment.assertEligible?.(providerId, actor);
    const model = requested.model ?? defaults?.model;
    const pinnedAway =
      deployment.pinned !== null &&
      (providerId !== deployment.pinned.providerId ||
        (model !== undefined && model !== deployment.pinned.model));
    const found =
      model && !pinnedAway ? findRecordingTranscriptionModel(registry, providerId, model) : null;
    // A meeting transcript places every word in time; a model that returns
    // only text serves meetings only where the deployment aligns its words.
    if (!found || !speechToTextServesMeetings(deployment, found.spec)) {
      throw new ApiHttpError(400, {
        code: "validation_failed",
        message: "This transcription model is not offered here.",
        retryable: false,
        details: { code: "unknown_model", providerId, model: model ?? null },
      });
    }
    const {
      providerId: _provider,
      model: _model,
      keyterms: ownKeyterms,
      ...rest
    } = storedTranscription(requested);
    const diarizer = rest.diarizer ?? settings.diarizer;
    const keyterms = meetingKeyterms(ownKeyterms, settings.keyterms);
    return {
      providerId,
      model: found.spec.model,
      options: {
        ...rest,
        ...(diarizer ? { diarizer } : {}),
        ...(keyterms.length > 0 ? { keyterms } : {}),
      },
      automatic:
        !requested.providerId &&
        deployment.pinned === null &&
        (!settings.transcription ||
          settings.transcription.providerId !== providerId ||
          settings.transcription.model !== found.spec.model),
    };
  }

  /**
   * A dictation is transcribed by the workspace's voice input: its preferred
   * provider, else the first ready one, as text without speakers, in the
   * language the dictation was started in (detected when none), listening for
   * the person's vocabulary when the model takes one. The version records the
   * provider and the model it runs; the worker may still fall over to another
   * provider that refused before hearing it. A dictation that named its
   * provider and model (a desktop shortcut's own model) runs on exactly that
   * one, or is refused when it isn't ready.
   */
  async function dictationChoice(
    actor: {
      workspaceId: string;
      accountId: string;
      subjectId: string;
    },
    recording: Recording,
  ): Promise<{ providerId: string; model: string; options: RecordingTranscriptionOptions }> {
    const voiceInput = await dictationPolicy(actor.workspaceId);
    const service = deps.transcription!;
    const language = recording.transcription?.language;
    const keyterms = recording.transcription?.keyterms;
    const heardWith = {
      ...(language ? { language } : {}),
      ...(keyterms && keyterms.length > 0 ? { keyterms } : {}),
    };
    const context = {
      workspaceId: actor.workspaceId,
      accountId: actor.accountId,
      subjectId: actor.subjectId,
    };
    const asked = recording.transcription?.providerId;
    if (asked) {
      await deployment.assertEligible?.(asked, actor);
      const named = dictationChoiceOf(deployment, asked, recording.transcription?.model);
      const ready = named ? await service.availableProviderIds?.(context) : null;
      if (!named || (ready && !ready.includes(named.id))) {
        throw new ApiHttpError(503, {
          code: "upstream_unavailable",
          message: "This dictation's transcription model isn't available right now.",
          retryable: true,
          details: { code: "model_unavailable", providerId: asked },
        });
      }
      return { providerId: named.id, model: named.model.model, options: heardWith };
    }
    const providerId = service.selectProvider
      ? await service.selectProvider({
          ...context,
          preferredProvider: voiceInput?.preferredProvider,
          fallbackEnabled: voiceInput?.fallbackEnabled,
        })
      : "host";
    if (!providerId) throw dictationUnavailable();
    const model =
      dictationProviders(deployment).find((provider) => provider.id === providerId)?.model.model ??
      "voice-input";
    return { providerId, model, options: heardWith };
  }

  /** The workspace's voice input settings, refusing when voice input can't run. */
  async function dictationPolicy(workspaceId: string) {
    const workspace = await getWorkspace(db, workspaceId);
    if (resolveWorkspaceVoiceInputEnabled(workspace?.settings) === false) {
      throw new ApiHttpError(403, {
        code: "forbidden",
        message: "Voice input is turned off for this workspace.",
        retryable: false,
        details: { code: "policy_blocked" },
      });
    }
    if (!deps.transcription) {
      throw dictationUnavailable();
    }
    return WorkspaceVoiceInputSettings.safeParse(workspace?.settings.voiceInput).data;
  }

  /**
   * The transcription a recording's next version uses, with who it is
   * billed to. A model the deployment pays for is admitted against the
   * payer's credits first, where credit billing is on, so a payer without
   * credits is refused before any audio is sent. When nobody chose that
   * model, a usable one the deployment doesn't pay for (a connected
   * subscription or the workspace's own key) runs instead. Otherwise a
   * meeting's refusal is returned, not thrown, so finalizing still ends
   * capture and stores a failed transcript that says why.
   */
  async function versionChoice(
    actor: {
      workspaceId: string;
      accountId: string;
      subjectId: string;
      creditAttribution: CreditDebitAttribution;
    },
    recording: Recording,
    requested: RecordingTranscriptionRequest,
  ): Promise<{
    providerId: string;
    model: string;
    options: RecordingTranscriptionOptions;
    creditAttribution: CreditDebitAttribution;
    /** The credit refusal a meeting's transcript can't start without fixing. */
    refused: ApiHttpError | null;
  }> {
    const { automatic, ...choice } =
      recording.purpose === "dictation"
        ? { ...(await dictationChoice(actor, recording)), automatic: false }
        : await transcriptionChoice(actor, requested);
    // EU-only: refused before the version exists, so no audio is ever sent.
    await deployment.assertRegion(
      choice.providerId,
      actor,
      recording.purpose === "dictation" ? "voice_input" : "meeting_transcription",
    );
    const provider = registry.get(choice.providerId);
    const spec = provider?.models.find((candidate) => candidate.model === choice.model);
    const creditsBilled =
      provider?.funding === "deployment" && voiceInputCreditBillingActive(deps.settings);
    // A meeting model the deployment pays for with no credit price would be
    // transcribed free while credits are billed, so it isn't served; legacy
    // billing accounts (CloudGeni) keep today's behaviour.
    const unpriced =
      recording.purpose !== "dictation" &&
      deployment.unpriced(choice.providerId, choice.model, actor.accountId);
    const refused = unpriced
      ? new ApiHttpError(503, {
          code: "upstream_unavailable",
          message: "This transcription model isn't available on this deployment.",
          retryable: false,
          details: { code: "model_unavailable", providerId: choice.providerId },
        })
      : creditsBilled && (recording.purpose === "dictation" || spec?.creditPricing)
        ? await creditRefusal(() =>
            deps.transcription?.admit?.({
              providerId: choice.providerId,
              accountId: actor.accountId,
              workspaceId: actor.workspaceId,
              attribution: actor.creditAttribution,
            }),
          )
        : null;
    if (refused && automatic) {
      const free = await meetingModelWithoutCreditsFor(deployment, {
        accountId: actor.accountId,
        workspaceId: actor.workspaceId,
        subjectId: actor.subjectId,
      });
      const found = free
        ? findRecordingTranscriptionModel(registry, free.providerId, free.model)
        : null;
      // Work that spends no credits still counts against a usage allowance
      // that prices it at list price; a used-up one is the refusal instead.
      const overAllowance =
        free && found
          ? await admitRecordingUsage(actor).then(
              () => null,
              (error: unknown) => {
                if (error instanceof ApiHttpError) return error;
                throw error;
              },
            )
          : null;
      if (overAllowance) {
        return { ...choice, creditAttribution: actor.creditAttribution, refused: overAllowance };
      }
      if (free && found) {
        return {
          ...choice,
          providerId: free.providerId,
          model: found.spec.model,
          creditAttribution: actor.creditAttribution,
          refused: null,
        };
      }
    }
    // A dictation is the composer's: it shows the refusal where the person typed.
    if (refused && recording.purpose === "dictation") throw refused;
    return { ...choice, creditAttribution: actor.creditAttribution, refused };
  }

  async function startTranscript(
    accountId: string,
    recording: Recording,
    versionId: string,
  ): Promise<void> {
    await deps.workflowClient.startRecordingWorkflow?.({
      kind: "transcript",
      accountId,
      workspaceId: recording.workspaceId,
      recordingId: recording.id,
      versionId,
      ownerSubjectId: recording.ownerSubjectId,
    });
  }

  /** Never fails the upload: without it the speakers are only found after the end. */
  async function startSpeakerScan(
    actor: { workspaceId: string; subjectId: string; accountId: string },
    recordingId: string,
  ): Promise<void> {
    try {
      const recording = await getRecording(db, { ...actor, recordingId });
      if (recording.purpose !== "meeting" || recording.state !== "capturing") return;
      await deps.workflowClient.startRecordingSpeakerScan?.({
        accountId: actor.accountId,
        workspaceId: recording.workspaceId,
        recordingId,
        ownerSubjectId: recording.ownerSubjectId,
      });
    } catch (error) {
      observability?.warn("couldn't start telling a meeting's speakers apart while it records", {
        workspaceId: actor.workspaceId,
        recordingId,
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
      });
    }
  }

  /** The live model a request names, else the provider's first, else the deployment's. */
  function liveModelChoice(requested: {
    providerId?: string | undefined;
    model?: string | undefined;
  }) {
    const fallback = deployment.liveDefault;
    const providerId = requested.providerId ?? fallback?.providerId;
    const model =
      requested.model ??
      (requested.providerId
        ? registry.get(requested.providerId)?.models.find((spec) => spec.capabilities.live)?.model
        : fallback?.model);
    // A pinned deployment sends audio only to its one provider, or to the
    // live model its operator named.
    const allowed =
      !deployment.pinned ||
      deployment.pinned.providerId === providerId ||
      (fallback !== null && fallback.providerId === providerId && fallback.model === model);
    const found =
      providerId && model && allowed
        ? findRecordingTranscriptionModel(registry, providerId, model, "live")
        : null;
    if (!found) {
      throw new ApiHttpError(400, {
        code: "validation_failed",
        message: "This live transcription model is not offered here.",
        retryable: false,
        details: { code: "unknown_model", providerId: providerId ?? null, model: model ?? null },
      });
    }
    return found;
  }

  return {
    admitRecordingUsage,
    transcriptionChoice,
    dictationPolicy,
    versionChoice,
    startTranscript,
    startSpeakerScan,
    liveModelChoice,
  };
}

type RecordingChoices = ReturnType<typeof createRecordingChoices>;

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

function registerRecordingUploadRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
  choices: RecordingChoices,
): void {
  const { db, observability } = deps;
  const { count, registry, ownerCalendar, actorFor, storage, liveChargedInCredits } = helpers;
  const { versionChoice, startTranscript, startSpeakerScan } = choices;
  /**
   * A meeting no person or calendar event named by its start is named once
   * it ends, after the owner's calendar event at least half of it fell in
   * (docs/recordings.md, "Names"): so a call that ended before the next
   * meeting began keeps its own name, and a meeting joined a few minutes
   * early gets its event's. Never fails: null leaves the name as it is.
   */
  const calendarTitleAtEnd = async (
    actor: { workspaceId: string; subjectId: string },
    recording: Recording,
    endedAt: Date,
  ): Promise<string | null> => {
    if (
      recording.purpose !== "meeting" ||
      recording.ownerSubjectId !== actor.subjectId ||
      (recording.titleSource !== "app" && recording.titleSource !== "default")
    ) {
      return null;
    }
    const hints = await recordingNameHints(db, {
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      recordingId: recording.id,
    });
    // Created by an earlier release, which kept no hints: what it was
    // started for is unknown. Started for an event: that one named it, or
    // (a private one) nothing does.
    if (!hints || hints.calendarEvent) return null;
    const callApp = hints.callApp;
    return await meetingCalendarTitle(ownerCalendar(actor), {
      subjectId: actor.subjectId,
      at: new Date(recording.startedAt),
      until: endedAt,
      ...(callApp ? { callApp } : {}),
    }).catch(() => null);
  };

  /**
   * Delete a meeting's stored audio now and keep its transcripts, speakers,
   * notes and images: the same deletion as the workspace's audio retention,
   * for one meeting. Only the person who recorded it can. Repeating it
   * returns the meeting unchanged; after a failure part way, repeating it
   * finishes the deletion.
   */
  app.delete(`${base}/:recordingId/audio`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const objects = storage();
    const keys = await guard(() =>
      beginRecordingAudioExpiry(db, { ...actor, recordingId, requested: true }),
    );
    // Only this meeting's own objects, as the retention sweep deletes them.
    const prefix = `workspaces/${actor.workspaceId}/recordings/${recordingId}/`;
    const owned = (keys ?? []).filter((key) => key.startsWith(prefix));
    for (let start = 0; start < owned.length; start += AUDIO_DELETE_CONCURRENCY) {
      await Promise.all(
        owned
          .slice(start, start + AUDIO_DELETE_CONCURRENCY)
          .map((key) => objects.deleteObject(key)),
      );
    }
    await completeRecordingAudioExpiry(db, { ...actor, recordingId });
    return c.json(shownHere(await guard(() => getRecording(db, { ...actor, recordingId })), actor));
  });

  app.post(`${base}/:recordingId/uploads`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, CreateRecordingUploadsRequest);
    const objects = storage();
    const recording = await guard(() => getRecording(db, { ...actor, recordingId }));
    const track = recording.tracks.find((item) => item.trackNumber === body.trackNumber);
    const rows = await guard(() =>
      reserveRecordingChunks(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
        chunks: body.chunks,
      }),
    );
    const uploads: RecordingChunkUpload[] = await Promise.all(
      rows.map(async (row) => {
        if (row.state === "uploaded") {
          return {
            chunkNumber: row.chunkNumber,
            uploaded: true,
            url: null,
            method: "PUT" as const,
            headers: {},
            expiresAt: null,
          };
        }
        const put = await objects.createPutUrl({
          key: row.objectKey,
          contentType: track?.mimeType.split(";")[0]!.trim() ?? "application/octet-stream",
          sha256: row.sha256,
          expiresInSeconds: UPLOAD_URL_SECONDS,
          audience: "public",
        });
        return {
          chunkNumber: row.chunkNumber,
          uploaded: false,
          url: put.url,
          method: "PUT" as const,
          headers: put.requiredHeaders,
          expiresAt: put.expiresAt.toISOString(),
        };
      }),
    );
    const issued = uploads.filter((upload) => upload.url !== null);
    if (issued.length > 0) {
      // Signed URLs are bearer capabilities: record the issuance (never the URL or key).
      await recordAuditEvent(db, {
        accountId: actor.accountId,
        workspaceId: actor.workspaceId,
        subjectId: actor.subjectId,
        action: "recording.signed_upload.issued",
        targetType: "recording",
        targetId: recordingId,
        metadata: {
          recordingId,
          trackNumber: body.trackNumber,
          chunkNumbers: issued.map((upload) => upload.chunkNumber),
          expiresAt: issued[0]!.expiresAt,
          // Why this device's earlier uploads to storage failed, as it saw them.
          ...(body.lastStorageFailure ? { lastStorageFailure: body.lastStorageFailure } : {}),
        },
      });
    }
    return c.json({ uploads });
  });

  app.post(`${base}/:recordingId/chunks/complete`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, CompleteRecordingChunksRequest);
    const objects = storage();
    const rows = await guard(() =>
      listRecordingChunks(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
        chunkNumbers: body.chunkNumbers,
      }),
    );
    const missing: number[] = [];
    const refused: number[] = [];
    const present: number[] = [];
    let newlyStoredBytes = 0;
    // A call's frames are checked before they count: a complete JPEG, small
    // enough, and no larger than 720p's long side. A call's chunk the server
    // will never take (such a frame, or stored bytes of the wrong size) is
    // deleted and refused, so its client gives it up instead of sending it
    // again. Other recordings keep reporting a wrong size as missing.
    let purpose: string | undefined;
    const isCall = async () =>
      (purpose ??= (await guard(() => getRecording(db, { ...actor, recordingId }))).purpose) ===
      "call";
    const callFrames = body.trackNumber === CALL_RECORDING_FRAMES_TRACK && (await isCall());
    for (const chunkNumber of new Set(body.chunkNumbers)) {
      const row = rows.find((item) => item.chunkNumber === chunkNumber);
      if (!row) {
        missing.push(chunkNumber);
        continue;
      }
      if (row.state === "uploaded") {
        present.push(chunkNumber);
        continue;
      }
      if (callFrames) {
        const stored = await objects.getObjectBytes(row.objectKey);
        if (!stored) missing.push(chunkNumber);
        else if (
          stored.bytes.byteLength === row.byteLength &&
          callRecordingFrameProblem(stored.bytes) === null
        ) {
          present.push(chunkNumber);
          newlyStoredBytes += row.byteLength;
        } else {
          await objects.deleteObject(row.objectKey).catch(() => undefined);
          refused.push(chunkNumber);
        }
        continue;
      }
      const size = await storedSize(objects, row.objectKey);
      if (size === row.byteLength) {
        present.push(chunkNumber);
        newlyStoredBytes += row.byteLength;
      } else if (size !== null && (await isCall())) {
        await objects.deleteObject(row.objectKey).catch(() => undefined);
        refused.push(chunkNumber);
      } else missing.push(chunkNumber);
    }
    const updated = await guard(() =>
      markRecordingChunksUploaded(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
        chunkNumbers: present,
      }),
    );
    const timing = observability ? readPutTimings(c.req.query("putTimings")) : undefined;
    if (timing) {
      const context = recordingTimingContext(recordingId, timing.purpose);
      const durations = new Map(timing.puts);
      for (const row of updated) {
        const duration = durations.get(row.chunkNumber);
        if (row.state !== "uploaded" || duration === undefined) continue;
        recordRecordingTiming(observability, context, "chunk_put", duration, {
          recordingTimingSource: "client",
          chunkNumber: row.chunkNumber,
          trackNumber: body.trackNumber,
          audioBytes: row.byteLength,
        });
      }
    }
    // About every half minute of a meeting's audio, make sure its speakers
    // are being told apart while it records (starting it again is a no-op).
    if (deps.workflowClient.startRecordingSpeakerScan && present.some((n) => n % 30 === 0)) {
      await startSpeakerScan(actor, recordingId);
    }
    if (newlyStoredBytes > 0) {
      count(
        "opengeni_recording_stored_bytes_total",
        "Bytes of recording audio written to object storage, by kind.",
        { kind: "chunks" },
        newlyStoredBytes,
      );
    }
    return c.json({
      uploaded: updated.filter((row) => row.state === "uploaded").map((row) => row.chunkNumber),
      missing: missing.sort((left, right) => left - right),
      refused: refused.sort((left, right) => left - right),
    });
  });

  app.post(`${base}/:recordingId/finalize`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, FinalizeRecordingRequest);
    const current = await guard(() => getRecording(db, { ...actor, recordingId }));
    if (current.purpose === "call") {
      // A call recording is never transcribed: it ends with its call and is
      // deleted a day later.
      throw new ApiHttpError(409, {
        code: "conflict",
        message: "A call recording needs no finalize.",
        retryable: false,
        details: { code: "call_recording" },
      });
    }
    const end = startRecordingTiming(
      observability,
      recordingTimingContext(
        recordingId,
        current.purpose === "dictation" ? "dictation" : "meeting",
      ),
      "finalize",
    );
    let finalized = false;
    try {
      // With the recorder's end, its calendar is read while the transcript
      // is chosen, and the name is saved as capture ends, so the transcript
      // and notes never start under an earlier one. Not for a retry, which
      // names nothing, nor without the recorder's end. It never fails the
      // finalize.
      const named =
        body.endedAt && current.state === "capturing"
          ? calendarTitleAtEnd(actor, current, new Date(body.endedAt)).catch(() => null)
          : null;
      // Finish saving captured audio even when we cannot process it. Do not
      // select a provider or bill for a transcription the person hasn't allowed.
      const consentRefusal = await aiProcessingConsentRefusal(c, deps);
      const { refused, ...transcription } = consentRefusal
        ? {
            providerId: current.transcription.providerId ?? "not_selected",
            model: current.transcription.model ?? "not_selected",
            options: storedTranscription(current.transcription),
            refused: consentRefusal,
          }
        : await versionChoice(actor, current, current.transcription);
      const calendarTitle = (await named) ?? undefined;
      const result = await guard(() =>
        finalizeRecording(db, {
          ...actor,
          recordingId,
          endedAt: body.endedAt ? new Date(body.endedAt) : undefined,
          tracks: body.tracks,
          transcription,
          versionId: crypto.randomUUID(),
          transcriptRefusedCode: refused ? refusalCode(refused) : undefined,
          calendarTitle,
        }),
      );
      // Finalizing again restarts a lost start; a running workflow is left alone.
      if (
        !consentRefusal &&
        (result.version.state === "queued" || result.version.state === "processing")
      ) {
        await startTranscript(actor.accountId, result.recording, result.version.id);
      }
      // A live charge whose debit failed is paid now rather than on the
      // workspace's next voice use. Best effort: the recording is finalized.
      const billing = deps.transcription?.billing;
      if (
        billing?.reconcile &&
        result.recording.tracks.some(
          (track) =>
            track.live &&
            liveChargedInCredits(registry.get(track.live.providerId), actor.accountId),
        )
      ) {
        await billing
          .reconcile({ accountId: actor.accountId, workspaceId: actor.workspaceId })
          .catch((error: unknown) => {
            observability?.error("live transcript debits weren't reconciled at finalize", {
              workspaceId: actor.workspaceId,
              recordingId,
              error: error instanceof Error ? error.message.slice(0, 500) : String(error),
            });
          });
      }
      finalized = true;
      return c.json({ recording: result.recording, transcript: result.version });
    } finally {
      end(finalized ? "complete" : "failed");
    }
  });
}

function registerRecordingTranscriptRoutes(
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

function registerRecordingImageRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
): void {
  const { db } = deps;
  const { count, actorFor, storage } = helpers;
  /** A short-lived link to an image's bytes, for showing it. */
  async function imageWithLink(image: RecordingImageRecord): Promise<RecordingImage> {
    const { objectKey, ...view } = image;
    if (image.state !== "uploaded") return { ...view, url: null, urlExpiresAt: null };
    const link = await storage().createGetUrl({
      key: objectKey,
      expiresInSeconds: PLAYBACK_URL_SECONDS,
      audience: "public",
      ...userContentSignedGetUrlOptions(image.mimeType),
    });
    return { ...view, url: link.url, urlExpiresAt: link.expiresAt.toISOString() };
  }

  /**
   * Add an image to a meeting: reserve it and get a presigned URL to PUT its
   * bytes to. Asking again with the same `imageId` returns the same image.
   */
  app.post(`${base}/:recordingId/images`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, CreateRecordingImageRequest);
    const objects = storage();
    const image = await guard(() =>
      reserveRecordingImage(db, { ...actor, recordingId, image: body }),
    );
    if (image.state === "uploaded") {
      return c.json({
        image: await imageWithLink(image),
        upload: { uploaded: true, url: null, method: "PUT" as const, headers: {}, expiresAt: null },
      });
    }
    const put = await objects.createPutUrl({
      key: image.objectKey,
      contentType: image.mimeType,
      sha256: body.sha256,
      expiresInSeconds: UPLOAD_URL_SECONDS,
      audience: "public",
    });
    // Signed URLs are bearer capabilities: record the issuance (never the URL or key).
    await recordAuditEvent(db, {
      accountId: actor.accountId,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      action: "recording.signed_image_upload.issued",
      targetType: "recording",
      targetId: recordingId,
      metadata: { recordingId, imageId: image.id, expiresAt: put.expiresAt.toISOString() },
    });
    return c.json({
      image: await imageWithLink(image),
      upload: {
        uploaded: false,
        url: put.url,
        method: "PUT" as const,
        headers: put.requiredHeaders,
        expiresAt: put.expiresAt.toISOString(),
      },
    });
  });

  /** The image's bytes were PUT: check they are stored, then show it in the meeting. */
  app.post(`${base}/:recordingId/images/:imageId/complete`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const imageId = imageIdParam(c);
    const image = await guard(() => getRecordingImage(db, { ...actor, recordingId, imageId }));
    if (image.state !== "uploaded") {
      const size = await settledStoredSize(storage(), image.objectKey);
      if (size !== image.byteLength) {
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "The image's bytes are not stored yet. Upload them again.",
          retryable: true,
          details: { code: "image_not_uploaded" },
        });
      }
    }
    const uploaded = await guard(() =>
      markRecordingImageUploaded(db, { ...actor, recordingId, imageId }),
    );
    if (image.state !== "uploaded") {
      count(
        "opengeni_recording_stored_bytes_total",
        "Bytes of recording audio written to object storage, by kind.",
        { kind: "images" },
        image.byteLength,
      );
    }
    return c.json({ image: await imageWithLink(uploaded) });
  });

  /** A meeting's images, in the order they appear in the recording, with short-lived links. */
  app.get(`${base}/:recordingId/images`, async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const recordingId = recordingIdParam(c);
    const images = await guard(() => listRecordingImages(db, { ...actor, recordingId }));
    const shown = await Promise.all(images.map(imageWithLink));
    if (shown.length > 0) {
      await recordAuditEvent(db, {
        accountId: actor.accountId,
        workspaceId: actor.workspaceId,
        subjectId: actor.subjectId,
        action: "recording.signed_images.issued",
        targetType: "recording",
        targetId: recordingId,
        metadata: { recordingId, imageCount: shown.length, expiresAt: shown[0]!.urlExpiresAt },
      });
    }
    return c.json({ images: shown });
  });

  /** Remove an image from its meeting, and its bytes from storage. */
  app.delete(`${base}/:recordingId/images/:imageId`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const imageId = imageIdParam(c);
    const image = await guard(() => getRecordingImage(db, { ...actor, recordingId, imageId }));
    // The bytes first: a failure leaves the image in place to delete again,
    // never a stored picture nothing names.
    await storage().deleteObject(image.objectKey);
    const deleted = await guard(() => deleteRecordingImage(db, { ...actor, recordingId, imageId }));
    if (!deleted) throw notFound("Image not found");
    return c.body(null, 204);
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

function registerRecordingModelRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
): void {
  const { db } = deps;
  const { deployment, registry, actorFor, liveChargedInCredits } = helpers;
  app.get("/v1/workspaces/:workspaceId/recording-models", async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const workspace = await getWorkspace(db, actor.workspaceId);
    const recordingSettings = resolveWorkspaceRecordingSettings(workspace?.settings);
    const defaults = await meetingModelFor(
      deployment,
      recordingSettings.transcription,
      {
        accountId: actor.accountId,
        workspaceId: actor.workspaceId,
        subjectId: actor.subjectId,
      },
      true,
    );
    const pinned = deployment.pinned;
    const liveDefault = deployment.liveDefault;
    const offered = pinned
      ? [
          registry.get(pinned.providerId)!,
          ...(liveDefault && liveDefault.providerId !== pinned.providerId
            ? [registry.get(liveDefault.providerId)!]
            : []),
        ]
      : [...registry.values()];
    const scope = {
      accountId: actor.accountId,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
    };
    // Per provider: whether it serves this workspace, and whether EU-only
    // inference lets it, for meetings and for the live transcript (whose
    // client connects to the provider itself). A failed EU-only read fails
    // the request; it never becomes a wrong label.
    const perProvider = new Map(
      await Promise.all(
        offered.map(async (provider) => {
          const hasLive = provider.models.some((spec) => spec.capabilities.live);
          const [available, liveAvailable, region, liveRegion] = await Promise.all([
            deployment.available(provider.id, scope),
            hasLive
              ? deployment.available(provider.id, scope, "live_transcription")
              : Promise.resolve(false),
            deployment.regionAllowed(provider.id, actor),
            hasLive
              ? deployment.regionAllowed(provider.id, actor, "live_transcription")
              : Promise.resolve(true),
          ]);
          return [provider.id, { available, liveAvailable, region, liveRegion }] as const;
        }),
      ),
    );
    // The models a meeting can use: each places every word in time, or the
    // deployment does it for them. Live models stream the live transcript;
    // a pinned deployment offers its own provider's and the one its operator
    // named, as the live session route does.
    const models: RecordingTranscriptionModel[] = offered.flatMap((provider) =>
      provider.models.flatMap((spec) => {
        const meeting =
          spec.capabilities.batch &&
          (!pinned || (provider.id === pinned.providerId && spec.model === pinned.model)) &&
          speechToTextServesMeetings(deployment, spec);
        const live =
          spec.capabilities.live &&
          (!pinned ||
            provider.id === pinned.providerId ||
            (liveDefault?.providerId === provider.id && liveDefault.model === spec.model));
        if (!meeting && !live) return [];
        const state = perProvider.get(provider.id);
        // Each entry offers what the region allows; with nothing left it
        // stays listed, switched off, so clients show "Not supported in EU".
        const meetingRegion = meeting && state?.region !== false;
        const liveRegion = live && state?.liveRegion !== false;
        const restricted = !meetingRegion && !liveRegion;
        // A deployment-paid model with no credit price isn't served while
        // credits are billed (legacy billing accounts excepted).
        const unpriced = deployment.unpriced(provider.id, spec.model, actor.accountId);
        // The same test the worker charges meetings by; a live-only model is
        // never charged to a legacy billing account.
        const chargedInCredits = Boolean(
          provider.funding === "deployment" &&
          voiceInputCreditBillingActive(deps.settings) &&
          spec.creditPricing &&
          (meeting || liveChargedInCredits(provider, actor.accountId)),
        );
        return [
          {
            providerId: provider.id,
            providerName: provider.name,
            model: spec.model,
            name: spec.name,
            available:
              restricted || unpriced
                ? false
                : ((meetingRegion ? state?.available : state?.liveAvailable) ?? false),
            ...(restricted
              ? { unavailableReason: REGION_RESTRICTED }
              : unpriced
                ? { unavailableReason: "unpriced" as const }
                : {}),
            funding: provider.funding,
            capabilities: restricted
              ? { ...spec.capabilities, batch: meeting, live }
              : { ...spec.capabilities, batch: meetingRegion, live: liveRegion },
            // A price only where this workspace pays it: its own key, or credits
            // charged for a deployment's model. Otherwise the hour costs it nothing.
            usdPerHour:
              provider.funding === "workspace_key" || chargedInCredits ? spec.usdPerHour : null,
            chargedInCredits,
          },
        ];
      }),
    );
    const voiceInput = WorkspaceVoiceInputSettings.safeParse(workspace?.settings.voiceInput).data;
    const liveModels = models.filter((model) =>
      offered.some(
        (provider) =>
          provider.id === model.providerId &&
          provider.models.some((spec) => spec.model === model.model && spec.capabilities.live),
      ),
    );
    const liveRegionRestricted =
      liveModels.length > 0 &&
      liveModels.every((model) => perProvider.get(model.providerId)?.liveRegion === false);
    const preferred = voiceInput?.preferredProvider
      ? dictationProviders(deployment).find(
          (provider) =>
            provider.id ===
            (voiceInput.preferredProvider === "azure-mai"
              ? "azure-speech"
              : voiceInput.preferredProvider),
        )
      : undefined;
    const dictationDefault = deployment.pinned
      ? deployment.pinned
      : preferred
        ? { providerId: preferred.id, model: preferred.model.model }
        : null;
    return c.json({
      models,
      default: defaults,
      dictationDefault,
      pinned: !!deployment.pinned,
      language: recordingSettings.language ?? null,
      // Recorders don't start it where EU-only inference refuses every live route.
      liveTranscript: recordingSettings.liveTranscript === true && !liveRegionRestricted,
    });
  });
}

function registerLiveRecordingRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
  choices: RecordingChoices,
): void {
  const { db, observability } = deps;
  const { count, deployment, registry, actorFor, liveChargedInCredits } = helpers;
  const { admitRecordingUsage, liveModelChoice } = choices;
  /**
   * Whether a live model's audio is charged in credits for this account, and
   * the billing that can charge it: a receipt inside the save of live text,
   * then the debit.
   */
  function liveCharging(
    live: RecordingLiveModel,
    accountId: string,
  ): {
    billing: TranscriptionBilling;
    recordReceipt: NonNullable<TranscriptionBilling["recordReceipt"]>;
    pricing: VoiceInputPricing;
  } | null {
    const provider = registry.get(live.providerId);
    const pricing = findRecordingTranscriptionModel(registry, live.providerId, live.model, "live")
      ?.spec.creditPricing;
    const billing = deps.transcription?.billing;
    const recordReceipt = billing?.recordReceipt?.bind(billing);
    if (!pricing || !billing || !recordReceipt || !liveChargedInCredits(provider, accountId)) {
      return null;
    }
    return { billing, recordReceipt, pricing };
  }

  /**
   * Apply the debit for a live range whose receipt committed with its save.
   * The text is saved, so a failure is logged, never an error response: the
   * workspace's next voice admission applies the debit from the receipt.
   */
  async function debitLiveAudio(
    billing: TranscriptionBilling,
    settlement: TranscriptionSettlement,
    input: { recordingId: string; trackNumber: number },
  ): Promise<void> {
    try {
      await billing.settle(settlement);
    } catch (error) {
      observability?.error("live transcript debit is unsettled; its receipt is reconciled later", {
        workspaceId: settlement.workspaceId,
        recordingId: input.recordingId,
        trackNumber: input.trackNumber,
        providerId: settlement.providerId,
        sourceId: settlement.billing.sourceId,
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
      });
    }
  }

  /**
   * A grant to stream one track of a recording being captured to a live
   * model. The client connects to the provider itself; the grant carries a
   * short-lived credential (single-use for ElevenLabs, a URL presigned for
   * a minute for Amazon Transcribe), never the workspace's key.
   */
  app.post(`${base}/:recordingId/live-session`, async (c) => {
    await requireAiProcessingConsent(c, deps);
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, CreateRecordingLiveSessionRequest);
    const { provider, spec } = liveModelChoice(body);
    // A client says which live protocols it speaks; one that says nothing
    // predates the choice and speaks only the first two.
    const spoken = c.req.query("protocols")?.split(",") ?? [
      "elevenlabs.scribe_realtime",
      "openai.realtime",
    ];
    if (provider.liveProtocol && !spoken.includes(provider.liveProtocol)) {
      throw new ApiHttpError(409, {
        code: "conflict",
        message: `Update the app to see a live transcript from ${provider.name}.`,
        retryable: false,
        details: { code: "not_supported", providerId: provider.id },
      });
    }
    // EU-only: the client takes the minted secret straight to the provider,
    // past the server's transport guard, so the secret itself is refused.
    await deployment.assertRegion(provider.id, actor, "live_transcription");
    await admitRecordingUsage(actor);
    // A live model the deployment pays for spends credits, so the payer is
    // admitted before any audio can reach it; one with no credit price isn't
    // served while credits are billed.
    const bounded = liveChargedInCredits(provider, actor.accountId);
    if (bounded) {
      const charging = liveCharging(
        { providerId: provider.id, model: spec.model },
        actor.accountId,
      );
      if (!charging) {
        throw new ApiHttpError(503, {
          code: "upstream_unavailable",
          message: "This live transcription model isn't available on this deployment.",
          retryable: false,
          details: { code: "model_unavailable", providerId: provider.id },
        });
      }
      const refused = await creditRefusal(() =>
        charging.billing.admit({
          accountId: actor.accountId,
          workspaceId: actor.workspaceId,
          attribution: actor.creditAttribution,
          feature: "live_transcript",
        }),
      );
      if (refused) throw refused;
    }
    const resolved = await deployment.credentials(provider.id, actor);
    const liveLabels = { provider: provider.id, model: spec.model, funding: provider.funding };
    const liveHelp = "Live transcript sessions asked for, by outcome.";
    // Deployment accounts hold their own credential; only a key provider needs the workspace's.
    if (resolved === "missing") {
      count("opengeni_recording_live_sessions_total", liveHelp, {
        ...liveLabels,
        outcome: "no_credentials",
      });
      throw new ApiHttpError(409, {
        code: "conflict",
        message: `Add an ${provider.name} API key to this workspace's models to see a live transcript.`,
        retryable: false,
        details: { code: "credential_unavailable", providerId: provider.id },
      });
    }
    const { language } = await guard(() =>
      startRecordingLiveTrack(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
        providerId: provider.id,
        model: spec.model,
        bounded,
      }),
    );
    let grant;
    try {
      grant = await provider.createLiveSession!(
        { model: spec.model, language: language ?? undefined },
        resolved.credentials,
      );
    } catch (error) {
      // No session started, so it doesn't count toward the track's sessions.
      await releaseRecordingLiveGrant(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
      }).catch(() => undefined);
      count("opengeni_recording_live_sessions_total", liveHelp, {
        ...liveLabels,
        outcome: error instanceof RecordingTranscriptionError ? `provider_${error.code}` : "error",
      });
      if (!(error instanceof RecordingTranscriptionError)) throw error;
      const rejected = error.code === "unauthorized";
      throw new ApiHttpError(rejected ? 409 : 502, {
        code: rejected ? "conflict" : "upstream_unavailable",
        message: rejected
          ? provider.funding === "deployment"
            ? `${provider.name} rejected this deployment's credentials.`
            : `${provider.name} rejected this workspace's API key.`
          : error.code === "quota_exceeded"
            ? `${provider.name} has no credit left for a live transcript.`
            : error.code === "not_supported"
              ? `${provider.name} can't start a live transcript for this recording.`
              : `${provider.name} could not start a live transcript. Try again.`,
        retryable: error.retryable,
        details: { code: error.code, providerId: provider.id },
      });
    }
    count("opengeni_recording_live_sessions_total", liveHelp, {
      ...liveLabels,
      outcome: "started",
    });
    const session: RecordingLiveSession = {
      providerId: provider.id,
      model: spec.model,
      protocol: grant.protocol,
      url: grant.url,
      ...(grant.token ? { token: grant.token } : {}),
      ...(grant.webrtcUrl ? { webrtcUrl: grant.webrtcUrl } : {}),
      audio: grant.audio,
      expiresAt: grant.expiresAt.toISOString(),
    };
    c.header("cache-control", "no-store");
    return c.json(session, 201);
  });

  /** Save finished live text for one track; only the person recording may. */
  app.post(`${base}/:recordingId/live-segments`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, AppendRecordingLiveSegmentsRequest);
    const liveSpec = (live: RecordingLiveModel) =>
      findRecordingTranscriptionModel(registry, live.providerId, live.model, "live")?.spec;
    // Charged in this save's transaction: the receipt and the charged mark
    // commit with the text, so overlapping saves or retries charge a range
    // once; the debit follows the commit.
    const debit: { settlement?: TranscriptionSettlement; billing?: TranscriptionBilling } = {};
    const { live, addedMilliseconds, charged, ...result } = await guard(() =>
      appendRecordingLiveSegments(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
        streamedMilliseconds: body.streamedMilliseconds,
        pricing: (current) => {
          const spec = liveSpec(current);
          const charging = liveCharging(current, actor.accountId);
          return {
            listPriceMicros:
              spec && spec.usdPerHour !== null
                ? (milliseconds) =>
                    estimateRecordingTranscriptionCostMicros(spec, milliseconds) ?? 0
                : null,
            charge: charging
              ? async (tx, range) => {
                  debit.settlement = liveSettlement(actor, {
                    recordingId,
                    trackNumber: body.trackNumber,
                    live: current,
                    pricing: charging.pricing,
                    range,
                  });
                  debit.billing = charging.billing;
                  await charging.recordReceipt(tx, debit.settlement);
                }
              : null,
          };
        },
        segments: body.segments,
      }),
    );
    if (charged && debit.settlement && debit.billing) {
      await debitLiveAudio(debit.billing, debit.settlement, {
        recordingId,
        trackNumber: body.trackNumber,
      });
    }
    const spec = live ? liveSpec(live) : undefined;
    const streamedSeconds = addedMilliseconds / 1_000;
    if (live && streamedSeconds > 0) {
      const provider = registry.get(live.providerId);
      const labels = {
        provider: live.providerId,
        model: live.model,
        funding: provider?.funding ?? "none",
      };
      count(
        "opengeni_recording_live_audio_seconds_total",
        "Seconds of audio streamed to live transcript models.",
        labels,
        streamedSeconds,
      );
      const costMicros = spec
        ? estimateRecordingTranscriptionCostMicros(spec, streamedSeconds * 1_000)
        : null;
      if (costMicros !== null) {
        count(
          "opengeni_recording_live_cost_usd_total",
          "Live transcript provider spend at list price, in US dollars.",
          labels,
          costMicros / 1_000_000,
        );
      }
    }
    return c.json(result);
  });

  /** Live text saved after `after`, for anyone who can see the recording. */
  app.get(`${base}/:recordingId/live-segments`, async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const recordingId = recordingIdParam(c);
    const after = Number(c.req.query("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw invalid("after must be a sequence number");
    return c.json(
      await guard(() => listRecordingLiveSegments(db, { ...actor, recordingId, after })),
    );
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

async function storedSize(
  objects: NonNullable<ApiRouteDeps["objectStorage"]>,
  key: string,
): Promise<number | null> {
  if (objects.headObject) {
    const head = await objects.headObject(key);
    return head?.ContentLength ?? null;
  }
  const stored = await objects.getObjectBytes(key);
  return stored ? stored.bytes.byteLength : null;
}

/**
 * Waits this long between looks for an object the client has just written.
 * Replicated storage may acknowledge a PUT before every replica can read it
 * back, so "not found" straight after an upload is usually only late.
 */
const JUST_WRITTEN_RECHECK_MILLISECONDS = [150, 350, 700, 1_000] as const;

/**
 * The stored size of an object the client says it has just written, looking
 * again for about two seconds while storage reports it missing. A stored
 * object of the wrong size is answered at once.
 */
async function settledStoredSize(
  objects: NonNullable<ApiRouteDeps["objectStorage"]>,
  key: string,
): Promise<number | null> {
  let size = await storedSize(objects, key);
  for (const wait of JUST_WRITTEN_RECHECK_MILLISECONDS) {
    if (size !== null) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    size = await storedSize(objects, key);
  }
  return size;
}

function notFound(message = "Recording not found"): ApiHttpError {
  return new ApiHttpError(404, { code: "not_found", message, retryable: false });
}

function invalid(message: string): ApiHttpError {
  return new ApiHttpError(400, { code: "validation_failed", message, retryable: false });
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

async function guard<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof RecordingNotFoundError) throw notFound(error.message);
    if (error instanceof RecordingForbiddenError) {
      throw new ApiHttpError(403, { code: "forbidden", message: error.message, retryable: false });
    }
    if (error instanceof RecordingConflictError) {
      throw new ApiHttpError(409, {
        code: "conflict",
        message: error.message,
        retryable: false,
        details: { code: error.code },
      });
    }
    throw error;
  }
}
