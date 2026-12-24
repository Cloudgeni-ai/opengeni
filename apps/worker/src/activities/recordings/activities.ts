import { type VoiceInputPricing, voiceInputCreditBillingActive } from "@opengeni/config";
import {
  DICTATION_RETENTION_MILLISECONDS,
  WorkspaceVoiceInputSettings,
  resolveWorkspaceRecordingSettings,
  resolveWorkspaceVoiceInputEnabled,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type RecordingDiarizerResult,
  type RecordingDiarizerRun,
  type RecordingTrackWords,
  RecordingTranscriptionError,
  type TranscriptionBilling,
  TranscriptionBillingRefusedError,
  TranscriptionServiceError,
  buildRecordingSegments,
  estimateRecordingTranscriptionCostMicros,
  findRecordingTranscriptionModel,
  labelWordsFromTurns,
  planRecordingTracks,
  recordingDiarizationKind,
  recordingSpeakerLabels,
  recordingTranscriptionFailureLogAttributes,
  transcriptLanguages,
  withRecorderVoice,
  withoutMicrophoneEchoes,
} from "@opengeni/core";
import {
  dictationProviders,
  speechToTextProcessingResidency,
} from "@opengeni/core/transcription-service";
import {
  RecordingNotFoundError,
  type RecordingSpeakerVoice,
  SessionArchiveBlockedError,
  type TrackSpeaker,
  beginRecordingTranscriptFinish,
  claimRecordingTranscriptVersion,
  completeRecordingTranscriptVersion,
  failRecordingTranscriptVersion,
  fillRecordingUnrecordedStretches,
  getRecording,
  getRecordingTrackPreparedObject,
  getWorkspace,
  listRecordingTranscriptPieceResults,
  listUntouchedMeetingSummarySessions,
  markRecordingDeleting,
  memberVoiceprints,
  recordingSpeakerScanObjectKey,
  recordingTranscriptVersionLeaseHeld,
  recordingVoiceChannel,
  requestSessionArchive,
  saveRecordingTranscriptPieceResult,
  voiceMatchingVoiceprints,
  withCreditDebitAttribution,
  workspaceMemberDisplayName,
} from "@opengeni/db";
import {
  measureRecordingTiming,
  recordRecordingTiming,
  recordingTimingContext,
  startRecordingTiming,
  withRecordingTiming,
} from "@opengeni/observability";
import { findInferenceRegionRestrictedError } from "@opengeni/runtime/model-call";
import type { ObjectStorage } from "@opengeni/storage";
import { ApplicationFailure } from "@temporalio/activity";
import { join } from "node:path";
import { mapConcurrently } from "../concurrently";
import {
  DICTATION_PIECE_CONCURRENCY,
  dictationPiecePlan,
  pcmWavPiece,
  planDictationPieces,
  readPcmWav,
} from "../dictation-pieces";
import { startMeetingSummary } from "../meeting-summary";
import {
  RecordingAudioError,
  SPEECH_PCM_FORMAT,
  detectRecordingSound,
  prepareRecordingTrackAudioFile,
  recordingAudioDirectory,
  renderRecordingAudioPiece,
  transcodeRecordingAudioFile,
} from "../recording-audio";
import { inBackground } from "../recording-priority";
import { RecordingSpeakersError } from "../recording-speakers";
import {
  type RecordingProcessingReport,
  RecordingUsage,
  measureRecordingStage,
  reportRecordingProcessing,
  withRecordingUsage,
} from "../recording-usage";
import type { ControlActivityServices } from "../types";
import { createKeptTrackAudio, keptTrackObjectKey } from "./kept-audio";
import {
  SPEAKER_MODELS_BUDGET_MARGIN_MILLISECONDS,
  SPEAKER_MODELS_RETRY_MAX_INTERVAL_MILLISECONDS,
  SPEAKER_MODELS_WAIT_MILLISECONDS,
  createSpeakerScan,
  dropSpeakerScans,
} from "./live-speaker-scan";
import {
  MEETING_PIECE_MAX_MILLISECONDS,
  type RecordingPieceResults,
  TRANSCRIPT_LEASE_SECONDS,
  addAlignment,
  dictationPieceLimitMilliseconds,
  everyTrack,
  meetingCharge,
  readTrackChunk,
  recordingTranscriptBudgetMilliseconds,
  shiftWords,
  trackPieceResults,
  transcribeTrack,
  transcriptCharacters,
} from "./piece-transcription";
import { type RecordingActivityOptions, createRecordingProviders } from "./providers";
import { diarizerRunLogAttributes } from "./speaker-scan";
import { createRecordingUpkeep } from "./upkeep";
import {
  PermanentRecordingFailure,
  type RecordingTranscriptInput,
  type RecordingTranscriptOutcome,
  type RecordingWorkInput,
  isInterruption,
} from "./work-input";

export { KEPT_AUDIO_SUFFIX, type KeptTrackAudio } from "./kept-audio";
export type { RecordingActivityOptions, RecordingProviders } from "./providers";

const SAVE_RETRY_DELAYS_MILLISECONDS = [1_000, 2_000, 4_000] as const;

const LEASE_CHECK_MILLISECONDS = 15_000;

