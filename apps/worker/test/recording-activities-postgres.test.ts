import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createRecordingTranscriptionProviderRegistry,
  RecordingTranscriptionError,
  TranscriptionBillingRefusedError,
  TranscriptionServiceError,
  type RecordingDiarizer,
  type RecordingWordAligner,
  type RecordingTranscriptionProvider,
  type RecordingTranscriptionRequest,
  type TranscriptionRequest,
  type TranscriptionService,
} from "@opengeni/core";
import { DICTATION_RETENTION_MILLISECONDS } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  chargeBillingOrigin,
  completeRecordingTranscriptVersion,
  createDb,
  createRecording,
  createRecordingTranscriptVersion,
  finalizeRecording,
  getRecording,
  getRecordingTranscriptPage,
  listRecordingPeople,
  listRecordingTranscriptVersions,
  markRecordingChunksUploaded,
  markRecordingDeleting,
  recordingSpeakerScanObjectKey,
  rememberRecordingPersonVoice,
  reserveRecordingChunks,
  setRecordingTrackPrepared,
  updateWorkspaceSettings,
  upsertOrganizationPlan,
  type DbClient,
  type CreditDebitAttribution,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  createSpeechToTextDeployment,
  createTranscriptionService,
  textModelCapabilities,
} from "@opengeni/core/transcription-service";
import { InferenceRegionRestrictedError } from "@opengeni/runtime/model-call";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { pcmWavLayout } from "../src/activities/dictation-pieces";
import { createRecordingActivities } from "../src/activities/recordings/activities";
import {
  recordingPieceRequestKey,
  recordingTranscriptBudgetMilliseconds,
} from "../src/activities/recordings/piece-transcription";
import { speakerScanDue, speakerScanMilliseconds } from "../src/activities/recordings/speaker-scan";
import { type RecordingActivityOptions } from "../src/activities/recordings";
import { RecordingSpeakersError } from "../src/activities/recording-speakers";
import type { ControlActivityServices } from "../src/activities/types";
import { ffmpegPath, gatedOpusWebm, hasFfmpeg, opusWebm } from "./recording-audio-fixtures";

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("recording-activities");
  if (shared) client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

function memoryStorage() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    objects,
    storage: {
      getObjectBytes: async (key: string) => objects.get(key) ?? null,
      putObject: async (args: { key: string; contentType: string; body: Uint8Array }) => {
        objects.set(args.key, { bytes: args.body, contentType: args.contentType });
      },
      deleteObject: async (key: string) => {
        objects.delete(key);
      },
    },
  };
}

function fakeProvider(
  transcribe: (
    request: RecordingTranscriptionRequest,
  ) => ReturnType<RecordingTranscriptionProvider["transcribe"]>,
): RecordingTranscriptionProvider {
  return {
    id: "elevenlabs",
    name: "Fake",
    funding: "workspace_key",
    models: [
      {
        model: "scribe_v2",
        name: "Scribe v2",
        usdPerHour: 0.22,
        capabilities: {
          batch: true,
          live: false,
          diarization: true,
          liveDiarization: false,
          multichannel: false,
          maxSpeakers: 32,
          wordTimestamps: true,
          languages: [],
          languageDetection: true,
          keyterms: true,
          speakerLibrary: false,
          maxDurationSeconds: 36_000,
          maxFileBytes: 3_000_000_000,
        },
      },
    ],
    transcribe: async (request) => await transcribe(request),
  };
}

async function capturedRecording(
  storage: ReturnType<typeof memoryStorage>,
  transcription: {
    providerId: string;
    model: string;
    options: Record<string, unknown>;
    creditAttribution?: CreditDebitAttribution;
  } = {
    providerId: "elevenlabs",
    model: "scribe_v2",
    options: { language: "en" },
  },
  sources: ReadonlyArray<"microphone" | "system"> = ["microphone", "system"],
  silentTracks: ReadonlyArray<number> = [],
  /** Still being recorded: its chunks are uploaded but it isn't finalized. */
  capturing = false,
) {
  const db = client!.db;
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "recording-activities",
    accountExternalId: suffix,
    accountName: "Recording activities",
    workspaceExternalSource: "recording-activities",
    workspaceExternalId: suffix,
    workspaceName: "Recording activities",
    subjectId: `subject-${suffix}`,
    subjectLabel: "Ingrid Solberg",
  });
  const grant = access.workspaceGrants[0]!;
  const actor = { workspaceId: grant.workspaceId!, subjectId: grant.subjectId };
  const recordingId = crypto.randomUUID();
  await createRecording(db, {
    ...actor,
    accountId: grant.accountId,
    recordingId,
    title: "Planning",
    visibility: "private",
    tracks: sources.map((source, trackNumber) => ({
      trackNumber,
      source,
      mimeType: "audio/webm;codecs=opus",
    })),
  });
  for (const trackNumber of sources.keys()) {
    const audio = silentTracks.includes(trackNumber)
      ? gatedOpusWebm(2, [])
      : opusWebm(2, trackNumber === 0 ? 440 : 660);
    const half = Math.ceil(audio.length / 2);
    const parts = [audio.slice(0, half), audio.slice(half)];
    const chunks = parts.map((bytes, chunkNumber) => ({
      chunkNumber,
      byteLength: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      startMilliseconds: chunkNumber * 1_000,
      // Still recording, it says it is past a minute long, enough to scan.
      durationMilliseconds: capturing && chunkNumber === 1 ? 64_000 : 1_000,
    }));
    const reserved = await reserveRecordingChunks(db, {
      ...actor,
      recordingId,
      trackNumber,
      chunks,
    });
    for (const row of reserved) {
      storage.objects.set(row.objectKey, {
        bytes: parts[row.chunkNumber]!,
        contentType: "audio/webm",
      });
    }
    await markRecordingChunksUploaded(db, {
      ...actor,
      recordingId,
      trackNumber,
      chunkNumbers: [0, 1],
    });
  }
  const versionId = crypto.randomUUID();
  const finalize = async () =>
    await finalizeRecording(db, {
      ...actor,
      recordingId,
      versionId,
      tracks: sources.map((_, trackNumber) => ({ trackNumber, chunkCount: 2 })),
      transcription,
    });
  if (!capturing) await finalize();
  return {
    finalize,
    actor,
    input: {
      accountId: grant.accountId,
      workspaceId: actor.workspaceId,
      recordingId,
      ownerSubjectId: actor.subjectId,
      versionId,
      processingOwner: versionId,
    },
  };
}

function activities(
  storage: ReturnType<typeof memoryStorage>,
  provider: RecordingTranscriptionProvider,
  apiKey: string | null = "key",
  diarizer: RecordingDiarizer | null = null,
  aligner: RecordingWordAligner | null = null,
  now?: () => number,
  startMeetingSummary?: RecordingActivityOptions["startMeetingSummary"],
  settingsOverrides: Parameters<typeof testSettings>[0] = {},
  leaseCheckMilliseconds?: number,
  extra: Partial<RecordingActivityOptions> = {},
) {
  const warnings: string[] = [];
  const services = async () =>
    ({
      db: client!.db,
      objectStorage: storage.storage,
      settings: testSettings({ voiceInputFfmpegPath: ffmpegPath, ...settingsOverrides }),
      observability: { warn: (message: string) => warnings.push(message), info: () => undefined },
      startRecordingWorkflow: null,
    }) as unknown as ControlActivityServices;
  return {
    warnings,
    activities: createRecordingActivities(services, {
      registry: createRecordingTranscriptionProviderRegistry([provider]),
      loadApiKey: async () => apiKey,
      heartbeat: () => undefined,
      cancellationSignal: () => undefined,
      diarizer: () => diarizer,
      aligner: () => aligner,
      ...(now ? { now } : {}),
      ...(startMeetingSummary ? { startMeetingSummary } : {}),
      ...(leaseCheckMilliseconds ? { leaseCheckMilliseconds } : {}),
      ...extra,
    }),
  };
}

test("a kept piece answers only the same question: model, options, piece and audio", () => {
  const asked = {
    model: "scribe_v2",
    request: { language: "en", diarize: true, maxSpeakers: undefined, keyterms: ["Vista"] },
    audioSha256: "a".repeat(64),
    startMilliseconds: 0,
    endMilliseconds: 60_000,
    whole: false,
    format: null,
  } as const;
  const key = recordingPieceRequestKey(asked);
  expect(key).toMatch(/^[0-9a-f]{64}$/u);
  expect(recordingPieceRequestKey({ ...asked })).toBe(key);
  for (const changed of [
    { ...asked, model: "scribe_v1" },
    { ...asked, request: { ...asked.request, language: "nb" } },
    { ...asked, request: { ...asked.request, keyterms: [] } },
    { ...asked, audioSha256: "b".repeat(64) },
    { ...asked, startMilliseconds: 30_000 },
    { ...asked, format: "flac" as const },
  ]) {
    expect(recordingPieceRequestKey(changed)).not.toBe(key);
  }
});

test("a transcript's time budget grows with the audio, up to twelve hours", () => {
  const minutes = (value: number) => value * 60_000;
  expect(recordingTranscriptBudgetMilliseconds(0)).toBe(minutes(30));
  // The 51-minute meeting that sat in Transcribing for hours.
  expect(recordingTranscriptBudgetMilliseconds(minutes(51))).toBe(minutes(30 + 153));
  expect(recordingTranscriptBudgetMilliseconds(minutes(600))).toBe(minutes(720));
  expect(recordingTranscriptBudgetMilliseconds(-5)).toBe(minutes(30));
});

describe.skipIf(!hasFfmpeg)("recording transcription activity", () => {
  test.each(["app", "api"] as const)(
    "queued %s subscription recordings preserve actionable refusals before provider dispatch",
    async (origin) => {
      if (!client) return;
      const storage = memoryStorage();
      const recording = await capturedRecording(
        storage,
        {
          providerId: "elevenlabs",
          model: "scribe_v2",
          options: {},
          creditAttribution: { kind: "service", billingOrigin: origin },
        },
        ["microphone"],
      );
      const plan = {
        accountId: recording.input.accountId,
        planKey: "pro",
        stripeSubscriptionId: `sub_${crypto.randomUUID()}`,
        currentPeriodStart: new Date(Date.now() - 1000),
        currentPeriodEnd: new Date(Date.now() + 3_600_000),
      };
      await upsertOrganizationPlan(client.db, { ...plan, status: "active" });
      if (origin === "app")
        await upsertOrganizationPlan(client.db, { ...plan, status: "past_due" });
      let providerCalls = 0;
      const provider = {
        ...fakeProvider(async () => {
          providerCalls++;
          throw new Error("must not dispatch");
        }),
        funding: "workspace_subscription" as const,
      };
      const { activities: run } = activities(
        storage,
        provider,
        "key",
        null,
        null,
        undefined,
        undefined,
        { billingMode: "stripe", subscriptionPlansEnabled: true, byokPlatformFeeBps: 0 },
      );
      const code = origin === "api" ? "subscription_api_unavailable" : "subscription_plan_required";
      expect(await run.transcribeRecordingVersion(recording.input)).toEqual({
        outcome: "failed",
        errorCode: code,
      });
      const versions = await listRecordingTranscriptVersions(client.db, {
        ...recording.actor,
        recordingId: recording.input.recordingId,
      });
      expect(versions.find((version) => version.id === recording.input.versionId)).toMatchObject({
        state: "failed",
        errorCode: code,
      });
      expect(providerCalls).toBe(0);
    },
  );
  test("API-origin recordings preserve funding origin through transcription and meeting notes", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(
      storage,
      {
        providerId: "elevenlabs",
        model: "scribe_v2",
        options: {},
        creditAttribution: { kind: "service", billingOrigin: "api" },
      },
      ["microphone"],
    );
    const origins: string[] = [];
    const provider = fakeProvider(async () => {
      origins.push(chargeBillingOrigin());
      return {
        languages: ["eng"],
        audioMilliseconds: 2_000,
        diarized: false,
        words: [
          {
            text: "Hello.",
            startMilliseconds: 100,
            endMilliseconds: 400,
            speaker: null,
            spaceBefore: false,
          },
        ],
      };
    });
    const { activities: run } = activities(
      storage,
      provider,
      "key",
      null,
      null,
      undefined,
      async () => {
        origins.push(chargeBillingOrigin());
        return { started: false, reason: "no_subscription" };
      },
    );
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({ outcome: "complete" });
    expect(origins).toEqual(["api", "api"]);
  });
  test("a meeting's ready transcript starts its summary once; a failure is only logged", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    const provider = fakeProvider(async () => ({
      languages: ["eng"],
      audioMilliseconds: 2_000,
      diarized: false,
      words: [
        {
          text: "Hello.",
          startMilliseconds: 100,
          endMilliseconds: 400,
          speaker: null,
          spaceBefore: false,
        },
      ],
    }));
    const started: unknown[] = [];
    const ok = activities(
      storage,
      provider,
      "key",
      null,
      null,
      undefined,
      async (_services, input) => {
        started.push(input);
        return { started: true, sessionId: crypto.randomUUID(), model: "codex/test" };
      },
    );
    expect(await ok.activities.transcribeRecordingVersion(recording.input)).toEqual({
      outcome: "complete",
    });
    expect(started).toEqual([
      {
        accountId: recording.input.accountId,
        workspaceId: recording.input.workspaceId,
        recordingId: recording.input.recordingId,
        versionId: recording.input.versionId,
        ownerSubjectId: recording.input.ownerSubjectId,
      },
    ]);
    // The same version again is already complete: no second summary.
    expect(await ok.activities.transcribeRecordingVersion(recording.input)).toEqual({
      outcome: "skipped",
    });
    expect(started).toHaveLength(1);

    const again = crypto.randomUUID();
    await createRecordingTranscriptVersion(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
      versionId: again,
      transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
    });
    const failing = activities(storage, provider, "key", null, null, undefined, async () => {
      throw new Error("no account free");
    });
    expect(
      await failing.activities.transcribeRecordingVersion({
        ...recording.input,
        versionId: again,
        processingOwner: again,
      }),
    ).toEqual({ outcome: "complete" });
    expect(failing.warnings).toContain("meeting summary not started");
  });

  test("past its time budget a transcript fails as timed_out, with no audio sent", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    let called = false;
    const provider = fakeProvider(async () => {
      called = true;
      throw new Error("never asked");
    });
    // A retry that starts a day after the meeting was asked to be transcribed.
    const later = () => Date.now() + 24 * 60 * 60_000;
    expect(
      await activities(
        storage,
        provider,
        "key",
        null,
        null,
        later,
      ).activities.transcribeRecordingVersion(recording.input),
    ).toEqual({ outcome: "failed", errorCode: "timed_out" });
    expect(called).toBe(false);
    const [version] = await listRecordingTranscriptVersions(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(version).toMatchObject({ state: "failed", errorCode: "timed_out" });
  });

  test("a newer version replaces one still being made: its worker stops and saves nothing", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    let asked!: () => void;
    const askedOnce = new Promise<void>((resolve) => {
      asked = resolve;
    });
    let aborted = false;
    let answer!: () => void;
    // It answers only when told to, long after the version was replaced.
    const provider = fakeProvider(async (request) => {
      request.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      asked();
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return {
        languages: ["en"],
        audioMilliseconds: 2_000,
        diarized: false,
        words: [
          {
            text: "Late.",
            startMilliseconds: 100,
            endMilliseconds: 400,
            speaker: null,
            spaceBefore: false,
          },
        ],
      };
    });
    const run = activities(
      storage,
      provider,
      "key",
      null,
      null,
      undefined,
      undefined,
      {},
      50,
    ).activities.transcribeRecordingVersion(recording.input);
    await askedOnce;
    const newer = crypto.randomUUID();
    const created = await createRecordingTranscriptVersion(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
      versionId: newer,
      transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
    });
    expect(created).toMatchObject({ versionNumber: 2, state: "queued" });
    expect(await run).toEqual({ outcome: "skipped" });
    // Its provider request was told to stop; a late answer changes nothing.
    expect(aborted).toBe(true);
    answer();
    const versions = await listRecordingTranscriptVersions(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(
      Object.fromEntries(versions.map((version) => [version.versionNumber, version])),
    ).toMatchObject({
      1: {
        id: recording.input.versionId,
        state: "failed",
        errorCode: "superseded",
        isCurrent: false,
      },
      2: { id: newer, state: "queued" },
    });
    // The replaced version's worker can't take it back.
    expect(
      await activities(storage, provider).activities.transcribeRecordingVersion(recording.input),
    ).toEqual({ outcome: "skipped" });
  }, 60_000);

  test("a replace while a version is being charged and saved is refused: the charged version is kept", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    const services = async () =>
      ({
        db: client!.db,
        objectStorage: storage.storage,
        settings: testSettings({ voiceInputFfmpegPath: ffmpegPath }),
        observability: { warn: () => undefined, info: () => undefined, error: () => undefined },
        startRecordingWorkflow: null,
      }) as unknown as ControlActivityServices;
    let refused: unknown;
    const run = createRecordingActivities(services, {
      registry: createRecordingTranscriptionProviderRegistry([
        fakeProvider(async () => ({
          languages: ["en"],
          audioMilliseconds: 2_000,
          diarized: false,
          words: [
            {
              text: "Kept.",
              startMilliseconds: 100,
              endMilliseconds: 400,
              speaker: null,
              spaceBefore: false,
            },
          ],
        })),
      ]),
      loadApiKey: async () => "key",
      heartbeat: () => undefined,
      cancellationSignal: () => undefined,
      diarizer: () => null,
      aligner: () => null,
      startMeetingSummary: async () => ({ started: false, reason: "test" }),
      // Someone presses "Transcribe again" once it is charged, before it is saved.
      saveTranscript: async (db, version) => {
        refused = await createRecordingTranscriptVersion(client!.db, {
          ...recording.actor,
          recordingId: recording.input.recordingId,
          versionId: crypto.randomUUID(),
          transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
        }).catch((error: unknown) => error);
        return completeRecordingTranscriptVersion(db, version);
      },
    });
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({ outcome: "complete" });
    expect(refused).toMatchObject({ name: "RecordingConflictError", code: "transcript_pending" });
    const versions = await listRecordingTranscriptVersions(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ state: "complete", isCurrent: true });
  }, 60_000);

  test("a provider still working when the budget runs out fails the version as timed_out", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    let called = false;
    let aborted = false;
    // It never answers and ignores the abort, like a stuck alignment step.
    const provider = fakeProvider(async (request) => {
      called = true;
      request.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return await new Promise<never>(() => undefined);
    });
    // A few seconds of the budget are left: enough to prepare the audio.
    const budget = recordingTranscriptBudgetMilliseconds(2_000);
    const nearlyOut = () => Date.now() + budget - 8_000;
    const started = Date.now();
    expect(
      await activities(
        storage,
        provider,
        "key",
        null,
        null,
        nearlyOut,
      ).activities.transcribeRecordingVersion(recording.input),
    ).toEqual({ outcome: "failed", errorCode: "timed_out" });
    expect(Date.now() - started).toBeLessThan(30_000);
    // On a busy machine the budget can run out before the audio is ready;
    // when the provider was asked, it was told to stop.
    if (called) expect(aborted).toBe(true);
    const [version] = await listRecordingTranscriptVersions(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(version).toMatchObject({ state: "failed", errorCode: "timed_out" });
  }, 60_000);

  test("a transcript that answers after its budget ran out is neither charged nor saved", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "elevenlabs",
      model: "scribe_v2",
      options: { language: "en", diarizer: "ours" },
    });
    const charged = { settled: 0 };
    // A deployment-funded model charged in credits answers at once; telling
    // the speakers apart ignores the abort and finishes after the budget.
    const late = fakeProvider(async () => ({
      languages: ["eng"],
      audioMilliseconds: 2_000,
      diarized: false,
      words: [
        {
          text: "Late.",
          startMilliseconds: 100,
          endMilliseconds: 400,
          speaker: null,
          spaceBefore: false,
        },
      ],
    }));
    const slow: RecordingDiarizer = {
      id: "slow",
      diarize: async (_audio, options) => {
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) resolve();
          else options.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        return {
          turns: [{ startMilliseconds: 0, endMilliseconds: 2_000, speaker: "S0" }],
          voices: [],
          voiceModel: "test-voices",
        };
      },
    };
    const funded: RecordingTranscriptionProvider = {
      ...late,
      funding: "deployment",
      models: late.models.map((model) => ({
        ...model,
        creditPricing: { microsPerMinute: 10_000 },
      })),
    };
    const budget = recordingTranscriptBudgetMilliseconds(2_000);
    const nearlyOut = () => Date.now() + budget - 6_000;
    const services = async () =>
      ({
        db: client!.db,
        objectStorage: storage.storage,
        settings: testSettings({ voiceInputFfmpegPath: ffmpegPath, usageLimitsMode: "managed" }),
        observability: { warn: () => undefined, info: () => undefined, error: () => undefined },
        startRecordingWorkflow: null,
      }) as unknown as ControlActivityServices;
    const run = createRecordingActivities(services, {
      registry: createRecordingTranscriptionProviderRegistry([funded]),
      loadApiKey: async () => "key",
      heartbeat: () => undefined,
      cancellationSignal: () => undefined,
      diarizer: () => slow,
      aligner: () => null,
      now: nearlyOut,
      billing: () => ({
        admit: async () => undefined,
        settle: async () => {
          charged.settled += 1;
          return { creditCostMicros: 1_000 };
        },
      }),
    });
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({
      outcome: "failed",
      errorCode: "timed_out",
    });
    // Give the abandoned work time to reach where it would charge and save.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(charged.settled).toBe(0);
    const [version] = await listRecordingTranscriptVersions(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(version).toMatchObject({ state: "failed", errorCode: "timed_out" });
  }, 60_000);

  test("a charged transcript whose save briefly fails past its budget is still saved", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "elevenlabs",
      model: "scribe_v2",
      options: { language: "en" },
    });
    // The version exists by now, so its budget runs out within `window` of this.
    const window = 30_000;
    const outOfTimeAt = Date.now() + window + 500;
    const answered = fakeProvider(async () => ({
      languages: ["eng"],
      audioMilliseconds: 2_000,
      diarized: false,
      words: [
        {
          text: "Saved.",
          startMilliseconds: 100,
          endMilliseconds: 400,
          speaker: null,
          spaceBefore: false,
        },
      ],
    }));
    const funded: RecordingTranscriptionProvider = {
      ...answered,
      funding: "deployment",
      models: answered.models.map((model) => ({
        ...model,
        creditPricing: { microsPerMinute: 10_000 },
      })),
    };
    const budget = recordingTranscriptBudgetMilliseconds(2_000);
    const charged = { settled: 0 };
    const warnings: string[] = [];
    const services = async () =>
      ({
        db: client!.db,
        objectStorage: storage.storage,
        settings: testSettings({ voiceInputFfmpegPath: ffmpegPath, usageLimitsMode: "managed" }),
        observability: {
          warn: (message: string) => warnings.push(message),
          info: () => undefined,
          error: () => undefined,
        },
        startRecordingWorkflow: null,
      }) as unknown as ControlActivityServices;
    let saves = 0;
    const run = createRecordingActivities(services, {
      registry: createRecordingTranscriptionProviderRegistry([funded]),
      loadApiKey: async () => "key",
      heartbeat: () => undefined,
      cancellationSignal: () => undefined,
      diarizer: () => null,
      aligner: () => null,
      now: () => Date.now() + budget - window,
      saveRetryDelaysMilliseconds: [0, 0, 0],
      startMeetingSummary: async () => ({ started: false, reason: "test" }),
      // The database drops the first two saves, the first one only once the
      // budget has run out.
      saveTranscript: async (db, version) => {
        saves += 1;
        if (saves === 1) {
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, outOfTimeAt - Date.now())),
          );
        }
        if (saves <= 2) throw new Error("connection terminated unexpectedly");
        return completeRecordingTranscriptVersion(db, version);
      },
      billing: () => ({
        admit: async () => undefined,
        settle: async () => {
          charged.settled += 1;
          return { creditCostMicros: 1_000 };
        },
      }),
    });
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({ outcome: "complete" });
    expect(saves).toBe(3);
    expect(charged.settled).toBe(1);
    expect(warnings.filter((message) => message.includes("trying again"))).toHaveLength(2);
    const [version] = await listRecordingTranscriptVersions(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(version).toMatchObject({ state: "complete", errorCode: null });
  }, 60_000);

  test("a charged transcript whose save keeps failing is left to retry, never failed", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "elevenlabs",
      model: "scribe_v2",
      options: { language: "en" },
    });
    const answered = fakeProvider(async () => ({
      languages: ["eng"],
      audioMilliseconds: 2_000,
      diarized: false,
      words: [
        {
          text: "Kept.",
          startMilliseconds: 100,
          endMilliseconds: 400,
          speaker: null,
          spaceBefore: false,
        },
      ],
    }));
    const services = async () =>
      ({
        db: client!.db,
        objectStorage: storage.storage,
        settings: testSettings({ voiceInputFfmpegPath: ffmpegPath }),
        observability: { warn: () => undefined, info: () => undefined, error: () => undefined },
        startRecordingWorkflow: null,
      }) as unknown as ControlActivityServices;
    let saves = 0;
    const run = createRecordingActivities(services, {
      registry: createRecordingTranscriptionProviderRegistry([answered]),
      loadApiKey: async () => "key",
      heartbeat: () => undefined,
      cancellationSignal: () => undefined,
      diarizer: () => null,
      aligner: () => null,
      saveRetryDelaysMilliseconds: [0, 0],
      startMeetingSummary: async () => ({ started: false, reason: "test" }),
      saveTranscript: async () => {
        saves += 1;
        throw new Error("connection terminated unexpectedly");
      },
    });
    await expect(run.transcribeRecordingVersion(recording.input)).rejects.toThrow(
      "connection terminated unexpectedly",
    );
    expect(saves).toBe(3);
    const [version] = await listRecordingTranscriptVersions(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(version?.state).not.toBe("failed");
    // Waiting for that retry, it may already be charged, so it can't be replaced.
    await expect(
      createRecordingTranscriptVersion(client.db, {
        ...recording.actor,
        recordingId: recording.input.recordingId,
        versionId: crypto.randomUUID(),
        transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
      }),
    ).rejects.toMatchObject({ name: "RecordingConflictError", code: "transcript_pending" });
  }, 60_000);

  test("prepares each track, diarizes every track and names the microphone's one voice after the person recording", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    const calls: RecordingTranscriptionRequest[] = [];
    const piecesAtCall: number[] = [];
    const provider = fakeProvider(async (request) => {
      calls.push(request);
      piecesAtCall.push(
        [...storage.objects.keys()].filter((key) => !key.includes("/prepared/")).length,
      );
      const microphone = request.audio.fileName === "track-0.flac";
      return {
        languages: ["eng"],
        audioMilliseconds: 2_000,
        diarized: !microphone,
        words: microphone
          ? [
              {
                text: "Hello",
                startMilliseconds: 100,
                endMilliseconds: 400,
                speaker: null,
                spaceBefore: false,
              },
              {
                text: "team.",
                startMilliseconds: 450,
                endMilliseconds: 800,
                speaker: null,
                spaceBefore: true,
              },
            ]
          : [
              {
                text: "Hi",
                startMilliseconds: 900,
                endMilliseconds: 1_100,
                speaker: "speaker_1",
                spaceBefore: false,
              },
              {
                text: "Yes",
                startMilliseconds: 1_300,
                endMilliseconds: 1_500,
                speaker: "speaker_0",
                spaceBefore: true,
              },
            ],
      };
    });
    const { activities: run } = activities(storage, provider);
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({ outcome: "complete" });

    expect(calls.map((call) => [call.audio.fileName, call.diarize, call.language]).sort()).toEqual([
      ["track-0.flac", true, "en"],
      ["track-1.flac", true, "en"],
    ]);
    // Each track is heard as speech PCM decoded from its uploaded pieces,
    // sent as lossless FLAC, while the pieces stay until the transcript is
    // settled; the compact kept copy is written beside it and never waited for.
    expect(calls.map((call) => call.audio.mimeType)).toEqual(["audio/flac", "audio/flac"]);
    expect(piecesAtCall.every((count) => count > 0)).toBe(true);
    const prepared = [...storage.objects.keys()].filter((key) => key.includes("/prepared/"));
    expect(prepared.sort()).toEqual([
      `workspaces/${recording.actor.workspaceId}/recordings/${recording.input.recordingId}/prepared/track-0.opus16.m4a`,
      `workspaces/${recording.actor.workspaceId}/recordings/${recording.input.recordingId}/prepared/track-1.opus16.m4a`,
    ]);
    // The kept files hold the meeting: the uploaded pieces are gone.
    expect([...storage.objects.keys()].filter((key) => !key.includes("/prepared/"))).toEqual([]);
    const stored = await getRecording(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(stored.state).toBe("ready");
    expect(stored.tracks.every((track) => track.playable)).toBe(true);
    const page = await getRecordingTranscriptPage(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(page.version.diarization).toBe("provider");
    expect(page.version.costUsd).toBeGreaterThan(0);
    expect(page.segments.map((segment) => [segment.speakerLabel, segment.text])).toEqual([
      ["track-0", "Hello team."],
      ["speaker_0", "Hi"],
      ["speaker_1", "Yes"],
    ]);
    // Beside the computer audio, the microphone is the person recording.
    const [me] = await listRecordingPeople(client.db, recording.actor);
    expect(me).toMatchObject({
      displayName: "Ingrid Solberg",
      memberSubjectId: recording.actor.subjectId,
      voice: null,
    });
    expect(page.speakers.find((speaker) => speaker.label === "track-0")).toMatchObject({
      name: "Ingrid Solberg",
      personId: me!.id,
      source: "track",
    });

    // A file kept under an older name is written again in the kept format
    // from itself, its pieces being gone, and the old file is removed.
    const prefix = `workspaces/${recording.actor.workspaceId}/recordings/${recording.input.recordingId}/prepared/`;
    const current = storage.objects.get(`${prefix}track-1.opus16.m4a`)!;
    storage.objects.delete(`${prefix}track-1.opus16.m4a`);
    storage.objects.set(`${prefix}track-1.timeline.m4a`, current);
    await setRecordingTrackPrepared(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
      trackNumber: 1,
      objectKey: `${prefix}track-1.timeline.m4a`,
      bytes: current.bytes.byteLength,
      durationMilliseconds: 2_000,
    });
    const rebuilt = crypto.randomUUID();
    await createRecordingTranscriptVersion(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
      versionId: rebuilt,
      transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
    });
    expect(
      await run.transcribeRecordingVersion({
        ...recording.input,
        versionId: rebuilt,
        processingOwner: rebuilt,
      }),
    ).toEqual({ outcome: "complete" });
    expect([...storage.objects.keys()].filter((key) => key.startsWith(prefix)).sort()).toEqual([
      `${prefix}track-0.opus16.m4a`,
      `${prefix}track-1.opus16.m4a`,
    ]);

    // A re-run reuses the prepared audio rather than rebuilding it.
    const second = crypto.randomUUID();
    await createRecordingTranscriptVersion(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
      versionId: second,
      transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
    });
    expect(
      await run.transcribeRecordingVersion({
        ...recording.input,
        versionId: second,
        processingOwner: second,
      }),
    ).toEqual({ outcome: "complete" });
    expect(calls).toHaveLength(6);
  });

  test("the computer's audio, silent through a room meeting, is never sent or billed", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, undefined, ["microphone", "system"], [1]);
    const sent: string[] = [];
    const provider = fakeProvider(async (request) => {
      sent.push(request.audio.fileName);
      return {
        languages: ["eng"],
        audioMilliseconds: 2_000,
        diarized: false,
        words: [
          {
            text: "Hello.",
            startMilliseconds: 100,
            endMilliseconds: 400,
            speaker: null,
            spaceBefore: false,
          },
        ],
      };
    });
    const { activities: run } = activities(storage, provider);
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({ outcome: "complete" });
    expect(sent).toEqual(["track-0.flac"]);
    const page = await getRecordingTranscriptPage(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(page.segments.map((segment) => [segment.trackNumber, segment.text])).toEqual([
      [0, "Hello."],
    ]);
    // The model is paid for the microphone's two seconds, not the silent track's.
    expect(page.version.costUsd).toBeGreaterThan(0);
    expect(page.version.costUsd!).toBeLessThan((0.22 * 3) / 3_600);
  });

  test("a meeting nobody is charged for still leaves one usage record of the audio the provider billed", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, undefined, ["microphone"]);
    const provider = fakeProvider(async () => ({
      languages: ["eng"],
      audioMilliseconds: 2_000,
      diarized: false,
      words: [
        {
          text: "Hello.",
          startMilliseconds: 100,
          endMilliseconds: 400,
          speaker: null,
          spaceBefore: false,
        },
      ],
    }));
    // Credit billing is off: the transcript charges nothing.
    const { activities: run } = activities(storage, provider);
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({ outcome: "complete" });
    const page = await getRecordingTranscriptPage(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    const rows = await shared!.admin<
      Array<{
        quantity: string;
        source_resource_id: string;
        initiator_context: {
          model?: string;
          statelessUsage?: {
            kind?: string;
            audioMilliseconds?: number | null;
            providerCostMicros?: number | null;
          };
        };
      }>
    >`SELECT quantity::text, source_resource_id, initiator_context FROM usage_events
      WHERE workspace_id=${recording.input.workspaceId} AND event_type='model.cost'`;
    expect(rows).toHaveLength(1);
    const [row] = rows;
    // The meeting is the caller: its recording and transcript version.
    expect(row!.source_resource_id).toBe(
      `${recording.input.recordingId}:${recording.input.versionId}`,
    );
    expect(Number(row!.quantity)).toBe(0);
    expect(row!.initiator_context.model).toBe(`${provider.id}/scribe_v2`);
    // The audio actually sent (about the fixture's two seconds), which the provider bills.
    expect(row!.initiator_context.statelessUsage!.audioMilliseconds).toBeGreaterThan(1_500);
    expect(row!.initiator_context.statelessUsage).toMatchObject({
      kind: "transcription",
      providerCostMicros: Math.round(page.version.costUsd! * 1_000_000),
    });
  });

  test("a microphone alone may be a whole room, so its speakers are told apart and nobody is assumed", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, undefined, ["microphone"]);
    const provider = fakeProvider(async () => ({
      languages: ["eng"],
      audioMilliseconds: 2_000,
      diarized: true,
      words: [
        {
          text: "Hi",
          startMilliseconds: 100,
          endMilliseconds: 400,
          speaker: "a",
          spaceBefore: false,
        },
        {
          text: "Yes",
          startMilliseconds: 900,
          endMilliseconds: 1_200,
          speaker: "b",
          spaceBefore: true,
        },
      ],
    }));
    const { activities: run } = activities(storage, provider);
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({ outcome: "complete" });
    const page = await getRecordingTranscriptPage(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(page.speakers.map((speaker) => [speaker.label, speaker.name, speaker.source])).toEqual([
      ["speaker_0", "Speaker 1", null],
      ["speaker_1", "Speaker 2", null],
    ]);
    expect(await listRecordingPeople(client.db, recording.actor)).toEqual([]);
  });

  test("a meeting still being recorded has its speakers scanned ahead, and its transcript reuses the scan", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(
      storage,
      {
        providerId: "elevenlabs",
        model: "scribe_v2",
        options: { language: "en", diarizer: "ours" },
      },
      ["microphone"],
      [],
      true,
    );
    const scanKey = recordingSpeakerScanObjectKey({
      workspaceId: recording.input.workspaceId,
      recordingId: recording.input.recordingId,
      trackNumber: 0,
    });
    /** A scan's bytes: its header says how far it reached, at 16 kHz. */
    const scanReaching = (milliseconds: number) => {
      const bytes = new Uint8Array(40);
      new DataView(bytes.buffer).setBigUint64(16, BigInt(milliseconds * 16), true);
      return bytes;
    };
    const scans: Array<{ fileName: string; cache: Uint8Array | null }> = [];
    const scanFiles: Array<{ path: string; wav: boolean }> = [];
    const caches: Array<Uint8Array | null> = [];
    const ours: RecordingDiarizer = {
      id: "test",
      scan: async (audio, options) => {
        scans.push({ fileName: audio.fileName, cache: options.cache ?? null });
        if ("path" in audio) {
          const header = new Uint8Array(await readFile(audio.path)).subarray(0, 4_096);
          scanFiles.push({ path: audio.path, wav: pcmWavLayout(header)?.sampleRate === 16_000 });
        }
        return scanReaching(64_000);
      },
      diarize: async (_audio, options) => {
        caches.push(options.cache ?? null);
        return {
          turns: [{ startMilliseconds: 0, endMilliseconds: 1_500, speaker: "S0" }],
          voices: [],
          voiceModel: "test-voices",
        };
      },
    };
    const provider = fakeProvider(async () => ({
      languages: ["eng"],
      audioMilliseconds: 2_000,
      diarized: false,
      words: [
        {
          text: "Hello.",
          startMilliseconds: 100,
          endMilliseconds: 400,
          speaker: null,
          spaceBefore: false,
        },
      ],
    }));
    const { activities: run } = activities(storage, provider, "key", ours);
    const work = {
      accountId: recording.input.accountId,
      workspaceId: recording.input.workspaceId,
      recordingId: recording.input.recordingId,
      ownerSubjectId: recording.input.ownerSubjectId,
    };

    expect(await run.scanRecordingSpeakers(work)).toEqual({ again: true });
    expect(scans).toEqual([{ fileName: "track-0.wav", cache: null }]);
    // The scan hears the track from a file of speech PCM, removed after it.
    expect(scanFiles).toHaveLength(1);
    expect(scanFiles[0]!.wav).toBe(true);
    expect(existsSync(scanFiles[0]!.path)).toBe(false);
    expect(speakerScanMilliseconds(storage.objects.get(scanKey)!.bytes)).toBe(64_000);
    // Nothing new since: no scan.
    expect(await run.scanRecordingSpeakers(work)).toEqual({ again: true });
    expect(scans).toHaveLength(1);

    await recording.finalize();
    expect(await run.scanRecordingSpeakers(work)).toEqual({ again: false });
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({ outcome: "complete" });
    expect(caches).toEqual([scanReaching(64_000)]);
    // Used, it is gone: voice features aren't kept beside the audio.
    expect(storage.objects.has(scanKey)).toBe(false);
  });

  /** A meeting being recorded with our diarizer, its scan's key and its activities' input. */
  async function scannedMeeting(storage: ReturnType<typeof memoryStorage>) {
    const recording = await capturedRecording(
      storage,
      {
        providerId: "elevenlabs",
        model: "scribe_v2",
        options: { language: "en", diarizer: "ours" },
      },
      ["microphone"],
      [],
      true,
    );
    const scanKey = recordingSpeakerScanObjectKey({
      workspaceId: recording.input.workspaceId,
      recordingId: recording.input.recordingId,
      trackNumber: 0,
    });
    const work = {
      accountId: recording.input.accountId,
      workspaceId: recording.input.workspaceId,
      recordingId: recording.input.recordingId,
      ownerSubjectId: recording.input.ownerSubjectId,
    };
    const provider = fakeProvider(async () => ({
      languages: ["eng"],
      audioMilliseconds: 2_000,
      diarized: false,
      words: [],
    }));
    return { recording, scanKey, work, provider };
  }

  test("a meeting that ends while its speakers are scanned stops the scan, which keeps nothing", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const { recording, scanKey, work, provider } = await scannedMeeting(storage);
    let stopped = false;
    const ours: RecordingDiarizer = {
      id: "test",
      scan: async (_audio, options) => {
        await recording.finalize();
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        stopped = true;
        throw new Error("speaker detection was stopped");
      },
      diarize: async () => ({ turns: [], voices: [], voiceModel: "test-voices" }),
    };
    const { activities: run } = activities(
      storage,
      provider,
      "key",
      ours,
      null,
      undefined,
      undefined,
      {},
      undefined,
      { speakerScanStateCheckMilliseconds: 20 },
    );
    expect(await run.scanRecordingSpeakers(work)).toEqual({ again: false });
    expect(stopped).toBe(true);
    expect(storage.objects.has(scanKey)).toBe(false);
  });

  test("a scan that finishes after its meeting ended doesn't keep voice features", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const { recording, scanKey, work, provider } = await scannedMeeting(storage);
    const ours: RecordingDiarizer = {
      id: "test",
      // Ends between two checks: the scan finishes and is written, and only then is the end seen.
      scan: async () => {
        await recording.finalize();
        return new Uint8Array(40);
      },
      diarize: async () => ({ turns: [], voices: [], voiceModel: "test-voices" }),
    };
    const { activities: run } = activities(
      storage,
      provider,
      "key",
      ours,
      null,
      undefined,
      undefined,
      {},
      undefined,
      { speakerScanStateCheckMilliseconds: 60_000 },
    );
    expect(await run.scanRecordingSpeakers(work)).toEqual({ again: false });
    expect(storage.objects.has(scanKey)).toBe(false);
  });

  test("a meeting whose transcript fails keeps no speaker scan", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const { recording, scanKey, provider } = await scannedMeeting(storage);
    storage.objects.set(scanKey, {
      bytes: new Uint8Array(40),
      contentType: "application/octet-stream",
    });
    await recording.finalize();
    const ours: RecordingDiarizer = {
      id: "test",
      diarize: async () => ({ turns: [], voices: [], voiceModel: "test-voices" }),
    };
    // No key for the model: the version fails at once.
    const { activities: run } = activities(storage, provider, null, ours);
    expect(await run.transcribeRecordingVersion(recording.input)).toMatchObject({
      outcome: "failed",
    });
    expect(storage.objects.has(scanKey)).toBe(false);

    // Retries that run out fail it the same way.
    storage.objects.set(scanKey, {
      bytes: new Uint8Array(40),
      contentType: "application/octet-stream",
    });
    await run.failRecordingTranscript({ ...recording.input, errorCode: "provider_unavailable" });
    expect(storage.objects.has(scanKey)).toBe(false);
  });

  test("a speaker scan is due after a minute of new audio, or a tenth of a long meeting's", () => {
    const minutes = (value: number) => value * 60_000;
    expect(speakerScanDue({ audioMilliseconds: minutes(0.9), scannedMilliseconds: 0 })).toBe(false);
    expect(speakerScanDue({ audioMilliseconds: minutes(1), scannedMilliseconds: 0 })).toBe(true);
    expect(
      speakerScanDue({ audioMilliseconds: minutes(21), scannedMilliseconds: minutes(20) }),
    ).toBe(false);
    expect(
      speakerScanDue({ audioMilliseconds: minutes(22), scannedMilliseconds: minutes(20) }),
    ).toBe(true);
    // Never more than five minutes behind, however long the meeting.
    expect(
      speakerScanDue({ audioMilliseconds: minutes(185), scannedMilliseconds: minutes(180) }),
    ).toBe(true);
    expect(speakerScanMilliseconds(new Uint8Array(8))).toBe(0);
  });

  test("our diarizer names the speakers when asked, and the model's stay if it fails", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    const word = (text: string, start: number, speaker: string | null) => ({
      text,
      startMilliseconds: start,
      endMilliseconds: start + 200,
      speaker,
      spaceBefore: true,
    });
    const provider = fakeProvider(async (request) => ({
      languages: ["eng"],
      audioMilliseconds: 2_000,
      diarized: request.diarize,
      words:
        request.audio.fileName === "track-0.flac"
          ? [word("Hello", 100, null)]
          : [word("Hi", 900, "speaker_0"), word("Yes", 1_300, "speaker_0")],
    }));
    const diarized: string[] = [];
    /** The track files our diarizer was given, and whether each held speech PCM then. */
    const files: Array<{ path: string; wav: boolean }> = [];
    const ours: RecordingDiarizer = {
      id: "test",
      diarize: async (audio) => {
        diarized.push(audio.fileName);
        if ("path" in audio) {
          const header = new Uint8Array(await readFile(audio.path)).subarray(0, 4_096);
          files.push({ path: audio.path, wav: pcmWavLayout(header)?.sampleRate === 16_000 });
        }
        return {
          turns: [
            { startMilliseconds: 800, endMilliseconds: 1_200, speaker: "S0" },
            { startMilliseconds: 1_250, endMilliseconds: 1_600, speaker: "S1" },
          ],
          voices: [
            { speaker: "S1", speechMilliseconds: 5_000, embedding: [0, 1, 0] },
            { speaker: "S0", speechMilliseconds: 6_000, embedding: [1, 0, 0] },
          ],
          voiceModel: "test-voices",
        };
      },
    };
    const version = async (diarizer: "ours") => {
      const versionId = crypto.randomUUID();
      await createRecordingTranscriptVersion(client!.db, {
        ...recording.actor,
        recordingId: recording.input.recordingId,
        versionId,
        transcription: { providerId: "elevenlabs", model: "scribe_v2", options: { diarizer } },
      });
      return { ...recording.input, versionId, processingOwner: versionId };
    };
    const page = async (versionId: string) =>
      await getRecordingTranscriptPage(client!.db, {
        ...recording.actor,
        recordingId: recording.input.recordingId,
        versionId,
      });

    // `auto` (the default) with a model that diarizes leaves ours unused.
    await activities(storage, provider, "key", ours).activities.transcribeRecordingVersion(
      recording.input,
    );
    expect(diarized).toEqual([]);
    expect((await page(recording.input.versionId)).version.diarization).toBe("provider");

    // Asked for ours: every track goes through it, the microphone too.
    const first = await version("ours");
    expect(
      await activities(storage, provider, "key", ours).activities.transcribeRecordingVersion(first),
    ).toEqual({ outcome: "complete" });
    expect(diarized.sort()).toEqual(["track-0.wav", "track-1.wav"]);
    // Each track is handed over as a file of speech PCM, never held in memory,
    // and the files are gone once the attempt ends.
    expect(files).toHaveLength(2);
    expect(files.every((file) => file.wav)).toBe(true);
    expect(files.some((file) => existsSync(file.path))).toBe(false);
    const mine = await page(first.versionId);
    expect(mine.version.diarization).toBe("ours");
    expect(mine.segments.map((segment) => [segment.speakerLabel, segment.text])).toEqual([
      ["track-0", "Hello"],
      ["speaker_0", "Hi"],
      ["speaker_1", "Yes"],
    ]);

    // Ours failing falls back to the model's own speakers.
    const broken: RecordingDiarizer = {
      id: "broken",
      diarize: async () => {
        throw new Error("no models");
      },
    };
    const third = await version("ours");
    const run = activities(storage, provider, "key", broken);
    const stored = async (versionId: string) =>
      await shared!.admin<{ label: string; channel: string; model: string }[]>`
        select speaker_label as label, channel, model from recording_speaker_voices
        where version_id = ${versionId} order by speaker_label`;
    // Voices are kept only while the workspace recognizes them.
    expect(await stored(first.versionId)).toEqual([]);
    expect(await run.activities.transcribeRecordingVersion(third)).toEqual({ outcome: "complete" });
    expect(run.warnings).toContain("our diarizer failed; using the model's speakers");
    const fallback = await page(third.versionId);
    expect(fallback.version.diarization).toBe("provider");
    expect(fallback.segments.map((segment) => segment.speakerLabel)).toEqual([
      "track-0",
      "speaker_0",
    ]);

    // Recognizing voices uses ours even on `auto`, and keeps each speaker's
    // voice under the label it has in the transcript.
    await updateWorkspaceSettings(client.db, recording.actor.workspaceId, {
      recordings: { voiceprints: true },
    });
    const fourth = crypto.randomUUID();
    await createRecordingTranscriptVersion(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
      versionId: fourth,
      transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
    });
    diarized.length = 0;
    expect(
      await activities(storage, provider, "key", ours).activities.transcribeRecordingVersion({
        ...recording.input,
        versionId: fourth,
        processingOwner: fourth,
      }),
    ).toEqual({ outcome: "complete" });
    expect(diarized.sort()).toEqual(["track-0.wav", "track-1.wav"]);
    expect(await stored(fourth)).toEqual([
      { label: "speaker_0", channel: "call", model: "test-voices" },
      { label: "speaker_1", channel: "call", model: "test-voices" },
      { label: "track-0", channel: "microphone", model: "test-voices" },
    ]);
  });

  test("the person recording is found among the voices on their own microphone", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "elevenlabs",
      model: "scribe_v2",
      options: { diarizer: "ours" },
    });
    const word = (text: string, start: number, end: number) => ({
      text,
      startMilliseconds: start,
      endMilliseconds: end,
      speaker: null,
      spaceBefore: true,
    });
    const provider = fakeProvider(async (request) => ({
      languages: ["nor"],
      audioMilliseconds: 2_000,
      diarized: false,
      words:
        request.audio.fileName === "track-0.flac"
          ? [word("Hei.", 100, 300), word("Velkommen", 600, 1_100), word("hit.", 1_150, 1_500)]
          : [word("Hallo.", 1_600, 1_900)],
    }));
    // Someone in the room says a word; the person recording says the most.
    const ours: RecordingDiarizer = {
      id: "test",
      diarize: async (audio) =>
        audio.fileName === "track-0.wav"
          ? {
              turns: [
                { startMilliseconds: 0, endMilliseconds: 400, speaker: "A" },
                { startMilliseconds: 500, endMilliseconds: 1_600, speaker: "B" },
              ],
              voices: [
                { speaker: "A", speechMilliseconds: 5_000, embedding: [1, 0, 0] },
                { speaker: "B", speechMilliseconds: 6_000, embedding: [0, 1, 0] },
              ],
              voiceModel: "test-voices",
            }
          : {
              turns: [{ startMilliseconds: 1_500, endMilliseconds: 2_000, speaker: "A" }],
              voices: [{ speaker: "A", speechMilliseconds: 5_000, embedding: [0, 0, 1] }],
              voiceModel: "test-voices",
            },
    };
    const run = activities(storage, provider, "key", ours).activities;
    const transcript = async (versionId: string) => {
      const page = await getRecordingTranscriptPage(client!.db, {
        ...recording.actor,
        recordingId: recording.input.recordingId,
        versionId,
      });
      return page.segments.map((segment) => [
        segment.speakerLabel,
        page.speakers.find((speaker) => speaker.label === segment.speakerLabel)?.name,
        segment.text,
      ]);
    };

    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({ outcome: "complete" });
    expect(await transcript(recording.input.versionId)).toEqual([
      ["speaker_0", "Speaker 1", "Hei."],
      ["track-0", "Ingrid Solberg", "Velkommen hit."],
      ["speaker_1", "Speaker 2", "Hallo."],
    ]);

    // With voice recognition on, their remembered voice picks theirs, even
    // when someone else on the microphone spoke more.
    await updateWorkspaceSettings(client.db, recording.actor.workspaceId, {
      recordings: { voiceprints: true },
    });
    const [me] = await listRecordingPeople(client.db, recording.actor);
    await rememberRecordingPersonVoice(client.db, {
      ...recording.actor,
      personId: me!.id,
      consent: "self",
    });
    await shared!.admin`
      insert into recording_voiceprints
        (account_id, workspace_id, person_id, channel, model, embedding, speech_milliseconds, sample_count)
      values (${recording.input.accountId}, ${recording.actor.workspaceId}, ${me!.id},
        'microphone', 'test-voices', '{0.9,0.1,0}'::real[], 60000, 3)`;
    const second = crypto.randomUUID();
    await createRecordingTranscriptVersion(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
      versionId: second,
      transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
    });
    expect(
      await run.transcribeRecordingVersion({
        ...recording.input,
        versionId: second,
        processingOwner: second,
      }),
    ).toEqual({ outcome: "complete" });
    expect(await transcript(second)).toEqual([
      ["track-0", "Ingrid Solberg", "Hei."],
      ["speaker_0", "Speaker 1", "Velkommen hit."],
      ["speaker_1", "Speaker 2", "Hallo."],
    ]);
  });

  test("the call heard from the speakers doesn't become someone on the microphone", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "elevenlabs",
      model: "scribe_v2",
      options: { diarizer: "ours" },
    });
    await updateWorkspaceSettings(client.db, recording.actor.workspaceId, {
      recordings: { voiceprints: true },
    });
    const word = (text: string, start: number, end: number) => ({
      text,
      startMilliseconds: start,
      endMilliseconds: end,
      speaker: null,
      spaceBefore: true,
    });
    // No headphones: the microphone hears the call a little late, and one
    // misheard word of it ("gave") matches nothing in computer audio.
    const provider = fakeProvider(async (request) => ({
      languages: ["nor"],
      audioMilliseconds: 4_000,
      diarized: false,
      words:
        request.audio.fileName === "track-0.flac"
          ? [
              word("Takk.", 100, 400),
              word("vi", 1_100, 1_600),
              word("kommer", 1_600, 2_100),
              word("på", 2_100, 2_600),
              word("mandag", 2_600, 3_100),
              word("gave", 3_200, 3_600),
            ]
          : [
              word("Vi", 1_000, 1_500),
              word("kommer", 1_500, 2_000),
              word("på", 2_000, 2_500),
              word("mandag.", 2_500, 3_000),
            ],
    }));
    // Our diarizer hears the speakers' sound as a voice of its own on the
    // microphone; what the echo left of it outlasts the person recording.
    const heard: string[] = [];
    const ours: RecordingDiarizer = {
      id: "test",
      diarize: async (audio) => {
        heard.push(audio.fileName);
        return audio.fileName === "track-0.wav"
          ? {
              turns: [
                { startMilliseconds: 0, endMilliseconds: 500, speaker: "A" },
                { startMilliseconds: 1_000, endMilliseconds: 3_700, speaker: "E" },
              ],
              voices: [
                { speaker: "A", speechMilliseconds: 5_000, embedding: [1, 0, 0] },
                { speaker: "E", speechMilliseconds: 6_000, embedding: [0, 1, 0] },
              ],
              voiceModel: "test-voices",
            }
          : {
              turns: [{ startMilliseconds: 900, endMilliseconds: 3_100, speaker: "S" }],
              voices: [{ speaker: "S", speechMilliseconds: 6_000, embedding: [0, 0.9, 0.1] }],
              voiceModel: "test-voices",
            };
      },
    };
    expect(
      await activities(storage, provider, "key", ours).activities.transcribeRecordingVersion(
        recording.input,
      ),
    ).toEqual({ outcome: "complete" });
    // Both tracks are told apart on their own.
    expect(heard.toSorted()).toEqual(["track-0.wav", "track-1.wav"]);
    const page = await getRecordingTranscriptPage(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
      versionId: recording.input.versionId,
    });
    expect(
      page.segments.map((segment) => [
        segment.speakerLabel,
        page.speakers.find((speaker) => speaker.label === segment.speakerLabel)?.name,
        segment.text,
      ]),
    ).toEqual([
      ["track-0", "Ingrid Solberg", "Takk."],
      ["speaker_0", "Speaker 1", "Vi kommer på mandag."],
    ]);
    // The echo keeps no voice of its own to suggest or learn from.
    expect(
      await shared!.admin<{ label: string; channel: string }[]>`
        select speaker_label as label, channel from recording_speaker_voices
        where version_id = ${recording.input.versionId} order by speaker_label`,
    ).toEqual([
      { label: "speaker_0", channel: "call" },
      { label: "track-0", channel: "microphone" },
    ]);
  });

  test("a missing key fails the version; a provider outage is retried", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    const outage = fakeProvider(async () => {
      throw new RecordingTranscriptionError("down", "unavailable", true);
    });
    await expect(
      activities(storage, outage).activities.transcribeRecordingVersion(recording.input),
    ).rejects.toMatchObject({ type: "provider_unavailable" });
    // The same workflow takes its lease back on the next attempt.
    expect(
      await activities(storage, outage, null).activities.transcribeRecordingVersion(
        recording.input,
      ),
    ).toEqual({ outcome: "failed", errorCode: "missing_provider_key" });
    const [version] = await listRecordingTranscriptVersions(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(version).toMatchObject({ state: "failed", errorCode: "missing_provider_key" });
  });

  test("a worker stopping mid-transcript is retried, never failed", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "elevenlabs",
      model: "scribe_v2",
      options: { language: "en", diarizer: "ours" },
    });
    const provider = fakeProvider(async () => ({
      languages: ["eng"],
      audioMilliseconds: 1_000,
      diarized: false,
      words: [],
    }));
    // The speaker models killed with the worker: our speakers aren't
    // quietly dropped for the model's, the attempt is run again.
    const killed: RecordingDiarizer = {
      id: "test-cpu",
      diarize: async () => {
        throw new RecordingSpeakersError("speaker detection was stopped", true);
      },
    };
    await expect(
      activities(storage, provider, "key", killed).activities.transcribeRecordingVersion(
        recording.input,
      ),
    ).rejects.toMatchObject({ type: "interrupted", nonRetryable: false });
    // Temporal cancelled the attempt for the worker's shutdown: whatever that
    // broke (here the provider call), it is an interruption.
    const stopping = new AbortController();
    stopping.abort(new Error("WORKER_SHUTDOWN"));
    const services = async () =>
      ({
        db: client!.db,
        objectStorage: storage.storage,
        settings: testSettings({ voiceInputFfmpegPath: ffmpegPath }),
        observability: { warn: () => undefined, info: () => undefined },
        startRecordingWorkflow: null,
      }) as unknown as ControlActivityServices;
    const cancelled = createRecordingActivities(services, {
      registry: createRecordingTranscriptionProviderRegistry([
        fakeProvider(async () => {
          throw new RecordingTranscriptionError("aborted", "invalid_audio", false);
        }),
      ]),
      loadApiKey: async () => "key",
      heartbeat: () => undefined,
      cancellationSignal: () => stopping.signal,
      diarizer: () => null,
      aligner: () => null,
    });
    // Another meeting: the first attempt above already kept both tracks' answers.
    const other = await capturedRecording(storage);
    await expect(cancelled.transcribeRecordingVersion(other.input)).rejects.toMatchObject({
      type: "interrupted",
    });
    for (const meeting of [recording, other]) {
      const versions = await listRecordingTranscriptVersions(client.db, {
        ...meeting.actor,
        recordingId: meeting.input.recordingId,
      });
      expect(versions.map((version) => version.state)).not.toContain("failed");
    }
  });

  test("a meeting that arrives while the worker fetches its speaker models waits for them and keeps our speakers", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "elevenlabs",
      model: "scribe_v2",
      options: { language: "en", diarizer: "ours" },
    });
    const provider = fakeProvider(async () => ({
      languages: ["eng"],
      audioMilliseconds: 2_000,
      diarized: false,
      words: [
        {
          text: "Hello",
          startMilliseconds: 900,
          endMilliseconds: 1_100,
          speaker: null,
          spaceBefore: false,
        },
      ],
    }));
    const ours: RecordingDiarizer = {
      id: "test",
      diarize: async () => ({
        turns: [{ startMilliseconds: 800, endMilliseconds: 1_200, speaker: "S0" }],
        voices: [],
        voiceModel: "test-voices",
      }),
    };
    // The control worker's fetch is under way: no models, so no diarizer yet.
    let fetching = true;
    let answer: "timeout" | "stopped" | "ready" = "timeout";
    const waits: number[] = [];
    const extra: Partial<RecordingActivityOptions> = {
      diarizer: () => (fetching ? null : ours),
      speakerModels: {
        pending: () => fetching,
        wait: async (signal, timeoutMs) => {
          expect(signal.aborted).toBe(false);
          waits.push(timeoutMs);
          if (answer === "ready") fetching = false;
          return answer;
        },
      },
      speakerModelsWaitMilliseconds: 1_234,
    };
    const run = () =>
      activities(
        storage,
        provider,
        "key",
        null,
        null,
        undefined,
        undefined,
        {},
        undefined,
        extra,
      ).activities.transcribeRecordingVersion(recording.input);
    const versionState = async () =>
      (
        await listRecordingTranscriptVersions(client!.db, {
          ...recording.actor,
          recordingId: recording.input.recordingId,
        })
      ).find((version) => version.id === recording.input.versionId)?.state;

    // Still fetching past the wait: Temporal retries it, perhaps elsewhere.
    await expect(run()).rejects.toMatchObject({
      type: "speaker_models_unavailable",
      nonRetryable: false,
    });
    expect(waits).toEqual([1_234]);
    expect(await versionState()).not.toBe("failed");
    // The worker stopped fetching (it is shutting down): an interruption.
    answer = "stopped";
    await expect(run()).rejects.toMatchObject({ type: "interrupted", nonRetryable: false });
    expect(await versionState()).not.toBe("failed");
    // The models arrive while it waits: it goes on with our speakers.
    answer = "ready";
    expect(await run()).toEqual({ outcome: "complete" });
    expect(waits).toHaveLength(3);
    const page = await getRecordingTranscriptPage(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
      versionId: recording.input.versionId,
    });
    expect(page.version.diarization).toBe("ours");
  });

  test("a speaker scan keeps asking while the worker fetches its speaker models", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(
      storage,
      {
        providerId: "elevenlabs",
        model: "scribe_v2",
        options: { language: "en", diarizer: "ours" },
      },
      ["microphone"],
      [],
      true,
    );
    const work = {
      accountId: recording.input.accountId,
      workspaceId: recording.input.workspaceId,
      recordingId: recording.input.recordingId,
      ownerSubjectId: recording.input.ownerSubjectId,
    };
    const scanner = (pending: boolean) =>
      activities(
        storage,
        fakeProvider(async () => {
          throw new Error("not transcribed here");
        }),
        "key",
        null,
        null,
        undefined,
        undefined,
        {},
        undefined,
        {
          speakerModels: {
            pending: () => pending,
            wait: async () => "ready",
          },
        },
      ).activities;
    // No models yet, but they are on their way: scan again later.
    expect(await scanner(true).scanRecordingSpeakers(work)).toEqual({ again: true });
    // Without models and without a fetch, there is nothing to scan with.
    expect(await scanner(false).scanRecordingSpeakers(work)).toEqual({ again: false });
    // Once the meeting ends, scanning stops even while the fetch goes on.
    await recording.finalize();
    expect(await scanner(true).scanRecordingSpeakers(work)).toEqual({ again: false });
  });

  test("a meeting that never uses our speaker models doesn't wait for them", async () => {
    if (!client) return;
    const storage = memoryStorage();
    // The model tells speakers apart and times its words; voiceprints are off.
    const recording = await capturedRecording(storage, {
      providerId: "elevenlabs",
      model: "scribe_v2",
      options: { language: "en" },
    });
    let waited = 0;
    const result = await activities(
      storage,
      fakeProvider(async () => ({
        languages: ["eng"],
        audioMilliseconds: 2_000,
        diarized: true,
        words: [
          {
            text: "Hello",
            startMilliseconds: 900,
            endMilliseconds: 1_100,
            speaker: "speaker_0",
            spaceBefore: false,
          },
        ],
      })),
      "key",
      null,
      null,
      undefined,
      undefined,
      {},
      undefined,
      {
        // A fetch that never ends, as on a cluster that can't reach the registry.
        speakerModels: {
          pending: () => true,
          wait: async () => {
            waited += 1;
            return "timeout";
          },
        },
      },
    ).activities.transcribeRecordingVersion(recording.input);
    expect(result).toEqual({ outcome: "complete" });
    expect(waited).toBe(0);
  });

  test("a meeting near the end of its time budget fails as speaker_models_unavailable, not timed_out", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "elevenlabs",
      model: "scribe_v2",
      options: { language: "en", diarizer: "ours" },
    });
    const versions = await listRecordingTranscriptVersions(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    const createdAt = Date.parse(
      versions.find((version) => version.id === recording.input.versionId)!.createdAt,
    );
    // Ten minutes of the half-hour budget left: too little for another retry.
    const now = () => createdAt + 20 * 60_000;
    const waits: number[] = [];
    await expect(
      activities(
        storage,
        fakeProvider(async () => {
          throw new Error("never sent");
        }),
        "key",
        null,
        null,
        now,
        undefined,
        {},
        undefined,
        {
          speakerModels: {
            pending: () => true,
            wait: async (_signal, timeoutMs) => {
              waits.push(timeoutMs);
              return "timeout";
            },
          },
        },
      ).activities.transcribeRecordingVersion(recording.input),
    ).resolves.toEqual({ outcome: "failed", errorCode: "speaker_models_unavailable" });
    // It waited only until a minute before the budget (half an hour plus
    // three times the audio's seconds) ends, short of the usual ten minutes.
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(9 * 60_000);
    expect(waits[0]).toBeLessThan(10 * 60_000);
    const failed = (
      await listRecordingTranscriptVersions(client.db, {
        ...recording.actor,
        recordingId: recording.input.recordingId,
      })
    ).find((version) => version.id === recording.input.versionId)!;
    expect(failed.state).toBe("failed");
    expect(failed.errorCode).toBe("speaker_models_unavailable");
  });

  test("a retry asks the provider afresh, under a request identity no attempt used", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    // Like a subscription provider: one request identity is sent at most once.
    const sent = new Set<string>();
    let lost = true;
    const provider = fakeProvider(async (request) => {
      const identity = request.scope!.requestId;
      if (sent.has(identity)) {
        throw new RecordingTranscriptionError("already sent", "network", true);
      }
      sent.add(identity);
      // The first attempt's worker goes away mid-meeting.
      if (lost) throw new RecordingTranscriptionError("lost", "network", true);
      return {
        languages: ["eng"],
        audioMilliseconds: 2_000,
        diarized: false,
        words: [
          {
            text: "Again.",
            startMilliseconds: 100,
            endMilliseconds: 400,
            speaker: null,
            spaceBefore: false,
          },
        ],
      };
    });
    await expect(
      activities(storage, provider).activities.transcribeRecordingVersion(recording.input),
    ).rejects.toMatchObject({ type: "provider_network" });
    lost = false;
    expect(
      await activities(storage, provider).activities.transcribeRecordingVersion(recording.input),
    ).toEqual({ outcome: "complete" });
    // The tracks are asked side by side, both again on the retry.
    expect([...sent].sort()).toEqual([
      `${recording.input.versionId}:a1:0`,
      `${recording.input.versionId}:a1:1`,
      `${recording.input.versionId}:a2:0`,
      `${recording.input.versionId}:a2:1`,
    ]);
  });

  test("a provider that keeps timing out fails the version at once instead of being retried for hours", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    let asked = 0;
    const provider = fakeProvider(async () => {
      asked += 1;
      throw new RecordingTranscriptionError("Fake took too long", "timeout", true);
    });
    expect(
      await activities(storage, provider).activities.transcribeRecordingVersion(recording.input),
    ).toEqual({ outcome: "failed", errorCode: "provider_timeout" });
    expect(asked).toBeGreaterThan(0);
    const [version] = await listRecordingTranscriptVersions(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(version).toMatchObject({ state: "failed", errorCode: "provider_timeout" });
  });

  test("a retry reuses each track an earlier attempt was already answered for, and pays once", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    const sent: string[] = [];
    let lost = true;
    const provider = fakeProvider(async (request) => {
      const identity = request.scope!.requestId;
      sent.push(identity);
      // The worker goes away after the first track came back.
      if (lost && identity.endsWith(":1")) {
        throw new RecordingTranscriptionError("lost", "network", true);
      }
      return {
        languages: ["eng"],
        audioMilliseconds: 2_000,
        diarized: false,
        words: [
          {
            text: identity.endsWith(":0") ? "First." : "Second.",
            startMilliseconds: 100,
            endMilliseconds: 400,
            speaker: null,
            spaceBefore: false,
          },
        ],
      };
    });
    const first = activities(storage, provider);
    await expect(
      first.activities.transcribeRecordingVersion(recording.input),
    ).rejects.toMatchObject({
      type: "provider_network",
    });
    // The failed request is logged with what the provider said, nothing else.
    expect(first.warnings).toEqual(["Transcription provider request failed"]);
    lost = false;
    expect(
      await activities(storage, provider).activities.transcribeRecordingVersion(recording.input),
    ).toEqual({ outcome: "complete" });
    // The first track was heard once; only the lost one is asked again.
    expect(sent.sort()).toEqual([
      `${recording.input.versionId}:a1:0`,
      `${recording.input.versionId}:a1:1`,
      `${recording.input.versionId}:a2:1`,
    ]);
    const page = await getRecordingTranscriptPage(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(page.segments.map((segment) => segment.text).sort()).toEqual(["First.", "Second."]);
    // A finished version keeps nothing for retries.
    const kept = await client.db.execute(
      sql`SELECT count(*)::int AS kept FROM recording_transcript_piece_results WHERE version_id = ${recording.input.versionId}`,
    );
    expect(kept).toEqual([{ kept: 0 }]);
  });

  test("a meeting can't use a model that returns only text, and sends it no audio", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "codex-subscription",
      model: "chatgpt-dictation",
      options: {},
    });
    let heard = 0;
    const subscription: RecordingTranscriptionProvider = {
      id: "codex-subscription",
      name: "ChatGPT subscription",
      funding: "workspace_subscription",
      available: () => true,
      models: [
        {
          model: "chatgpt-dictation",
          name: "ChatGPT dictation",
          usdPerHour: 0,
          capabilities: textModelCapabilities({ maxDurationSeconds: 600, maxFileBytes: null }),
        },
      ],
      transcribe: async () => {
        heard += 1;
        return { languages: [], audioMilliseconds: null, diarized: false, words: [], text: "" };
      },
    };
    const run = activities(storage, subscription, null).activities;
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({
      outcome: "failed",
      errorCode: "model_unavailable",
    });
    expect(heard).toBe(0);
  });

  test("our aligner times a text-only model's words, and our diarizer names their speakers", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "codex-subscription",
      model: "chatgpt-dictation",
      options: {},
    });
    const subscription: RecordingTranscriptionProvider = {
      id: "codex-subscription",
      name: "ChatGPT subscription",
      funding: "workspace_subscription",
      available: () => true,
      models: [
        {
          model: "chatgpt-dictation",
          name: "ChatGPT dictation",
          usdPerHour: 0,
          capabilities: textModelCapabilities({ maxDurationSeconds: 600, maxFileBytes: null }),
        },
      ],
      transcribe: async (request) => ({
        languages: [],
        audioMilliseconds: null,
        diarized: false,
        words: [],
        text: request.audio.fileName === "track-0.flac" ? " Hello there " : "Hi. Yes!",
      }),
    };
    const aligned: Array<{ fileName: string; words: readonly string[] }> = [];
    const aligner: RecordingWordAligner = {
      id: "test-aligner",
      align: async (audio, words) => {
        aligned.push({ fileName: audio.fileName, words });
        return {
          words: words.map((_, index) => ({
            startMilliseconds: 200 + index * 600,
            endMilliseconds: 600 + index * 600,
            score: -1,
          })),
          anchoredWords: 0,
          spreadWords: 0,
          untimedWords: 0,
        };
      },
    };
    const ours: RecordingDiarizer = {
      id: "test",
      // The microphone holds only the person recording.
      diarize: async (audio) => ({
        voiceModel: "test-voices",
        turns:
          audio.fileName === "track-0.wav"
            ? [{ startMilliseconds: 0, endMilliseconds: 2_000, speaker: "A" }]
            : [
                { startMilliseconds: 0, endMilliseconds: 700, speaker: "A" },
                { startMilliseconds: 700, endMilliseconds: 2_000, speaker: "B" },
              ],
        voices: [],
      }),
    };
    const run = activities(storage, subscription, null, ours, aligner).activities;
    expect(await run.transcribeRecordingVersion(recording.input)).toEqual({ outcome: "complete" });
    expect(aligned.sort((left, right) => left.fileName.localeCompare(right.fileName))).toEqual([
      { fileName: "track-0.flac", words: ["Hello", "there"] },
      { fileName: "track-1.flac", words: ["Hi.", "Yes!"] },
    ]);
    const transcript = await getRecordingTranscriptPage(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(transcript.version.diarization).toBe("ours");
    expect(
      transcript.segments.map((segment) => [
        segment.speakerLabel,
        segment.text,
        segment.startMilliseconds,
      ]),
    ).toEqual([
      ["track-0", "Hello there", 200],
      ["speaker_0", "Hi.", 200],
      ["speaker_1", "Yes!", 800],
    ]);
  });

  test("a text-only model's answer is kept before its words are placed, so a lost aligner doesn't ask again", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage, {
      providerId: "codex-subscription",
      model: "chatgpt-dictation",
      options: {},
    });
    const asked: string[] = [];
    const subscription: RecordingTranscriptionProvider = {
      id: "codex-subscription",
      name: "ChatGPT subscription",
      funding: "workspace_subscription",
      available: () => true,
      models: [
        {
          model: "chatgpt-dictation",
          name: "ChatGPT dictation",
          usdPerHour: 0,
          capabilities: textModelCapabilities({ maxDurationSeconds: 600, maxFileBytes: null }),
        },
      ],
      transcribe: async (request) => {
        asked.push(request.audio.fileName);
        return {
          languages: [],
          audioMilliseconds: null,
          diarized: false,
          words: [],
          text: "Hello there",
        };
      },
    };
    let lost = true;
    const aligner: RecordingWordAligner = {
      id: "test-aligner",
      align: async (_audio, words) => {
        // The worker goes away while it places the first track's words.
        if (lost) throw new Error("worker lost");
        return {
          words: words.map((_, index) => ({
            startMilliseconds: 200 + index * 600,
            endMilliseconds: 600 + index * 600,
            score: -1,
          })),
          anchoredWords: 0,
          spreadWords: 0,
          untimedWords: 0,
        };
      },
    };
    await expect(
      activities(storage, subscription, null, null, aligner).activities.transcribeRecordingVersion(
        recording.input,
      ),
    ).rejects.toThrow("worker lost");
    lost = false;
    expect(
      await activities(
        storage,
        subscription,
        null,
        null,
        aligner,
      ).activities.transcribeRecordingVersion(recording.input),
    ).toEqual({ outcome: "complete" });
    // Each track was asked once; the retry placed their kept words.
    expect(asked.sort()).toEqual(["track-0.flac", "track-1.flac"]);
    const transcript = await getRecordingTranscriptPage(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    expect(transcript.segments.every((segment) => segment.startMilliseconds === 200)).toBe(true);
  });

  test("deletion removes every object of the recording, then its rows", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    const { activities: run } = activities(
      storage,
      fakeProvider(async () => ({
        languages: [],
        audioMilliseconds: 0,
        diarized: false,
        words: [],
      })),
    );
    await run.transcribeRecordingVersion(recording.input);
    // One kept file per track; the uploaded pieces are already gone.
    expect(storage.objects.size).toBe(2);
    expect(await run.deleteRecordingMedia(recording.input)).toEqual({ deleted: 0, purged: false });
    await markRecordingDeleting(client.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    // Deleting a missing object succeeds, so the gone pieces count too, and
    // so does each audio track's speaker scan, which may still exist.
    expect(await run.deleteRecordingMedia(recording.input)).toEqual({ deleted: 8, purged: true });
    expect(storage.objects.size).toBe(0);
    expect(await run.deleteRecordingMedia(recording.input)).toEqual({ deleted: 0, purged: false });
  });

  /** A recording marked for deletion, whose rows no longer name two of its stored objects. */
  async function deletingWithStrays(
    listObjects: (args: {
      prefix: string;
      continuationToken?: string;
    }) => Promise<{ objects: { key: string }[]; nextContinuationToken?: string }>,
  ) {
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    const prefix = `workspaces/${recording.input.workspaceId}/recordings/${recording.input.recordingId}/`;
    const stray = { bytes: new Uint8Array([1]), contentType: "audio/flac" };
    const strays = [`${prefix}stray-1.flac`, `${prefix}stray-2.flac`];
    for (const key of strays) storage.objects.set(key, stray);
    const other = `workspaces/${recording.input.workspaceId}/recordings/${crypto.randomUUID()}/kept.flac`;
    storage.objects.set(other, stray);
    Object.assign(storage.storage, { listObjects });
    await markRecordingDeleting(client!.db, {
      ...recording.actor,
      recordingId: recording.input.recordingId,
    });
    const { activities: run, warnings } = activities(
      storage,
      fakeProvider(async () => ({
        languages: [],
        audioMilliseconds: 0,
        diarized: false,
        words: [],
      })),
    );
    const purge = async () => await run.deleteRecordingMedia(recording.input);
    return { storage, strays, other, warnings, purge, prefix };
  }

  test("deletion also removes stored audio the recording's rows no longer name", async () => {
    if (!client) return;
    const pages: { prefix: string; continuationToken?: string }[] = [];
    const fixture = await deletingWithStrays(async (page) => {
      pages.push(page);
      // One object per page, and a key outside the prefix that must survive.
      return page.continuationToken
        ? { objects: [{ key: fixture.strays[1]! }, { key: fixture.other }] }
        : { objects: [{ key: fixture.strays[0]! }], nextContinuationToken: "more" };
    });
    expect(await fixture.purge()).toMatchObject({ purged: true });
    expect([...fixture.storage.objects.keys()]).toEqual([fixture.other]);
    expect(pages).toEqual([
      { prefix: fixture.prefix },
      { prefix: fixture.prefix, continuationToken: "more" },
    ]);
  });

  test("a deletion waits for storage that cannot be listed right now", async () => {
    if (!client) return;
    let reachable = false;
    const fixture = await deletingWithStrays(async () => {
      if (!reachable) throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
      return { objects: fixture.strays.map((key) => ({ key })) };
    });
    await expect(fixture.purge()).rejects.toThrow("reset");
    reachable = true;
    expect(await fixture.purge()).toMatchObject({ purged: true });
    expect([...fixture.storage.objects.keys()]).toEqual([fixture.other]);
  });

  test("a deletion finishes where storage may not be listed", async () => {
    if (!client) return;
    const fixture = await deletingWithStrays(async () => {
      throw Object.assign(new Error("denied"), {
        name: "AccessDenied",
        $metadata: { httpStatusCode: 403 },
      });
    });
    expect(await fixture.purge()).toMatchObject({ purged: true });
    expect(fixture.warnings).toEqual(["deleted recording's storage could not be listed"]);
  });
});