export function createRecordingActivities(
  services: () => Promise<ControlActivityServices>,
  options: RecordingActivityOptions = {},
) {
  const {
    deploymentFor,
    billingFor,
    diarizerFor,
    alignerFor,
    speakerModels,
    dictationFor,
    heartbeat,
    cancellation,
  } = createRecordingProviders({ options });

  /**
   * Make one transcript version: prepare each track's audio once (later
   * versions reuse it), transcribe each track, then build and store the
   * segments. Permanent failures fail the version here; retryable ones throw
   * so Temporal retries, and the workflow fails the version if retries run out.
   */
  async function transcribeRecordingVersion(
    input: RecordingTranscriptInput,
  ): Promise<RecordingTranscriptOutcome> {
    const { db, objectStorage, settings, observability } = await services();
    const actor = { workspaceId: input.workspaceId, subjectId: input.ownerSubjectId };
    /** A track's speaker scan made while the meeting was recorded, if any. */
    const speakerScan = async (
      storage: ObjectStorage,
      trackNumber: number,
    ): Promise<Uint8Array | null> => {
      const key = recordingSpeakerScanObjectKey({
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        trackNumber,
      });
      return await storage
        .getObjectBytes(key)
        .then((found) => found?.bytes ?? null)
        // Without it the whole track is scanned now, which is only slower.
        .catch(() => null);
    };
    const leased = await claimRecordingTranscriptVersion(db, {
      ...actor,
      versionId: input.versionId,
      processingOwner: input.processingOwner,
      leaseSeconds: TRANSCRIPT_LEASE_SECONDS,
    });
    if (!leased) return { outcome: "skipped" };
    const job = leased;
    // A meeting finalized before tracks kept where they have no audio gets
    // them now, so its transcript can show where a voice is missing.
    if (job.recording.purpose === "meeting") {
      await fillRecordingUnrecordedStretches(db, { ...actor, recordingId: input.recordingId });
    }
    // The whole transcript, retries included, has a time budget scaled to the
    // audio's length. Past it the version fails as timed_out, with a retry,
    // instead of reading Transcribing for as long as attempts keep starting.
    const now = options.now ?? Date.now;
    const deadline =
      Date.parse(job.version.createdAt) +
      recordingTranscriptBudgetMilliseconds(job.recording.durationMilliseconds);
    const budget = new AbortController();
    const budgetTimer = setTimeout(
      () => budget.abort(new PermanentRecordingFailure("timed_out")),
      Math.max(0, Math.min(deadline - now(), 2_147_483_647)),
    );
    // A newer version replaces this one by taking its lease. The work stops
    // then, aborting its provider requests and alignment, since nothing it
    // makes can be kept or saved any more.
    const replaced = new AbortController();
    const leaseHeld = () =>
      recordingTranscriptVersionLeaseHeld(db, {
        ...actor,
        versionId: input.versionId,
        processingOwner: input.processingOwner,
      });
    let checkingLease = false;
    const leaseTimer = setInterval(() => {
      if (checkingLease || replaced.signal.aborted) return;
      checkingLease = true;
      void leaseHeld()
        .then((held) => {
          if (!held) replaced.abort(new Error("A newer transcript version replaced this one"));
        })
        // A failed check proves nothing; the next one asks again.
        .catch(() => undefined)
        .finally(() => {
          checkingLease = false;
        });
    }, options.leaseCheckMilliseconds ?? LEASE_CHECK_MILLISECONDS);
    /** Temporal's cancellation, the budget running out, or a newer version, whichever comes first. */
    const jobSignal = (): AbortSignal => {
      const temporal = cancellation();
      return AbortSignal.any(
        temporal ? [temporal, budget.signal, replaced.signal] : [budget.signal, replaced.signal],
      );
    };
    // A dictation is kept only long enough for its owner to take the text.
    const expiry =
      job.recording.purpose === "dictation"
        ? { expireAfterMilliseconds: DICTATION_RETENTION_MILLISECONDS }
        : {};
    const fail = async (
      errorCode: string,
      cause?: unknown,
    ): Promise<RecordingTranscriptOutcome> => {
      await failRecordingTranscriptVersion(db, {
        ...actor,
        versionId: input.versionId,
        processingOwner: input.processingOwner,
        errorCode,
      });
      await dropSpeakerScans(objectStorage, {
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        purpose: job.recording.purpose,
        tracks: job.recording.tracks,
      });
      observability.warn("recording transcript failed", {
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        versionId: input.versionId,
        correlationId: input.versionId,
        ...recordingTimingContext(
          input.recordingId,
          job.recording.purpose === "dictation" ? "dictation" : "meeting",
        ),
        // Not `errorCode`, which the observability boundary reads as an
        // operational error and keeps nothing else of. The stored code is all
        // the user sees; each failed provider request logs what it said.
        reason: errorCode,
        provider: job.version.providerId,
        model: job.version.model,
        ...(cause instanceof Error ? { error: cause.message.slice(0, 1_000) } : {}),
        // Audio refused for its length says by how much; the text above
        // doesn't cross the log boundary.
        ...(cause instanceof RecordingAudioError && cause.length
          ? {
              audioMeasuredMilliseconds: cause.length.measuredMilliseconds,
              audioDeclaredMilliseconds: cause.length.declaredMilliseconds,
            }
          : {}),
      });
      return { outcome: "failed", errorCode, ...expiry };
    };
    const usage = new RecordingUsage();
    const startedAt = performance.now();
    const purpose = job.recording.purpose === "dictation" ? "dictation" : "meeting";
    const timing = { ...recordingTimingContext(input.recordingId, purpose), attempt: job.attempt };
    if (job.queuedMilliseconds !== null) {
      recordRecordingTiming(observability, timing, "queue_wait", job.queuedMilliseconds);
    }
    const endProcessing = startRecordingTiming(observability, timing, "worker_processing");
    const endRetry =
      job.attempt > 1 ? startRecordingTiming(observability, timing, "worker_retry") : null;
    const telemetry: Omit<
      RecordingProcessingReport,
      "outcome" | "errorCode" | "wallSeconds" | "stages"
    > = {
      purpose,
      provider: job.version.providerId,
      model: job.version.model,
      funding: "none",
      audioSeconds: job.recording.durationMilliseconds / 1_000,
      sentAudioSeconds: null,
      queueSeconds: job.queuedMilliseconds === null ? null : job.queuedMilliseconds / 1_000,
      preparedBytes: 0,
      providerCostUsd: null,
      credits: null,
      diarization: null,
      speakers: null,
      ourDiarizerFailed: false,
      alignment: null,
      segments: null,
      characters: null,
    };
    /**
     * Meeting tracks' kept copies being written beside the transcript, each
     * its kept file once written; the attempt ends after them.
     */
    const keeping: Array<Promise<{ trackNumber: number; objectKey: string } | null>> = [];
    /**
     * The meeting tracks' speech PCM, in files rather than memory: an hour
     * is 115 MB a track, and the worker reads only the pieces it sends.
     */
    const trackAudioFiles = recordingAudioDirectory();
    let finished: RecordingTranscriptOutcome | null = null;
    let retryCode = "unknown";
    // Set once the transcript is being charged and saved. From then on the
    // budget waits for that to end, so a charged transcript is never failed.
    let finishing = false;
    try {
      finished = await withRecordingUsage(usage, () => {
        const work = withCreditDebitAttribution(job.creditAttribution ?? { kind: "unknown" }, () =>
          withRecordingTiming(
            {
              observability,
              context: timing,
              providerRegion: (id) => {
                const residency = speechToTextProcessingResidency(
                  settings,
                  deploymentFor(settings, db).route(id),
                );
                return residency.regions.length === 1 ? residency.regions[0] : residency.geography;
              },
            },
            transcribeClaimed,
          ),
        );
        // The losing side of the race must not become an unhandled rejection.
        work.catch(() => undefined);
        // A step that doesn't listen for the abort still can't outlast the budget.
        const outOfTime = new Promise<RecordingTranscriptOutcome>((resolve, reject) => {
          const timedOut = () =>
            (finishing ? work : fail("timed_out", budget.signal.reason)).then(resolve, reject);
          if (budget.signal.aborted) timedOut();
          else budget.signal.addEventListener("abort", timedOut, { once: true });
        });
        // Replaced, it ends at once. A replace refuses a version marked as
        // finishing, so work that had begun finishing only finds its lease
        // gone and charges and saves nothing.
        const superseded = new Promise<RecordingTranscriptOutcome>((resolve, reject) => {
          const stop = () =>
            (finishing ? work : Promise.resolve({ outcome: "skipped" } as const)).then(
              resolve,
              reject,
            );
          if (replaced.signal.aborted) stop();
          else replaced.signal.addEventListener("abort", stop, { once: true });
        });
        return Promise.race([work, outOfTime, superseded]);
      });
      if (
        finished.outcome === "complete" &&
        job.version.versionNumber === 1 &&
        job.recording.captureEndedAt
      ) {
        const duration = now() - Date.parse(job.recording.captureEndedAt);
        // Capture time can be an imported timestamp or be skewed. Keep this estimate
        // separate from the client's monotonic Stop-to-transcript measurement.
        if (duration >= 0 && duration <= 7 * 24 * 60 * 60 * 1_000) {
          recordRecordingTiming(observability, timing, "capture_end_to_transcript", duration, {
            recordingTimingSource: "capture_timestamp",
          });
        }
      }
      return finished;
    } catch (error) {
      if (error instanceof ApplicationFailure && error.type) retryCode = error.type;
      throw error;
    } finally {
      clearTimeout(budgetTimer);
      clearInterval(leaseTimer);
      await trackAudioFiles.remove();
      const timingOutcome =
        finished?.outcome === "skipped" ? "cancelled" : (finished?.outcome ?? "retry");
      endProcessing(timingOutcome);
      endRetry?.(timingOutcome);
      // The transcript is out; its tracks' kept copies are finished before
      // the attempt ends, so none is left half written for the next one.
      // Once the transcript is settled the uploaded pieces they replace go;
      // a retry still needs them to decode the very same samples.
      if (keeping.length > 0) {
        const kept = await withHeartbeat(() => Promise.all(keeping));
        if (finished && finished.outcome !== "skipped" && objectStorage) {
          for (const track of kept) {
            if (!track) continue;
            await withHeartbeat(() =>
              deleteTrackChunkObjects({
                db,
                objectStorage,
                actor,
                recordingId: input.recordingId,
                trackNumber: track.trackNumber,
                objectKey: track.objectKey,
              }),
            ).catch((error: unknown) => {
              // The retention sweep deletes them later.
              observability.warn("couldn't delete a kept track's uploaded pieces", {
                workspaceId: input.workspaceId,
                recordingId: input.recordingId,
                trackNumber: track.trackNumber,
                error: errorMessage(error),
              });
            });
          }
        }
      }
      reportRecordingProcessing(
        observability,
        {
          ...telemetry,
          outcome: finished?.outcome ?? "retry",
          errorCode: finished
            ? finished.outcome === "failed"
              ? finished.errorCode
              : null
            : retryCode,
          wallSeconds: (performance.now() - startedAt) / 1_000,
          stages: usage.stages(),
        },
        {
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          versionId: input.versionId,
        },
      );
    }

    /**
     * A meeting track as speech PCM, in a file of `trackAudioFiles` that
     * stays until the attempt ends: from its uploaded pieces while they
     * exist, starting its kept copy from the same downloaded pieces beside
     * the transcript, otherwise from its kept audio. The pieces stay until
     * this attempt's transcript is settled, so a retry decodes exactly the
     * same samples and reuses every piece already heard.
     */
    async function speechTrackAudio(
      keep: Omit<Parameters<typeof preparedTrackAudio>[0], "signal" | "chunkBytes" | "keepChunks">,
      signal: AbortSignal,
    ): Promise<{
      path: string;
      mimeType: string;
      extension: string;
      durationMilliseconds: number;
    }> {
      const path = join(
        await trackAudioFiles.path(),
        `track-${keep.trackNumber}.${SPEECH_PCM_FORMAT.extension}`,
      );
      const decoded = async (bytes: Uint8Array, extension: string) => {
        const pcm = await transcodeRecordingAudioFile({
          audio: { bytes, extension },
          format: SPEECH_PCM_FORMAT,
          ffmpegPath: settings.voiceInputFfmpegPath,
          path,
          signal,
        });
        return {
          path: pcm.path,
          mimeType: pcm.mimeType,
          extension: pcm.extension,
          durationMilliseconds: pcm.durationMilliseconds ?? keep.knownDurationMilliseconds,
        };
      };
      heartbeat({ phase: "preparing", trackNumber: keep.trackNumber });
      const fromKept = async (chunkBytes?: Map<number, Uint8Array>) => {
        const stored = await preparedTrackAudio({ ...keep, signal, chunkBytes });
        telemetry.preparedBytes += stored.storedBytes;
        return await decoded(stored.bytes, stored.extension);
      };
      const existing = await getRecordingTrackPreparedObject(keep.db, {
        ...keep.actor,
        recordingId: keep.recordingId,
        trackNumber: keep.trackNumber,
      });
      // A re-run, or a track kept compact already: only its kept audio is left.
      if (existing?.chunkObjectsDeleted) return await fromKept();
      const chunkBytes = new Map<number, Uint8Array>();
      let pcm: Awaited<ReturnType<typeof prepareRecordingTrackAudioFile>>;
      try {
        pcm = await prepareRecordingTrackAudioFile({
          chunks: keep.chunks,
          mimeType: keep.mimeType,
          format: SPEECH_PCM_FORMAT,
          ffmpegPath: settings.voiceInputFfmpegPath,
          path,
          signal,
          onProgress: () => heartbeat({ phase: "preparing", trackNumber: keep.trackNumber }),
          readChunk: (chunk) => readTrackChunk(keep.objectStorage, chunk, chunkBytes),
        });
      } catch (error) {
        // The pieces went meanwhile: another worker kept the track compact.
        if (!(error instanceof RecordingAudioError) || error.code !== "missing_chunk") throw error;
        return await fromKept(chunkBytes);
      }
      // Only the worker stopping stops it, never the transcript's budget:
      // the audio is kept whatever becomes of the transcript.
      keeping.push(
        // Nobody waits for the compact copy, so its encoding (most of a
        // minute of CPU for an hour) runs below the transcript's own work.
        inBackground(() =>
          preparedTrackAudio({ ...keep, signal: cancellation(), chunkBytes, keepChunks: true }),
        ).then(
          (stored) => {
            telemetry.preparedBytes += stored.storedBytes;
            return { trackNumber: keep.trackNumber, objectKey: keptTrackObjectKey(keep) };
          },
          (error: unknown) => {
            // Its pieces stay, so the next version or the retention sweep keeps it.
            observability.warn("couldn't keep a meeting track's compact audio yet", {
              workspaceId: input.workspaceId,
              recordingId: input.recordingId,
              versionId: input.versionId,
              trackNumber: keep.trackNumber,
              error: errorMessage(error),
            });
            return null;
          },
        ),
      );
      return {
        path: pcm.path,
        mimeType: pcm.mimeType,
        extension: pcm.extension,
        durationMilliseconds: pcm.durationMilliseconds,
      };
    }

    /** The built-in meeting summary of the version just made. */
    async function summarize(): Promise<void> {
      await startSummary(input, withHeartbeat);
    }

    async function transcribeClaimed(): Promise<RecordingTranscriptOutcome> {
      try {
        if (now() >= deadline) throw new PermanentRecordingFailure("timed_out");
        if (!objectStorage) throw new PermanentRecordingFailure("storage_unavailable");
        if (job.recording.purpose === "dictation") {
          return await transcribeDictation(objectStorage, job);
        }
        const deployment = deploymentFor(settings, db);
        const found = findRecordingTranscriptionModel(
          deployment.registry,
          job.version.providerId,
          job.version.model,
        );
        if (!found) throw new PermanentRecordingFailure("model_unavailable");
        telemetry.funding = found.provider.funding;
        // A pinned deployment sends audio to no other model, even for an
        // older version that named one.
        if (
          deployment.pinned &&
          (deployment.pinned.providerId !== found.provider.id ||
            deployment.pinned.model !== found.spec.model)
        ) {
          throw new PermanentRecordingFailure("model_unavailable");
        }
        const capabilities = found.spec.capabilities;
        const requested = job.version.options;
        const voiceprints =
          resolveWorkspaceRecordingSettings((await getWorkspace(db, input.workspaceId))?.settings)
            .voiceprints === true;
        // Only a meeting that would use our models waits for them: a
        // text-only model's words need our aligner, and our diarizer tells
        // the speakers apart when asked to, when the model can't, or to
        // recognize voices. Any other meeting goes ahead at once.
        if (
          !capabilities.wordTimestamps ||
          requested.diarizer === "ours" ||
          !capabilities.diarization ||
          voiceprints
        ) {
          await waitForOurSpeakerModels();
        }
        // A meeting transcript places every word in time, to tell speakers
        // apart and to play from. A model that returns only text needs our
        // aligner to do it.
        const aligner = capabilities.wordTimestamps ? null : alignerFor(settings);
        if (!capabilities.wordTimestamps && !aligner) {
          throw new PermanentRecordingFailure("model_unavailable");
        }
        // EU-only: a provider without an EU route never receives the audio,
        // and the job never moves to another provider.
        if (
          !(await deployment.regionAllowed(job.version.providerId, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
          }))
        ) {
          throw new PermanentRecordingFailure("region_restricted");
        }
        await deployment.assertEligible?.(job.version.providerId, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
        });
        const resolved = await deployment.credentials(job.version.providerId, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
        });
        if (resolved === "missing") throw new PermanentRecordingFailure("missing_provider_key");
        const credentials = resolved.credentials;
        if (
          found.provider.available &&
          !(await deployment.available(found.provider.id, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.ownerSubjectId,
          }))
        ) {
          // A subscription the workspace is no longer signed in to.
          throw new PermanentRecordingFailure("missing_provider_key");
        }
        const charge = meetingCharge(settings, found.provider, found.spec);
        const plans = planRecordingTracks(job.recording.tracks);
        const signal = jobSignal();
        const trackWords: RecordingTrackWords[] = [];
        let providerDiarized = false;
        let ourDiarized = false;
        let audioMilliseconds = 0;
        // Audio actually sent to the model, which is what it bills.
        let sentMilliseconds = 0;
        const languages: string[] = [];
        const ourDiarizer = diarizerFor(settings);
        // Recognizing voices needs every speaker's voice vector, which only
        // our diarizer gives, so it tells the speakers apart whatever the model.
        const recognizeVoices = ourDiarizer !== null && voiceprints;
        const trackVoices: Array<{
          trackNumber: number;
          source: (typeof job.recording.tracks)[number]["source"];
          result: RecordingDiarizerResult;
        }> = [];
        // What an earlier attempt of this version already paid for.
        const kept = await listRecordingTranscriptPieceResults(db, {
          ...actor,
          versionId: input.versionId,
          processingOwner: input.processingOwner,
        });
        const piecesFor = (trackNumber: number): RecordingPieceResults =>
          trackPieceResults({
            kept,
            trackNumber,
            onReused: (pieceIndex) =>
              observability.info("reused a transcribed piece from an earlier attempt", {
                workspaceId: input.workspaceId,
                recordingId: input.recordingId,
                versionId: input.versionId,
                trackNumber,
                pieceIndex,
              }),
            save: async (piece) => {
              await saveRecordingTranscriptPieceResult(db, {
                ...actor,
                versionId: input.versionId,
                processingOwner: input.processingOwner,
                ...piece,
              }).catch((error: unknown) => {
                // Not keeping it only costs a retry the same request again.
                observability.warn("couldn't keep a transcribed piece for retries", {
                  workspaceId: input.workspaceId,
                  recordingId: input.recordingId,
                  versionId: input.versionId,
                  trackNumber,
                  error: errorMessage(error),
                });
              });
            },
          });
        // Every track is decoded once, straight to the speech PCM it is
        // heard, told apart and searched for sound in: seconds even for an
        // hour. Its compact kept copy takes most of a minute to encode for
        // an hour, so it is written beside the transcript from the same
        // downloaded pieces, and the transcript never waits for it. Until it
        // is kept the player waits and the uploaded pieces stay.
        const prepared: Array<{
          plan: (typeof plans)[number];
          track: (typeof job.recording.tracks)[number];
          offsetMilliseconds: number;
          audio: {
            /** The speech PCM's file; see `speechTrackAudio`. */
            path: string;
            mimeType: string;
            extension: string;
            durationMilliseconds: number;
          };
          prepareMilliseconds: number;
        }> = [];
        // Tracks are prepared, then transcribed, side by side: the worker has
        // the cores, and a meeting with computer audio has two.
        await everyTrack(
          plans.map(async (plan) => {
            const track = job.recording.tracks.find(
              (item) => item.trackNumber === plan.trackNumber,
            )!;
            const chunks = job.chunks.filter((chunk) => chunk.trackNumber === plan.trackNumber);
            if (chunks.length === 0) return;
            const offsetMilliseconds = Math.min(...chunks.map((chunk) => chunk.startMilliseconds));
            const keep = {
              db,
              objectStorage,
              settings,
              actor,
              recordingId: input.recordingId,
              trackNumber: plan.trackNumber,
              mimeType: track.mimeType,
              chunks,
              offsetMilliseconds,
              knownDurationMilliseconds: Math.max(
                0,
                track.durationMilliseconds - offsetMilliseconds,
              ),
              store: true,
            };
            const preparing = performance.now();
            const audio = await measureRecordingStage("prepare", () =>
              measureRecordingTiming("audio_prepare", () => speechTrackAudio(keep, signal)),
            );
            prepared.push({
              plan,
              track,
              offsetMilliseconds,
              audio,
              prepareMilliseconds: performance.now() - preparing,
            });
          }),
        );
        prepared.sort((left, right) => left.plan.trackNumber - right.plan.trackNumber);
        await everyTrack(
          prepared.map(async ({ plan, track, offsetMilliseconds, audio, prepareMilliseconds }) => {
            heartbeat({ phase: "transcribing", trackNumber: plan.trackNumber });
            // The model's own diarization is still requested when it has one, so
            // a failure of ours falls back to it.
            const diarize = capabilities.diarization;
            const useOurs =
              ourDiarizer !== null &&
              (requested.diarizer === "ours" || !capabilities.diarization || recognizeVoices);
            const trackAudio = {
              path: audio.path,
              mimeType: audio.mimeType,
              fileName: `track-${plan.trackNumber}.${audio.extension}`,
            };
            const request = {
              model: found.spec.model,
              language: requested.language,
              diarize,
              maxSpeakers: requested.speakers ?? requested.maxSpeakers,
              keyterms: capabilities.keyterms ? requested.keyterms : undefined,
              signal,
              scope: {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                subjectId: input.ownerSubjectId,
                // Each attempt asks afresh: a provider never sends a request
                // identity twice, so reusing the last attempt's would refuse
                // every retry after a lost worker or a provider failure.
                requestId: `${input.versionId}:a${job.attempt}:${plan.trackNumber}`,
              },
            };
            const onPiece = (piece: number) =>
              heartbeat({ phase: "transcribing", trackNumber: plan.trackNumber, piece });
            const detecting = performance.now();
            // Long quiet stretches (the computer's audio in a room meeting, a
            // microphone while its person listens) hold no words, so they are
            // never sent: a silent track not at all, and the rest only when the
            // speakers come from our diarizer or nowhere, since a model's own
            // speakers don't carry across the pieces.
            const detected = await withHeartbeat(() =>
              measureRecordingStage("convert", () =>
                detectRecordingSound({
                  audio,
                  durationMilliseconds: audio.durationMilliseconds,
                  ffmpegPath: settings.voiceInputFfmpegPath,
                  signal,
                }),
              ),
            ).catch((error: unknown) => {
              if (signal?.aborted) throw error;
              observability.warn("couldn't find a track's quiet stretches; sending all of it", {
                workspaceId: input.workspaceId,
                recordingId: input.recordingId,
                versionId: input.versionId,
                trackNumber: plan.trackNumber,
                error: errorMessage(error),
              });
              return null;
            });
            const soundMilliseconds = performance.now() - detecting;
            const sound = detected?.sound ?? null;
            const silent = sound !== null && sound.length === 0;
            const sendOnly = silent || useOurs || !diarize ? sound : null;
            // Speakers that don't come from the model don't need it to hear
            // the track whole, so a long track goes in pieces of a bounded
            // length, cut in its pauses.
            const pieceLimit =
              useOurs || !diarize
                ? {
                    maxMilliseconds: MEETING_PIECE_MAX_MILLISECONDS,
                    pauses: detected?.pauses ?? [],
                  }
                : null;
            // Where this track's time went, logged once it is transcribed.
            let speakerRun: RecordingDiarizerRun | null = null;
            let diarizeMilliseconds = 0;
            let transcribeMilliseconds = 0;
            const timed = async <T>(work: () => Promise<T>, took: (ms: number) => void) => {
              const from = performance.now();
              try {
                return await work();
              } finally {
                took(performance.now() - from);
              }
            };
            const runOurs = () =>
              useOurs && !silent
                ? timed(
                    () =>
                      measureRecordingStage("diarize", async () =>
                        ourDiarizer.diarize(trackAudio, {
                          // What was scanned while the meeting was recorded.
                          cache: await speakerScan(objectStorage, plan.trackNumber),
                          durationMilliseconds: audio.durationMilliseconds,
                          // A known head count is exact only when everyone is on
                          // this one track; split across tracks, it is each one's
                          // upper bound.
                          ...(requested.speakers !== undefined && prepared.length === 1
                            ? { speakers: requested.speakers }
                            : { maxSpeakers: requested.speakers ?? requested.maxSpeakers }),
                          signal,
                          onRun: (run) => {
                            speakerRun = run;
                          },
                        }),
                      ),
                    (ms) => {
                      diarizeMilliseconds = ms;
                    },
                  ).catch((error: unknown) => {
                    // Stopped with the worker: the retry runs it again, so the
                    // transcript never silently loses our speakers.
                    if (signal?.aborted) throw error;
                    if (error instanceof RecordingSpeakersError && error.interrupted) throw error;
                    telemetry.ourDiarizerFailed = true;
                    observability.warn("our diarizer failed; using the model's speakers", {
                      workspaceId: input.workspaceId,
                      recordingId: input.recordingId,
                      versionId: input.versionId,
                      trackNumber: plan.trackNumber,
                      error: errorMessage(error),
                    });
                    return null;
                  })
                : Promise.resolve(null);
            const [result, ours] = await withHeartbeat(async () => {
              return await Promise.all([
                timed(
                  () =>
                    transcribeTrack({
                      provider: found.provider,
                      spec: found.spec,
                      audio: { ...trackAudio, extension: audio.extension },
                      durationMilliseconds: audio.durationMilliseconds,
                      ffmpegPath: settings.voiceInputFfmpegPath,
                      credentials,
                      onPiece,
                      request,
                      aligner,
                      onAligned: (aligned) => addAlignment(telemetry, aligned),
                      pieces: piecesFor(plan.trackNumber),
                      sound: sendOnly,
                      pieceLimit,
                      onSent: (milliseconds) => {
                        sentMilliseconds += milliseconds;
                      },
                      onFailedRequest: (failure) =>
                        observability.warn(
                          "Transcription provider request failed",
                          recordingTranscriptionFailureLogAttributes(failure),
                        ),
                    }),
                  (ms) => {
                    transcribeMilliseconds = ms;
                  },
                ),
                runOurs(),
              ]);
            });
            const ran = speakerRun as RecordingDiarizerRun | null;
            observability.info("transcribed a meeting track", {
              ...recordingTimingContext(input.recordingId, "meeting"),
              workspaceId: input.workspaceId,
              recordingId: input.recordingId,
              versionId: input.versionId,
              trackNumber: plan.trackNumber,
              audioMilliseconds: audio.durationMilliseconds,
              prepareMilliseconds: Math.round(prepareMilliseconds),
              soundMilliseconds: Math.round(soundMilliseconds),
              transcribeMilliseconds: Math.round(transcribeMilliseconds),
              diarizeMilliseconds: Math.round(diarizeMilliseconds),
              ...(ran ? diarizerRunLogAttributes(ran) : {}),
            });
            let words = result.words;
            if (ours) {
              words = labelWordsFromTurns(result.words, ours.turns);
              ourDiarized = true;
              trackVoices.push({
                trackNumber: plan.trackNumber,
                source: track.source,
                result: ours,
              });
            } else if (diarize && result.diarized) {
              providerDiarized = true;
            }
            languages.push(...result.languages);
            audioMilliseconds += result.audioMilliseconds ?? audio.durationMilliseconds;
            trackWords.push({
              trackNumber: plan.trackNumber,
              recorder: plan.recorderLabel ? { label: plan.recorderLabel, speaker: null } : null,
              words: shiftWords(words, offsetMilliseconds),
            });
          }),
        );
        // In track order, whichever finished first.
        trackWords.sort((left, right) => left.trackNumber - right.trackNumber);
        trackVoices.sort((left, right) => left.trackNumber - right.trackNumber);
        // With voice recognition on, the person recording's remembered voice
        // picks theirs among the voices on their own microphone.
        const ownerVoices =
          recognizeVoices && trackWords.some((track) => track.recorder)
            ? await memberVoiceprints(db, {
                workspaceId: input.workspaceId,
                memberSubjectId: input.ownerSubjectId,
              })
            : [];
        const resolvedTracks = withoutMicrophoneEchoes(trackWords, job.recording.tracks).map(
          (track) => {
            const ours = trackVoices.find((voices) => voices.trackNumber === track.trackNumber);
            const matched =
              track.recorder && ours && ownerVoices.length > 0
                ? voiceMatchingVoiceprints({
                    voices: ours.result.voices,
                    model: ours.result.voiceModel,
                    known: ownerVoices,
                  })
                : null;
            return withRecorderVoice(track, matched);
          },
        );
        const segments = buildRecordingSegments(resolvedTracks);
        const voices: RecordingSpeakerVoice[] = [];
        if (recognizeVoices) {
          const labels = recordingSpeakerLabels(resolvedTracks);
          for (const { trackNumber, source, result } of trackVoices) {
            for (const voice of result.voices) {
              const label = labels.get(trackNumber)?.get(voice.speaker);
              if (!label || voice.embedding.length === 0) continue;
              voices.push({
                label,
                channel: recordingVoiceChannel(source),
                model: result.voiceModel,
                embedding: voice.embedding,
                speechMilliseconds: voice.speechMilliseconds,
              });
            }
          }
        }
        const diarization = recordingDiarizationKind({
          plans,
          providerDiarized,
          ourDiarizer: ourDiarized,
        });
        const costUsdMicros = estimateRecordingTranscriptionCostMicros(
          found.spec,
          sentMilliseconds,
          {
            keyterms: capabilities.keyterms && (requested.keyterms?.length ?? 0) > 0,
          },
        );
        telemetry.audioSeconds = audioMilliseconds / 1_000;
        telemetry.sentAudioSeconds = sentMilliseconds / 1_000;
        telemetry.diarization = diarization;
        telemetry.speakers = new Set(
          segments.flatMap((segment) => (segment.speakerLabel ? [segment.speakerLabel] : [])),
        ).size;
        telemetry.segments = segments.length;
        telemetry.characters = transcriptCharacters(segments);
        telemetry.providerCostUsd = costUsdMicros === null ? null : costUsdMicros / 1_000_000;
        // A microphone beside computer or tab audio is the person recording's.
        const recorderLabels = plans.flatMap((plan) =>
          plan.recorderLabel ? [plan.recorderLabel] : [],
        );
        const trackSpeakers: TrackSpeaker[] = [];
        if (recorderLabels.length > 0) {
          const displayName = await workspaceMemberDisplayName(db, {
            workspaceId: input.workspaceId,
            subjectId: input.ownerSubjectId,
          }).catch((error: unknown) => {
            // Without a name a person can still say "It's me".
            observability.warn("couldn't read the recording owner's name", {
              workspaceId: input.workspaceId,
              recordingId: input.recordingId,
              error: errorMessage(error),
            });
            return null;
          });
          for (const label of recorderLabels) {
            trackSpeakers.push({ label, memberSubjectId: input.ownerSubjectId, displayName });
          }
        }
        /** Charges and saves the version, unless a newer one has taken its lease. */
        const finish = async (): Promise<{ outcome: "complete" | "skipped" }> => {
          // From here the budget waits for this to end rather than failing
          // the version under a charge.
          finishing = true;
          // Marked as finishing, it is never replaced, so once charged it is
          // also saved; a newer version that came first has taken the lease.
          const marked = await beginRecordingTranscriptFinish(db, {
            ...actor,
            versionId: input.versionId,
            processingOwner: input.processingOwner,
          });
          if (!marked) return { outcome: "skipped" };
          const creditCostMicros = charge
            ? await settleMeetingCredits({
                billing: billingFor(settings, db),
                pricing: charge.pricing,
                providerId: found.provider.id,
                model: found.spec.model,
                audioMilliseconds,
                attribution: job.creditAttribution ?? { kind: "unknown" },
              })
            : null;
          if (!charge) {
            await recordUnchargedMeetingUsage({
              billing: billingFor(settings, db),
              providerId: found.provider.id,
              model: found.spec.model,
              sentMilliseconds,
              costUsdMicros,
              attribution: job.creditAttribution,
            });
          }
          const completed = await saveCharged({
            ...actor,
            versionId: input.versionId,
            processingOwner: input.processingOwner,
            languages: transcriptLanguages(requested.language, languages),
            diarized: diarization === "provider" || diarization === "ours",
            diarization,
            costUsdMicros,
            creditCostMicros,
            audioMilliseconds,
            segments: segments.map((segment) => ({
              startMilliseconds: segment.startMilliseconds,
              endMilliseconds: segment.endMilliseconds,
              trackNumber: segment.trackNumber,
              speakerLabel: segment.speakerLabel,
              text: segment.text,
              words: segment.words,
            })),
            trackSpeakers,
            voices,
          });
          telemetry.credits = creditCostMicros === null ? null : creditCostMicros / 1_000_000;
          return completed ? { outcome: "complete" } : { outcome: "skipped" };
        };
        const stage = await measureRecordingStage("finish", async () => {
          // Past the budget the version has failed: work that kept going
          // regardless is neither charged nor saved.
          budget.signal.throwIfAborted();
          if (replaced.signal.aborted) return { outcome: "skipped" } as const;
          return await finish();
        });
        if (stage.outcome === "complete") {
          await dropSpeakerScans(objectStorage, {
            workspaceId: input.workspaceId,
            recordingId: input.recordingId,
            purpose: job.recording.purpose,
            tracks: job.recording.tracks,
          });
          await summarize();
        }
        return stage;
      } catch (error) {
        if (error instanceof RecordingNotFoundError) return { outcome: "skipped" };
        // A newer version replaced this one; whatever the abort broke is moot.
        if (replaced.signal.aborted && !finishing) return { outcome: "skipped" };
        // Out of time: whatever the abort broke, the reason is the budget.
        // Once it is being charged and saved it is never failed for time.
        // The save is retried here, so only a database that stays down past
        // those retries leaves it to Temporal; past the budget that retry
        // fails it as timed_out. The charge is settled once by its source id.
        if (budget.signal.aborted && !finishing) return await fail("timed_out", error);
        // The worker is stopping (a deploy or a lost pod) and cancelled this
        // attempt, which kills its ffmpeg and model processes. That is never
        // the recording's fault: another worker retries it from the start,
        // reusing whatever audio and transcripts were already saved.
        if (cancellation()?.aborted || isInterruption(error)) {
          throw ApplicationFailure.retryable(
            `Processing was interrupted: ${errorMessage(error)}`,
            "interrupted",
          );
        }
        // EU-only refused the route before any audio was sent; a retry gets
        // the same answer, and the job never moves to another provider.
        if (findInferenceRegionRestrictedError(error))
          return await fail("region_restricted", error);
        if (error instanceof PermanentRecordingFailure) return await fail(error.code, error);
        if (error instanceof RecordingAudioError) {
          if (error.code === "missing_chunk") {
            throw ApplicationFailure.retryable(error.message, "missing_chunk");
          }
          return await fail(error.code, error);
        }
        if (error instanceof RecordingTranscriptionError) {
          // A request that times out has already been sent again on its
          // provider's own schedule (sendRecordingTranscriptionRequest), and
          // the same audio times out the same way, so retrying the whole job
          // later only takes hours to reach the same answer. Other transient
          // failures (no connection, server errors, rate limits) are retried.
          if (!error.retryable || error.code === "timeout") {
            return await fail(`provider_${error.code}`, error);
          }
          throw ApplicationFailure.retryable(error.message, `provider_${error.code}`);
        }
        // A dictation's voice input refused to bill it: nothing was sent, and
        // retrying won't change the answer until the payer's credits do.
        if (error instanceof TranscriptionBillingRefusedError) return await fail(error.code, error);
        if (error instanceof TranscriptionServiceError) {
          if (error.subscriptionCode) return await fail(error.subscriptionCode, error);
          // What the provider said, where voice input's own code is coarser:
          // an account out of credit is not a service that is down.
          if (error.providerCode && !error.retryable) {
            return await fail(`provider_${error.providerCode}`, error);
          }
          if (!error.retryable) return await fail(`voice_${error.code}`, error);
          throw ApplicationFailure.retryable(error.message, `voice_${error.code}`);
        }
        throw error;
      }
    }

    /**
     * A dictation is transcribed by the workspace's voice input, as plain text
     * without speakers: its one track is prepared like a meeting's, cut into
     * provider-sized WAV pieces, and each piece is heard and billed once.
     */
    async function transcribeDictation(
      storage: ObjectStorage,
      claimed: NonNullable<typeof job>,
    ): Promise<RecordingTranscriptOutcome> {
      const workspace = await getWorkspace(db, input.workspaceId);
      if (resolveWorkspaceVoiceInputEnabled(workspace?.settings) === false) {
        throw new PermanentRecordingFailure("policy_blocked");
      }
      const voiceInput = WorkspaceVoiceInputSettings.safeParse(workspace?.settings.voiceInput).data;
      const { service } = dictationFor(settings, db, observability);
      const track = claimed.recording.tracks[0];
      const chunks = claimed.chunks.filter((chunk) => chunk.trackNumber === track?.trackNumber);
      const signal = jobSignal();
      const segments: Array<{
        startMilliseconds: number;
        endMilliseconds: number;
        trackNumber: number;
        speakerLabel: string | null;
        text: string;
        words: never[];
      }> = [];
      const languages: string[] = [];
      let audioMilliseconds = 0;
      let creditCostMicros = 0;
      let charged = false;
      let listCostMicros: number | null = null;
      const offered = dictationProviders(deploymentFor(settings, db));
      if (track && chunks.length > 0) {
        const offsetMilliseconds = Math.min(...chunks.map((chunk) => chunk.startMilliseconds));
        const audio = await measureRecordingStage("prepare", () =>
          measureRecordingTiming("audio_prepare", () =>
            preparedTrackAudio({
              db,
              objectStorage: storage,
              settings,
              actor: actor,
              recordingId: input.recordingId,
              trackNumber: track.trackNumber,
              mimeType: track.mimeType,
              chunks,
              offsetMilliseconds,
              knownDurationMilliseconds: Math.max(
                0,
                track.durationMilliseconds - offsetMilliseconds,
              ),
              signal,
              store: false,
            }),
          ),
        );
        telemetry.preparedBytes += audio.storedBytes;
        const pinned = claimed.version.providerId !== "host" ? claimed.version.providerId : null;
        // A dictation that named its model (a desktop shortcut's own) is heard
        // by exactly that model, never another provider's.
        const named = claimed.recording.transcription?.providerId
          ? { providerId: claimed.version.providerId, model: claimed.version.model }
          : null;
        const plan = dictationPiecePlan(
          dictationPieceLimitMilliseconds(
            named ? offered.filter((provider) => provider.id === named.providerId) : offered,
            service.limits(),
          ),
        );
        const attribution = claimed.creditAttribution ?? { kind: "unknown" as const };
        heartbeat({ phase: "transcribing", trackNumber: track.trackNumber });
        // A dictation short enough to be heard whole goes out as recorded,
        // compressed, in one request. A longer one is decoded once to 16 kHz
        // PCM and cut at the speaker's pauses.
        const pieces: Array<{
          segmentNumber: number;
          bytes: Uint8Array;
          mimeType: string;
          startMilliseconds: number;
          durationMilliseconds: number;
        }> =
          audio.durationMilliseconds <= plan.wholeMilliseconds
            ? [
                {
                  segmentNumber: 0,
                  bytes: audio.bytes,
                  mimeType: audio.mimeType,
                  startMilliseconds: 0,
                  durationMilliseconds: audio.durationMilliseconds,
                },
              ]
            : await measureRecordingStage("segment", async () => {
                const rendered = await renderRecordingAudioPiece({
                  audio: { bytes: audio.bytes, extension: audio.extension },
                  startMilliseconds: 0,
                  endMilliseconds: audio.durationMilliseconds,
                  whole: true,
                  format: "wav",
                  ffmpegPath: settings.voiceInputFfmpegPath,
                  signal,
                });
                const wav = readPcmWav(rendered.bytes);
                if (!wav) throw new PermanentRecordingFailure("invalid_audio");
                const perMillisecond = wav.sampleRate / 1_000;
                const cuts = planDictationPieces(wav, plan);
                return cuts.slice(1).flatMap((end, index) => {
                  const start = cuts[index]!;
                  return end > start
                    ? [
                        {
                          segmentNumber: index,
                          bytes: pcmWavPiece(wav, start, end),
                          mimeType: "audio/wav",
                          startMilliseconds: start / perMillisecond,
                          durationMilliseconds: (end - start) / perMillisecond,
                        },
                      ]
                    : [];
                });
              });
        // Every piece is heard at once, so a long dictation is ready about as
        // soon as its longest piece is.
        const heardPieces = await withHeartbeat(() =>
          mapConcurrently(pieces, DICTATION_PIECE_CONCURRENCY, async (piece) => {
            const { durationMilliseconds } = piece;
            const result = await measureRecordingStage("transcribe", () =>
              service.transcribe({
                workspaceId: input.workspaceId,
                accountId: input.accountId,
                subjectId: input.ownerSubjectId,
                audio: piece.bytes,
                mimeType: piece.mimeType,
                durationSeconds: durationMilliseconds / 1_000,
                // The language the dictation was started in; detected when none.
                ...(claimed.version.options.language
                  ? { language: claimed.version.options.language }
                  : {}),
                // The person's vocabulary, for a model that takes it.
                ...(claimed.version.options.keyterms?.length
                  ? { keyterms: claimed.version.options.keyterms }
                  : {}),
                // A fresh request per attempt; billing stays per piece below.
                requestId: `${input.versionId}:a${claimed.attempt}:${piece.segmentNumber}`,
                ...(signal ? { signal } : {}),
                ...(named
                  ? named
                  : {
                      preferredProvider: pinned ?? voiceInput?.preferredProvider,
                      fallbackEnabled: voiceInput?.fallbackEnabled,
                    }),
                billing: {
                  // One settlement per piece of this version, however many
                  // attempts the activity takes: a retry that hears it again
                  // settles the same unit, so the payer is billed once.
                  sourceId: `${input.recordingId}:${input.versionId}:${piece.segmentNumber}`,
                  attribution,
                  trustedDurationSeconds: durationMilliseconds / 1_000,
                },
              }),
            );
            return {
              result,
              durationMilliseconds,
              startMilliseconds: piece.startMilliseconds,
            };
          }),
        );
        for (const { result, durationMilliseconds, startMilliseconds: pieceStart } of heardPieces) {
          creditCostMicros += result.creditCostMicros ?? 0;
          const heard = offered.find((provider) => provider.id === result.providerId);
          if (heard) {
            telemetry.provider = heard.id;
            telemetry.model = heard.model.model;
            telemetry.funding = heard.provider.funding;
          }
          if (heard?.provider.funding === "deployment" && voiceInputCreditBillingActive(settings)) {
            charged = true;
          }
          const pieceCost = heard
            ? estimateRecordingTranscriptionCostMicros(heard.model, durationMilliseconds)
            : null;
          if (pieceCost !== null) listCostMicros = (listCostMicros ?? 0) + pieceCost;
          languages.push(...(result.languages ?? []));
          audioMilliseconds += durationMilliseconds;
          const text = result.text.trim();
          if (!text) continue;
          const startMilliseconds = offsetMilliseconds + Math.round(pieceStart);
          segments.push({
            startMilliseconds,
            endMilliseconds: startMilliseconds + Math.round(durationMilliseconds),
            trackNumber: track.trackNumber,
            speakerLabel: null,
            text,
            words: [],
          });
        }
      }
      telemetry.audioSeconds = audioMilliseconds / 1_000;
      telemetry.providerCostUsd = listCostMicros === null ? null : listCostMicros / 1_000_000;
      telemetry.segments = segments.length;
      telemetry.characters = transcriptCharacters(segments);
      telemetry.credits = charged ? creditCostMicros / 1_000_000 : null;
      const completed = await measureRecordingStage("finish", () =>
        completeRecordingTranscriptVersion(db, {
          ...actor,
          versionId: input.versionId,
          processingOwner: input.processingOwner,
          languages: transcriptLanguages(claimed.version.options.language, languages),
          diarized: false,
          diarization: "none",
          // The list price, like a meeting's; a version charged in credits
          // also records the credits, and its ledger debit is what counts.
          costUsdMicros: listCostMicros,
          creditCostMicros: charged ? creditCostMicros : null,
          audioMilliseconds,
          segments,
        }),
      );
      return completed ? { outcome: "complete", ...expiry } : { outcome: "skipped" };
    }

    /**
     * Charge a meeting on a deployment-funded model in credits, once per
     * version however many attempts it takes. The transcript is already
     * made, so a failed charge is logged and reconciled by the next voice
     * admission rather than failing the version.
     */
    async function settleMeetingCredits(charge: {
      billing: TranscriptionBilling;
      pricing: VoiceInputPricing;
      providerId: string;
      model: string;
      audioMilliseconds: number;
      attribution: NonNullable<NonNullable<typeof job>["creditAttribution"]>;
    }): Promise<number> {
      const seconds = charge.audioMilliseconds / 1_000;
      try {
        return (
          await charge.billing.settle({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            providerId: charge.providerId,
            model: charge.model,
            pricing: charge.pricing,
            usage: null,
            billing: {
              sourceId: `${input.recordingId}:${input.versionId}`,
              attribution: charge.attribution,
              trustedDurationSeconds: seconds,
            },
          })
        ).creditCostMicros;
      } catch (error) {
        observability.error(
          "meeting transcript charge is unsettled after the transcript was made",
          {
            workspaceId: input.workspaceId,
            recordingId: input.recordingId,
            versionId: input.versionId,
            providerId: charge.providerId,
            error: error instanceof Error ? error.message.slice(0, 500) : String(error),
          },
        );
        return 0;
      }
    }

    /**
     * Nobody is charged for this transcript (credit billing is off, or the
     * workspace's own key served it), but the provider billed the audio it
     * was sent: record one usage row for the version, under the key its
     * charge would use, so a repeat records once. Reporting never fails the
     * version.
     */
    async function recordUnchargedMeetingUsage(meeting: {
      billing: TranscriptionBilling;
      providerId: string;
      model: string;
      sentMilliseconds: number;
      costUsdMicros: number | null;
      attribution: NonNullable<typeof job>["creditAttribution"] | undefined;
    }): Promise<void> {
      try {
        await meeting.billing.recordUsage?.({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          providerId: meeting.providerId,
          model: meeting.model,
          pricing: null,
          usage: null,
          sourceId: `${input.recordingId}:${input.versionId}`,
          audioSeconds: meeting.sentMilliseconds / 1_000,
          providerCostMicros: meeting.costUsdMicros,
          ...(meeting.attribution && meeting.attribution.kind !== "unknown"
            ? { attribution: meeting.attribution }
            : {}),
        });
      } catch (error) {
        observability.warn("meeting transcript usage record failed", {
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          versionId: input.versionId,
          providerId: meeting.providerId,
          error: error instanceof Error ? error.message.slice(0, 500) : String(error),
        });
      }
    }

    async function withHeartbeat<T>(work: () => Promise<T>): Promise<T> {
      const timer = setInterval(() => heartbeat({ phase: "transcribing" }), 30_000);
      try {
        return await work();
      } finally {
        clearInterval(timer);
      }
    }

    /**
     * A control worker started without a baked copy of the speaker models
     * fetches them first. A meeting that arrives meanwhile waits for them:
     * without them its speakers would come only from the model, and a
     * text-only model's words could not be placed at all. Past the wait the
     * attempt is retried, perhaps on a worker that has them. When too little
     * of the transcript's time budget is left for another wait and retry, it
     * fails as speaker_models_unavailable, which is what the person sees,
     * rather than as timed_out.
     */
    async function waitForOurSpeakerModels(): Promise<void> {
      if (!speakerModels.pending()) return;
      const waitMilliseconds =
        options.speakerModelsWaitMilliseconds ?? SPEAKER_MODELS_WAIT_MILLISECONDS;
      // Ends before the budget does, so the failure names its cause.
      const left = () => deadline - now() - SPEAKER_MODELS_BUDGET_MARGIN_MILLISECONDS;
      // Too little budget left for Temporal's next retry to begin in time.
      const lastWait = () => left() < SPEAKER_MODELS_RETRY_MAX_INTERVAL_MILLISECONDS;
      const waitStartedAt = Date.now();
      const ids = {
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        versionId: input.versionId,
      };
      observability.info("waiting for this worker's speaker models before transcribing", ids);
      const waited =
        left() > 0
          ? await withHeartbeat(() =>
              speakerModels.wait(jobSignal(), Math.min(waitMilliseconds, left())),
            )
          : "timeout";
      observability.info("finished waiting for this worker's speaker models", {
        ...ids,
        outcome: waited,
        waitedMs: Date.now() - waitStartedAt,
      });
      if (waited === "ready") return;
      if (waited === "stopped") {
        throw new RecordingSpeakersError(
          "the worker stopped before its speaker models arrived",
          true,
        );
      }
      if (lastWait()) throw new PermanentRecordingFailure("speaker_models_unavailable");
      throw ApplicationFailure.retryable(
        "This worker is still fetching its speaker models",
        "speaker_models_unavailable",
      );
    }

    /**
     * Saves a transcript that is already charged. A brief database error
     * is retried here, since repeating the save is safe (it is guarded by the
     * version's state and owner): a Temporal retry past the budget would fail
     * the charged version as timed_out instead.
     */
    async function saveCharged(
      version: Parameters<typeof completeRecordingTranscriptVersion>[1],
    ): ReturnType<typeof completeRecordingTranscriptVersion> {
      const save = options.saveTranscript ?? completeRecordingTranscriptVersion;
      const delays = options.saveRetryDelaysMilliseconds ?? SAVE_RETRY_DELAYS_MILLISECONDS;
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await save(db, version);
        } catch (error) {
          if (error instanceof RecordingNotFoundError || attempt >= delays.length) throw error;
          observability.warn("saving a charged meeting transcript failed; trying again", {
            workspaceId: input.workspaceId,
            recordingId: input.recordingId,
            versionId: input.versionId,
            attempt: attempt + 1,
            error: error instanceof Error ? error.message.slice(0, 500) : String(error),
          });
          await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
        }
      }
    }
  }
  const { deleteTrackChunkObjects, preparedTrackAudio } = createKeptTrackAudio({ heartbeat });
  const { scanRecordingSpeakers } = createSpeakerScan({
    services,
    options,
    diarizerFor,
    speakerModels,
    heartbeat,
    cancellation,
  });

  /** Retries ran out on a retryable failure: fail the version with its last cause. */
  async function failRecordingTranscript(
    input: RecordingTranscriptInput & { errorCode: string; errorMessage?: string },
  ): Promise<{ expireAfterMilliseconds?: number }> {
    const { db, objectStorage, observability } = await services();
    observability.warn("recording transcript failed after retries", {
      workspaceId: input.workspaceId,
      recordingId: input.recordingId,
      versionId: input.versionId,
      errorCode: input.errorCode,
      ...(input.errorMessage ? { error: input.errorMessage.slice(0, 1_000) } : {}),
    });
    await failRecordingTranscriptVersion(db, {
      workspaceId: input.workspaceId,
      subjectId: input.ownerSubjectId,
      versionId: input.versionId,
      processingOwner: input.processingOwner,
      errorCode: input.errorCode,
    }).catch((error: unknown) => {
      if (!(error instanceof RecordingNotFoundError)) throw error;
    });
    const recording = await getRecording(db, {
      workspaceId: input.workspaceId,
      subjectId: input.ownerSubjectId,
      recordingId: input.recordingId,
    }).catch(() => null);
    if (recording) {
      await dropSpeakerScans(objectStorage, {
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        purpose: recording.purpose,
        tracks: recording.tracks,
      });
    }
    return recording?.purpose === "dictation"
      ? { expireAfterMilliseconds: DICTATION_RETENTION_MILLISECONDS }
      : {};
  }

  /**
   * Start the built-in meeting summary for one ready transcript version. A
   * failure is only logged: the meeting keeps its transcript and shows "No
   * notes yet", and its owner can still ask an agent to write them.
   * `keepAlive` heartbeats while it works, since choosing the model can ask
   * Codex upstream.
   */
  async function startSummary(
    input: RecordingWorkInput & { versionId: string },
    keepAlive: <T>(work: () => Promise<T>) => Promise<T>,
  ): Promise<void> {
    const { observability } = await services();
    try {
      const outcome = await keepAlive(async () =>
        (options.startMeetingSummary ?? startMeetingSummary)(await services(), {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          versionId: input.versionId,
          ownerSubjectId: input.ownerSubjectId,
        }),
      );
      observability.info("meeting summary", {
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        versionId: input.versionId,
        ...(outcome.started
          ? { started: true, sessionId: outcome.sessionId, model: outcome.model }
          : { started: false, reason: outcome.reason }),
      });
    } catch (error) {
      observability.warn("meeting summary not started", {
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        versionId: input.versionId,
        ...(error instanceof Error ? { error: error.message.slice(0, 1_000) } : {}),
      });
    }
  }

  /**
   * The built-in summary of a meeting imported as text, whose transcript was
   * ready the moment it was made: the same summary, under the same settings
   * and conditions, as a recorded meeting gets once its transcript is ready.
   */
  async function summarizeImportedRecording(
    input: RecordingWorkInput & { versionId: string },
  ): Promise<void> {
    await startSummary(input, async (work) => {
      const timer = setInterval(() => heartbeat({ phase: "summarizing" }), 30_000);
      try {
        return await work();
      } finally {
        clearInterval(timer);
      }
    });
  }

  /**
   * A dictation's day is up: delete it as its owner would, unless it is
   * already gone. Only dictations; anything else is left alone.
   */
  async function expireDictation(
    input: RecordingWorkInput,
  ): Promise<{ deleted: number; purged: boolean }> {
    const { db } = await services();
    const actor = { workspaceId: input.workspaceId, subjectId: input.ownerSubjectId };
    try {
      const recording = await getRecording(db, { ...actor, recordingId: input.recordingId });
      if (recording.purpose !== "dictation") return { deleted: 0, purged: false };
      await markRecordingDeleting(db, { ...actor, recordingId: input.recordingId });
    } catch (error) {
      if (error instanceof RecordingNotFoundError) return { deleted: 0, purged: false };
      throw error;
    }
    return await deleteRecordingMedia(input);
  }

  /**
   * Archive a deleted meeting's built-in summary chats that nobody wrote in,
   * as the meeting's owner. A summary chat still waiting to run (for model
   * capacity, say) would otherwise wake to a meeting that is gone, and a
   * finished one would keep pointing at it. Returns each Archive, so the
   * workflow stops the work still running in those chats now; the archiver
   * stores them later as usual. Repeating it finds nothing new.
   */
  async function archiveDeletedMeetingSummaries(input: RecordingWorkInput): Promise<
    Array<{
      accountId: string;
      workspaceId: string;
      sessionId: string;
      subjectId: string;
      archivedAt: string;
    }>
  > {
    const { db } = await services();
    const sessionIds = await listUntouchedMeetingSummarySessions(db, {
      workspaceId: input.workspaceId,
      subjectId: input.ownerSubjectId,
      recordingId: input.recordingId,
    });
    const archived = [];
    for (const sessionId of sessionIds) {
      const scope = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId,
        subjectId: input.ownerSubjectId,
      };
      try {
        const request = await requestSessionArchive(db, scope);
        if (request) archived.push({ ...scope, archivedAt: request.archivedAt.toISOString() });
      } catch (error) {
        // A chat kept live on purpose stays; the meeting is deleted anyway.
        if (!(error instanceof SessionArchiveBlockedError)) throw error;
      }
    }
    return archived;
  }
  const { deleteRecordingMedia, recoverRecordingWorkflows, applyRecordingRetention } =
    createRecordingUpkeep({ services, heartbeat, cancellation, preparedTrackAudio });

  return {
    transcribeRecordingVersion,
    scanRecordingSpeakers,
    failRecordingTranscript,
    summarizeImportedRecording,
    archiveDeletedMeetingSummaries,
    deleteRecordingMedia,
    expireDictation,
    recoverRecordingWorkflows,
    applyRecordingRetention,
  };
}