async function capturedDictation(
  storage: ReturnType<typeof memoryStorage>,
  seconds = 3,
  options: { language?: string; keyterms?: string[] } = {},
  /** The provider and model the dictation named, such as a desktop shortcut's own. */
  named?: { providerId: string; model: string },
) {
  const db = client!.db;
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "recording-activities",
    accountExternalId: suffix,
    accountName: "Dictation activities",
    workspaceExternalSource: "recording-activities",
    workspaceExternalId: suffix,
    workspaceName: "Dictation activities",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const actor = { workspaceId: grant.workspaceId!, subjectId: grant.subjectId };
  const recordingId = crypto.randomUUID();
  await createRecording(db, {
    ...actor,
    accountId: grant.accountId,
    recordingId,
    purpose: "dictation",
    // Asking to share is ignored: a dictation is only ever its owner's.
    visibility: "workspace",
    tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm;codecs=opus" }],
    ...(named ? { transcription: named } : {}),
  });
  const audio = opusWebm(seconds, 440);
  const [row] = await reserveRecordingChunks(db, {
    ...actor,
    recordingId,
    trackNumber: 0,
    chunks: [
      {
        chunkNumber: 0,
        byteLength: audio.length,
        sha256: createHash("sha256").update(audio).digest("hex"),
        startMilliseconds: 0,
        durationMilliseconds: seconds * 1_000,
      },
    ],
  });
  storage.objects.set(row!.objectKey, { bytes: audio, contentType: "audio/webm" });
  await markRecordingChunksUploaded(db, {
    ...actor,
    recordingId,
    trackNumber: 0,
    chunkNumbers: [0],
  });
  const versionId = crypto.randomUUID();
  await finalizeRecording(db, {
    ...actor,
    recordingId,
    versionId,
    tracks: [{ trackNumber: 0, chunkCount: 1 }],
    transcription: {
      providerId: named?.providerId ?? "voice-one",
      model: named?.model ?? "voice-input",
      options,
      creditAttribution: { kind: "human", initiatingHumanSubjectId: actor.subjectId },
    },
  });
  return {
    actor,
    input: {
      accountId: grant.accountId,
      workspaceId: actor.workspaceId,
      recordingId,
      ownerSubjectId: actor.subjectId,
      versionId,
      processingOwner: versionId,
    },
  };
}

function dictationActivities(
  storage: ReturnType<typeof memoryStorage>,
  transcribe: TranscriptionService["transcribe"],
) {
  return dictationActivitiesWith(storage, {
    limits: () => ({ maxDurationSeconds: 600, maxSizeBytes: 25_000_000, acceptedMimeTypes: [] }),
    available: () => true,
    transcribe,
  });
}

function dictationActivitiesWith(
  storage: ReturnType<typeof memoryStorage>,
  service: TranscriptionService,
) {
  const services = async () =>
    ({
      db: client!.db,
      objectStorage: storage.storage,
      settings: testSettings({ voiceInputFfmpegPath: ffmpegPath }),
      observability: { warn: () => undefined, info: () => undefined },
      startRecordingWorkflow: null,
    }) as unknown as ControlActivityServices;
  return createRecordingActivities(services, {
    registry: createRecordingTranscriptionProviderRegistry([]),
    loadApiKey: async () => null,
    heartbeat: () => undefined,
    cancellationSignal: () => undefined,
    diarizer: () => null,
    dictationTranscription: () => service,
  });
}

describe.skipIf(!hasFfmpeg)("dictation transcription activity", () => {
  test("a dictation that named its model is heard by exactly that model, never another", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const named = { providerId: "voice-two", model: "voice-two-english" };
    const dictation = await capturedDictation(storage, 3, { language: "en" }, named);
    const calls: TranscriptionRequest[] = [];
    const run = dictationActivities(storage, async (request) => {
      calls.push(request);
      return {
        text: "Hello",
        languages: ["en"],
        providerId: "voice-two",
        audioSeconds: 3,
        latencyMs: 5,
        creditCostMicros: 0,
      };
    });
    expect(await run.transcribeRecordingVersion(dictation.input)).toMatchObject({
      outcome: "complete",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ ...named, language: "en" });
    // Not the workspace's preference, and no fallback.
    expect(calls[0]!.preferredProvider).toBeUndefined();
  });

  test("voice input hears a dictation once per piece, billed to who asked, then it expires", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const dictation = await capturedDictation(storage);
    const calls: TranscriptionRequest[] = [];
    const run = dictationActivities(storage, async (request) => {
      calls.push(request);
      return {
        text: " Remember to send the numbers. ",
        languages: ["en"],
        providerId: "voice-one",
        audioSeconds: 3,
        latencyMs: 5,
        creditCostMicros: 1_200,
      };
    });
    expect(await run.transcribeRecordingVersion(dictation.input)).toEqual({
      outcome: "complete",
      expireAfterMilliseconds: DICTATION_RETENTION_MILLISECONDS,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      // Short enough to be heard whole: sent as recorded, compressed.
      mimeType: "audio/webm",
      preferredProvider: "voice-one",
      subjectId: dictation.actor.subjectId,
      billing: {
        sourceId: `${dictation.input.recordingId}:${dictation.input.versionId}:0`,
        attribution: { kind: "human", initiatingHumanSubjectId: dictation.actor.subjectId },
      },
    });
    expect(calls[0]!.billing!.trustedDurationSeconds).toBeGreaterThan(2);
    // Opus, not 16-bit PCM: well under the 32 kB a second of WAV takes.
    expect(calls[0]!.audio.byteLength).toBeLessThan(3 * 32_000);
    // No language was named, so the provider detects it.
    expect(calls[0]!.language).toBeUndefined();

    const stored = await getRecording(client.db, {
      ...dictation.actor,
      recordingId: dictation.input.recordingId,
    });
    expect(stored).toMatchObject({ purpose: "dictation", visibility: "private", state: "ready" });
    const page = await getRecordingTranscriptPage(client.db, {
      ...dictation.actor,
      recordingId: dictation.input.recordingId,
    });
    expect(page.version).toMatchObject({ diarization: "none", languages: ["en"] });
    expect(page.segments.map((segment) => [segment.speakerLabel, segment.text])).toEqual([
      [null, "Remember to send the numbers."],
    ]);
    // Its prepared audio is never stored: the text doesn't wait on a write.
    expect([...storage.objects.keys()].filter((key) => key.includes("/prepared/"))).toEqual([]);
    expect(stored.tracks.every((track) => !track.playable)).toBe(true);

    // The day is up: the dictation and its audio go.
    expect(storage.objects.size).toBeGreaterThan(0);
    expect(await run.expireDictation(dictation.input)).toMatchObject({ purged: true });
    expect(storage.objects.size).toBe(0);
    await expect(
      getRecording(client.db, { ...dictation.actor, recordingId: dictation.input.recordingId }),
    ).rejects.toThrow();
    // Already gone is done.
    expect(await run.expireDictation(dictation.input)).toEqual({ deleted: 0, purged: false });
  });

  test("a provider request that hangs for a short dictation is dropped and sent again at once, and the dictation completes", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const dictation = await capturedDictation(storage);
    const settings = testSettings({ voiceInputFfmpegPath: ffmpegPath });
    const sent: Array<{ requestId: string | undefined; signal: AbortSignal }> = [];
    const provider: RecordingTranscriptionProvider = {
      id: "voice-one",
      name: "Voice one",
      funding: "deployment",
      // Documents answering in a tenth of the audio's length and retrying
      // after 20 ms; the real provider documents real time and seconds.
      requestTiming: { realTimeFactor: 0.1, retryDelaysMilliseconds: [20] },
      models: [
        {
          model: "voice-input",
          name: "Voice input",
          capabilities: textModelCapabilities({
            maxDurationSeconds: 600,
            maxFileBytes: 25_000_000,
          }),
          usdPerHour: null,
        },
      ],
      async transcribe(request) {
        const signal = request.signal!;
        sent.push({ requestId: request.scope?.requestId, signal });
        if (sent.length === 1) {
          // Accepted and never answered: only an abort ends it.
          return await new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        return {
          languages: ["en"],
          audioMilliseconds: 3_000,
          diarized: false,
          words: [],
          text: "Send the numbers.",
        };
      },
    };
    const warnings: Array<{ message: string; attributes: Record<string, string | number> }> = [];
    const run = dictationActivitiesWith(
      storage,
      createTranscriptionService({
        settings,
        db: client.db,
        deployment: createSpeechToTextDeployment(
          { settings },
          { providers: [provider], isEuOnly: async () => false },
        ),
        maxDurationSeconds: 600,
        warn: (message, attributes) => warnings.push({ message, attributes }),
      }),
    );
    const startedAt = performance.now();
    expect(await run.transcribeRecordingVersion(dictation.input)).toEqual({
      outcome: "complete",
      expireAfterMilliseconds: DICTATION_RETENTION_MILLISECONDS,
    });
    // Three seconds of audio is ready in well under three seconds, though
    // its first request never answered.
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    const attempt = `${dictation.input.versionId}:a1:0`;
    expect(sent.map((request) => request.requestId)).toEqual([attempt, `${attempt}:r1`]);
    expect(sent[0]!.signal.aborted).toBe(true);
    expect(warnings).toEqual([
      {
        message: "Transcription provider request failed",
        attributes: expect.objectContaining({
          provider: "voice-one",
          model: "voice-input",
          attempt: 1,
          outcome: "retrying",
          reason: "overdue",
          delayMs: 20,
          correlationId: attempt,
        }),
      },
    ]);
    const page = await getRecordingTranscriptPage(client.db, {
      ...dictation.actor,
      recordingId: dictation.input.recordingId,
    });
    expect(page.segments.map((segment) => segment.text)).toEqual(["Send the numbers."]);
  });

  test("a dictation over two minutes is cut into WAV pieces, heard at once and in order", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const dictation = await capturedDictation(storage, 150);
    const calls: TranscriptionRequest[] = [];
    const run = dictationActivities(storage, async (request) => {
      calls.push(request);
      const piece = request.billing!.sourceId.split(":").at(-1);
      return {
        text: `piece ${piece}`,
        languages: ["en"],
        providerId: "voice-one",
        audioSeconds: request.durationSeconds ?? 0,
        latencyMs: 5,
      };
    });
    expect(await run.transcribeRecordingVersion(dictation.input)).toMatchObject({
      outcome: "complete",
    });
    expect(calls.length).toBeGreaterThan(1);
    let heard = 0;
    for (const call of calls) {
      expect(call.mimeType).toBe("audio/wav");
      expect(call.durationSeconds!).toBeLessThanOrEqual(120);
      heard += call.durationSeconds!;
    }
    expect(Math.abs(heard - 150)).toBeLessThan(1);
    const page = await getRecordingTranscriptPage(client.db, {
      ...dictation.actor,
      recordingId: dictation.input.recordingId,
    });
    expect(page.segments.map((segment) => segment.text)).toEqual(
      calls.map((_, index) => `piece ${index}`),
    );
  });

  test("a dictation started in a language is heard in it, listening for the vocabulary", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const dictation = await capturedDictation(storage, 3, {
      language: "nb",
      keyterms: ["Kubernetes"],
    });
    const calls: TranscriptionRequest[] = [];
    const run = dictationActivities(storage, async (request) => {
      calls.push(request);
      return {
        text: "Husk å sende tallene.",
        languages: ["no"],
        providerId: "voice-one",
        audioSeconds: 3,
        latencyMs: 5,
        creditCostMicros: 0,
      };
    });
    expect(await run.transcribeRecordingVersion(dictation.input)).toMatchObject({
      outcome: "complete",
    });
    expect(calls.map((call) => call.language)).toEqual(["nb"]);
    expect(calls.map((call) => call.keyterms)).toEqual([["Kubernetes"]]);
  });

  test("a retried dictation asks afresh and is still billed once per piece", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const dictation = await capturedDictation(storage);
    const calls: TranscriptionRequest[] = [];
    let lost = true;
    const run = dictationActivities(storage, async (request) => {
      calls.push(request);
      if (lost) {
        throw new TranscriptionServiceError({ code: "network", message: "lost", retryable: true });
      }
      return {
        text: "Again.",
        languages: ["en"],
        providerId: "voice-one",
        audioSeconds: 3,
        latencyMs: 5,
        creditCostMicros: 1_200,
      };
    });
    await expect(run.transcribeRecordingVersion(dictation.input)).rejects.toMatchObject({
      type: "voice_network",
    });
    lost = false;
    expect(await run.transcribeRecordingVersion(dictation.input)).toMatchObject({
      outcome: "complete",
    });
    expect(calls.map((call) => call.requestId)).toEqual([
      `${dictation.input.versionId}:a1:0`,
      `${dictation.input.versionId}:a2:0`,
    ]);
    expect(new Set(calls.map((call) => call.billing!.sourceId))).toEqual(
      new Set([`${dictation.input.recordingId}:${dictation.input.versionId}:0`]),
    );
  });

  test("a credit refusal fails the dictation without retrying", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const dictation = await capturedDictation(storage);
    const run = dictationActivities(storage, async () => {
      throw new TranscriptionBillingRefusedError({
        code: "insufficient_credits",
        message: "No credits left",
      });
    });
    expect(await run.transcribeRecordingVersion(dictation.input)).toEqual({
      outcome: "failed",
      errorCode: "insufficient_credits",
      expireAfterMilliseconds: DICTATION_RETENTION_MILLISECONDS,
    });
  });

  test("a speech service out of credit fails the dictation with the provider's reason", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const dictation = await capturedDictation(storage);
    const run = dictationActivities(storage, async () => {
      throw new TranscriptionServiceError({
        code: "unavailable",
        message: "Transcription is unavailable.",
        providerCode: "quota_exceeded",
      });
    });
    expect(await run.transcribeRecordingVersion(dictation.input)).toEqual({
      outcome: "failed",
      errorCode: "provider_quota_exceeded",
      expireAfterMilliseconds: DICTATION_RETENTION_MILLISECONDS,
    });
  });

  test("an EU-only region refusal fails the dictation without retrying", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const dictation = await capturedDictation(storage);
    let calls = 0;
    const run = dictationActivities(storage, async () => {
      calls += 1;
      throw new InferenceRegionRestrictedError("voice-one");
    });
    expect(await run.transcribeRecordingVersion(dictation.input)).toEqual({
      outcome: "failed",
      errorCode: "region_restricted",
      expireAfterMilliseconds: DICTATION_RETENTION_MILLISECONDS,
    });
    expect(calls).toBe(1);
  });

  test("expiry leaves meetings alone", async () => {
    if (!client) return;
    const storage = memoryStorage();
    const meeting = await capturedRecording(storage);
    const run = dictationActivities(storage, async () => {
      throw new Error("not called");
    });
    expect(await run.expireDictation(meeting.input)).toEqual({ deleted: 0, purged: false });
    expect(
      (await getRecording(client.db, { ...meeting.actor, recordingId: meeting.input.recordingId }))
        .state,
    ).not.toBe("deleting");
  });
});

describe("stalled recording recovery", () => {
  test("restarts stalled work", async () => {
    if (!client || !shared) return;
    const db = client.db;
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(db, {
      accountExternalSource: "recording-recovery",
      accountExternalId: suffix,
      accountName: "Recording recovery",
      workspaceExternalSource: "recording-recovery",
      workspaceExternalId: suffix,
      workspaceName: "Recording recovery",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const actor = { workspaceId: grant.workspaceId!, subjectId: grant.subjectId };
    const recordingId = crypto.randomUUID();
    await createRecording(db, {
      ...actor,
      accountId: grant.accountId,
      recordingId,
      title: "Stalled",
      visibility: "private",
      tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm;codecs=opus" }],
    });
    await markRecordingDeleting(db, { ...actor, recordingId });
    await shared.admin`
      UPDATE recordings SET updated_at = now() - interval '10 minutes' WHERE id = ${recordingId}
    `;
    const starts: string[] = [];
    const services = async () =>
      ({
        db,
        observability: {
          warn: () => undefined,
          info: () => undefined,
          debug: () => undefined,
        },
        startRecordingWorkflow: async (work: { recordingId: string }) => {
          starts.push(work.recordingId);
          return "started";
        },
      }) as unknown as ControlActivityServices;
    const run = createRecordingActivities(services, {
      registry: createRecordingTranscriptionProviderRegistry([]),
      loadApiKey: async () => null,
      heartbeat: () => undefined,
      cancellationSignal: () => undefined,
    });

    const recovered = await run.recoverRecordingWorkflows();
    expect(recovered.failed).toBe(0);
    expect(starts).toContain(recordingId);
  });
});

// Last: it grants the EXECUTE 0946 withholds.
describe.skipIf(!hasFfmpeg)("recording retention", () => {
  test("the sweep brings a meeting kept the earlier way to one compact file per track", async () => {
    if (!client || !shared) return;
    const db = client.db;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    const pieces = new Map(storage.objects);
    const { recordingId, workspaceId } = recording.input;
    const { activities: run } = activities(
      storage,
      fakeProvider(async () => ({
        languages: ["en"],
        audioMilliseconds: 1_000,
        diarized: false,
        words: [],
      })),
    );
    await run.transcribeRecordingVersion(recording.input);
    // As an earlier worker left it: a `timeline` file with the pieces beside it.
    const prefix = `workspaces/${workspaceId}/recordings/${recordingId}/prepared/`;
    for (const trackNumber of [0, 1]) {
      const kept = storage.objects.get(`${prefix}track-${trackNumber}.opus16.m4a`)!;
      storage.objects.delete(`${prefix}track-${trackNumber}.opus16.m4a`);
      storage.objects.set(`${prefix}track-${trackNumber}.timeline.webm`, kept);
      await setRecordingTrackPrepared(db, {
        ...recording.actor,
        recordingId,
        trackNumber,
        objectKey: `${prefix}track-${trackNumber}.timeline.webm`,
        bytes: kept.bytes.byteLength,
        durationMilliseconds: 2_000,
      });
    }
    for (const [key, value] of pieces) storage.objects.set(key, value);
    await shared.admin`
      UPDATE recording_tracks SET chunk_objects_deleted_at = NULL WHERE recording_id = ${recordingId}
    `;
    // Meetings other tests left mid-retry, with their pieces kept for the
    // next attempt, are not this sweep's to find.
    await shared.admin`
      UPDATE recording_tracks SET chunk_objects_deleted_at = now()
      WHERE recording_id <> ${recordingId} AND chunk_objects_deleted_at IS NULL
    `;
    expect(storage.objects.size).toBe(6);
    const swept = await run.applyRecordingRetention();
    expect(swept.compaction).toMatchObject({
      found: 2,
      compacted: 2,
      failed: 0,
    });
    expect(swept.compaction.bytesAfter).toBeGreaterThan(0);
    expect([...storage.objects.keys()].sort()).toEqual([
      `${prefix}track-0.opus16.m4a`,
      `${prefix}track-1.opus16.m4a`,
    ]);
    expect((await getRecording(db, { ...recording.actor, recordingId })).tracks).toMatchObject([
      { playable: true },
      { playable: true },
    ]);
    // Done: the next sweep finds nothing, and a re-run hears the kept files.
    expect((await run.applyRecordingRetention()).compaction).toMatchObject({
      found: 0,
    });
    const again = crypto.randomUUID();
    await createRecordingTranscriptVersion(db, {
      ...recording.actor,
      recordingId,
      versionId: again,
      transcription: {
        providerId: "elevenlabs",
        model: "scribe_v2",
        options: {},
      },
    });
    expect(
      await run.transcribeRecordingVersion({
        ...recording.input,
        versionId: again,
        processingOwner: again,
      }),
    ).toEqual({ outcome: "complete" });
    expect(storage.objects.size).toBe(2);
  });

  test("retention deletes old audio and keeps the transcript, then hands old meetings to deletion", async () => {
    if (!client || !shared) return;
    const db = client.db;
    const storage = memoryStorage();
    const recording = await capturedRecording(storage);
    const { recordingId, workspaceId } = recording.input;
    const { activities: transcribe } = activities(
      storage,
      fakeProvider(async () => ({
        languages: ["en"],
        audioMilliseconds: 1_000,
        diarized: false,
        words: [],
      })),
    );
    await transcribe.transcribeRecordingVersion(recording.input);
    expect(storage.objects.size).toBe(2);
    await shared.admin`
      UPDATE recordings
      SET started_at = now() - interval '10 days', capture_ended_at = now() - interval '10 days'
      WHERE id = ${recordingId}
    `;
    await updateWorkspaceSettings(db, workspaceId, {
      recordings: { retention: { audioDays: 7, transcriptDays: 30 } },
    });
    const starts: string[] = [];
    const services = async () =>
      ({
        db,
        objectStorage: storage.storage,
        observability: {
          warn: () => undefined,
          info: () => undefined,
          debug: () => undefined,
        },
        startRecordingWorkflow: async (work: { recordingId: string }) => {
          starts.push(work.recordingId);
          return "started";
        },
      }) as unknown as ControlActivityServices;
    const run = createRecordingActivities(services, {
      registry: createRecordingTranscriptionProviderRegistry([]),
      loadApiKey: async () => null,
      heartbeat: () => undefined,
      cancellationSignal: () => undefined,
    });

    const audio = await run.applyRecordingRetention();
    expect(audio).toMatchObject({ audioDeleted: 1, recordingsDeleted: 0, failed: 0 });
    expect(storage.objects.size).toBe(0);
    const kept = await getRecording(db, { ...recording.actor, recordingId });
    expect(kept.audioDeletedAt).not.toBeNull();
    expect(kept.transcript?.state).toBe("complete");
    expect(await run.applyRecordingRetention()).toMatchObject({ found: 0 });

    await updateWorkspaceSettings(db, workspaceId, {
      recordings: { retention: { audioDays: 1, transcriptDays: 5 } },
    });
    expect(await run.applyRecordingRetention()).toMatchObject({
      recordingsDeleted: 1,
      failed: 0,
    });
    expect(starts).toEqual([recordingId]);
    await expect(getRecording(db, { ...recording.actor, recordingId })).rejects.toThrow(
      "Recording not found",
    );
  });

  test("retention ends a meeting whose device never came back, and what arrived can be transcribed", async () => {
    if (!client || !shared) return;
    const db = client.db;
    const storage = memoryStorage();
    const recording = await capturedRecording(
      storage,
      undefined,
      ["microphone", "system"],
      [],
      true,
    );
    const { recordingId, workspaceId } = recording.input;
    const prefix = `workspaces/${workspaceId}/recordings/${recordingId}/`;
    // The computer audio's first piece never finished uploading; its second did.
    await shared.admin`
      UPDATE recording_chunks SET state = 'pending', uploaded_at = NULL
      WHERE recording_id = ${recordingId} AND track_number = 1 AND chunk_number = 0
    `;
    const trackOneKeys = (
      await shared.admin<{ object_key: string }[]>`
        SELECT object_key FROM recording_chunks
        WHERE recording_id = ${recordingId} AND track_number = 1`
    ).map((row) => row.object_key);
    const sweep = () => {
      const services = async () =>
        ({
          db,
          objectStorage: storage.storage,
          observability: { warn: () => undefined, info: () => undefined, debug: () => undefined },
          startRecordingWorkflow: async () => "started",
        }) as unknown as ControlActivityServices;
      return createRecordingActivities(services, {
        registry: createRecordingTranscriptionProviderRegistry([]),
        loadApiKey: async () => null,
        heartbeat: () => undefined,
        cancellationSignal: () => undefined,
      }).applyRecordingRetention();
    };
    // A meeting recorded today is left alone.
    expect(await sweep()).toMatchObject({ capturesEnded: 0 });
    expect((await getRecording(db, { ...recording.actor, recordingId })).state).toBe("capturing");

    await shared.admin`
      UPDATE recordings SET started_at = now() - interval '9 days', updated_at = now() - interval '9 days'
      WHERE id = ${recordingId}
    `;
    await shared.admin`
      UPDATE recording_chunks SET created_at = now() - interval '9 days',
        uploaded_at = CASE WHEN uploaded_at IS NULL THEN NULL ELSE now() - interval '9 days' END
      WHERE recording_id = ${recordingId}
    `;
    expect(await sweep()).toMatchObject({ capturesEnded: 1, failed: 0 });
    const ended = await getRecording(db, { ...recording.actor, recordingId });
    expect([ended.state, ended.errorCode]).toEqual(["failed", "capture_interrupted"]);
    expect(ended.tracks.map((track) => track.chunkCount)).toEqual([2, 0]);
    // The computer audio's stored piece after the gap is gone from storage too.
    for (const key of trackOneKeys) expect(storage.objects.has(key)).toBe(false);
    expect([...storage.objects.keys()].every((key) => key.startsWith(prefix))).toBe(true);
    expect(storage.objects.size).toBe(2);
    expect(await sweep()).toMatchObject({ capturesEnded: 0 });

    // Its owner transcribes the part that arrived.
    const versionId = crypto.randomUUID();
    await createRecordingTranscriptVersion(db, {
      ...recording.actor,
      recordingId,
      versionId,
      transcription: { providerId: "elevenlabs", model: "scribe_v2", options: {} },
    });
    const { activities: transcribe } = activities(
      storage,
      fakeProvider(async () => ({
        languages: ["en"],
        audioMilliseconds: 2_000,
        diarized: false,
        words: [],
      })),
    );
    expect(
      await transcribe.transcribeRecordingVersion({
        ...recording.input,
        versionId,
        processingOwner: versionId,
      }),
    ).toEqual({ outcome: "complete" });
    const transcribed = await getRecording(db, { ...recording.actor, recordingId });
    expect(transcribed.transcript?.state).toBe("complete");
  });
});
