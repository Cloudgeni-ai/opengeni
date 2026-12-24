/**
 * Recording excerpts ride the retained tool-output media lifecycle: the
 * recording tools cut a piece once, keep it as an immutable file with the
 * chat, and every later request replays the same bytes, also after the
 * recording itself is gone. Deleting the chat removes the excerpts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { RECORDING_AUDIO_TOOL_NAME, RECORDING_FRAMES_TOOL_NAME } from "@opengeni/contracts";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  listFilesForSubject,
  type Database,
  type DbClient,
  type RecordingMediaIndex,
  withRlsContext,
} from "@opengeni/db";
import { sql } from "drizzle-orm";
import type { ObjectStorage } from "@opengeni/storage";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  createRecordingMediaToolDefinitions,
  retainRecordingExcerpts,
} from "../src/activities/agent-turn/recording-media-tools";
import { createRetainedScreenshotMaintenanceActivities } from "../src/activities/retained-screenshot-reaper";
import { compactRetainedScreenshotHistory } from "../src/activities/retained-screenshots/run-state";
import { materializeRetainedScreenshotHistory } from "../src/activities/retained-screenshots/history";
import type { ActivityServices } from "../src/activities/types";
import { adtsAac, adtsFrames, ffmpegPath, hasFfmpeg } from "./recording-audio-fixtures";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
const cleanupRows: Array<{ accountId: string; workspaceId: string }> = [];

type TurnFixture = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
};

function memoryStorage() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const reads: string[] = [];
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected object-storage operation");
  };
  const storage: ObjectStorage = {
    bucket: "recording-excerpt-lifecycle",
    backend: "s3-compatible",
    maxSinglePutSizeBytes: 5_000_000_000,
    createPutUrl: unexpected,
    createGetUrl: unexpected,
    async headFile(file) {
      const object = objects.get(file.objectKey);
      if (!object) throw new Error(`object missing: ${file.objectKey}`);
      return { ContentLength: object.bytes.byteLength, ContentType: object.contentType };
    },
    async fileExists(file) {
      return objects.has(file.objectKey);
    },
    async getFileBytes(file) {
      reads.push(file.objectKey);
      const object = objects.get(file.objectKey);
      if (!object) throw new Error(`object missing: ${file.objectKey}`);
      return Uint8Array.from(object.bytes);
    },
    async getFileRange(file, range) {
      const object = objects.get(file.objectKey);
      return object ? object.bytes.slice(range.start, range.end + 1) : null;
    },
    async getObjectBytes(key) {
      reads.push(key);
      const object = objects.get(key);
      return object
        ? { bytes: Uint8Array.from(object.bytes), contentType: object.contentType }
        : null;
    },
    async putObject(input) {
      objects.set(input.key, {
        bytes: Uint8Array.from(input.body),
        contentType: input.contentType,
      });
    },
    async deleteObject(key) {
      objects.delete(key);
    },
  };
  return { storage, objects, reads };
}

async function freshTurn(): Promise<TurnFixture> {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name)
    values (${`recording-excerpt-${crypto.randomUUID()}`})
    returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${account!.id}, 'recording excerpt lifecycle')
    returning id`;
  await admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const scope = { accountId: account!.id, workspaceId: workspace!.id };
  cleanupRows.push(scope);
  const session = await createSession(db, {
    ...scope,
    initialMessage: "what did I show you?",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(db, {
    ...scope,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(db, scope.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `recording-excerpt-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`fixture claim failed: ${claim.reason}`);
  return { ...scope, sessionId: session.id, turnId: claim.turn.id, attemptId };
}

async function deleteSession(fixture: TurnFixture): Promise<void> {
  await admin`
    update session_turns set active_attempt_id = null
    where workspace_id = ${fixture.workspaceId} and id = ${fixture.turnId}`;
  await admin`
    delete from session_turn_attempts
    where workspace_id = ${fixture.workspaceId} and id = ${fixture.attemptId}`;
  await admin`
    update sessions set active_turn_id = null
    where workspace_id = ${fixture.workspaceId} and id = ${fixture.sessionId}`;
  await admin`
    delete from session_turns
    where workspace_id = ${fixture.workspaceId} and id = ${fixture.turnId}`;
  await admin`
    delete from sessions
    where workspace_id = ${fixture.workspaceId} and id = ${fixture.sessionId}`;
}

function jpegFrame(color: string): Uint8Array {
  const result = spawnSync(ffmpegPath, [
    "-nostdin",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=320x180`,
    "-frames:v",
    "1",
    "-f",
    "mjpeg",
    "pipe:1",
  ]);
  if (result.status !== 0) throw new Error(String(result.stderr));
  return new Uint8Array(result.stdout as Buffer);
}

/**
 * A ten-second call: phone-style ADTS audio uploaded as two-second chunks,
 * and two shared-screen frames.
 */
function callRecording(workspaceId: string, objects: ReturnType<typeof memoryStorage>["objects"]) {
  const recordingId = crypto.randomUUID();
  const prefix = `workspaces/${workspaceId}/recordings/${recordingId}`;
  const frames = adtsFrames(adtsAac(10));
  const frameMilliseconds = (1_024 / 48_000) * 1_000;
  const perChunk = 94;
  const audioChunks: RecordingMediaIndex["tracks"][number]["chunks"] = [];
  for (let index = 0; index * perChunk < frames.length; index += 1) {
    const slice = frames.slice(index * perChunk, (index + 1) * perChunk);
    const bytes = new Uint8Array(Buffer.concat(slice));
    const objectKey = `${prefix}/tracks/0/chunks/${index}.aac`;
    objects.set(objectKey, { bytes, contentType: "audio/aac" });
    audioChunks.push({
      chunkNumber: index,
      startMilliseconds: Math.round(index * perChunk * frameMilliseconds),
      durationMilliseconds: Math.round(slice.length * frameMilliseconds),
      byteLength: bytes.byteLength,
      sha256: "0".repeat(64),
      objectKey,
    });
  }
  const frameChunks = [
    { at: 1_000, color: "red" },
    { at: 5_000, color: "blue" },
  ].map((frame, chunkNumber) => {
    const bytes = jpegFrame(frame.color);
    const objectKey = `${prefix}/tracks/1/chunks/${chunkNumber}.jpg`;
    objects.set(objectKey, { bytes, contentType: "image/jpeg" });
    return {
      chunkNumber,
      startMilliseconds: frame.at,
      durationMilliseconds: 0,
      byteLength: bytes.byteLength,
      sha256: "0".repeat(64),
      objectKey,
    };
  });
  const index: RecordingMediaIndex = {
    recordingId,
    purpose: "call",
    state: "recording",
    startedAt: new Date(),
    tracks: [
      {
        trackNumber: 0,
        kind: "audio",
        source: "microphone",
        mimeType: "audio/aac",
        chunks: audioChunks,
      },
      {
        trackNumber: 1,
        kind: "video",
        source: "shared_video",
        mimeType: "image/jpeg",
        chunks: frameChunks,
      },
    ],
  };
  return { index, sourceKeys: [...audioChunks, ...frameChunks].map((chunk) => chunk.objectKey) };
}

/** The history item the Agents SDK records for an MCP tool result. */
function sdkResultItem(
  callId: string,
  name: string,
  content: ReadonlyArray<Record<string, unknown>>,
) {
  return {
    type: "function_call_result",
    name,
    callId,
    status: "completed",
    output: content.map((block) => {
      if (block.type === "text") return { type: "input_text", text: block.text };
      if (block.type === "image") {
        return { type: "input_image", image: `data:${block.mimeType};base64,${block.data}` };
      }
      if (block.type === "audio") {
        return {
          type: "input_file",
          file: `data:${block.mimeType};base64,${block.data}`,
          filename: "recording-excerpt.mp3",
        };
      }
      throw new Error(`unexpected block ${String(block.type)}`);
    }),
  } as Record<string, unknown>;
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-recording-excerpt-lifecycle");
  if (!shared) {
    if (requireRealDatabase)
      throw new Error("OPENGENI_REQUIRE_REAL_DB=1 but PostgreSQL is unavailable");
    available = false;
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl, { max: 4 });
  db = client.db;
}, 180_000);

afterEach(async () => {
  if (!available) return;
  for (const fixture of cleanupRows.splice(0).reverse()) {
    await admin`delete from retained_screenshot_artifacts where workspace_id = ${fixture.workspaceId}`;
    await admin`delete from files where workspace_id = ${fixture.workspaceId}`;
    await admin`delete from workspaces where id = ${fixture.workspaceId}`;
    await admin`delete from managed_accounts where id = ${fixture.accountId}`;
  }
}, 180_000);

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    // noop
  }
  await shared?.release();
}, 180_000);

describe.skipIf(!hasFfmpeg)("recording excerpts are kept with the chat", () => {
  test("excerpts replay byte-identical on every request, after the recording is gone, and leave with the chat", async () => {
    if (!available) return;
    const fixture = await freshTurn();
    const memory = memoryStorage();
    const recording = callRecording(fixture.workspaceId, memory.objects);
    let recordingExists = true;
    const receiptsByCallId = new Map<
      string,
      Array<import("@opengeni/contracts").RetainedArtifactMetadata | null>
    >();
    const tools = createRecordingMediaToolDefinitions({
      offer: { audio: true, frames: true },
      readIndex: async (id) =>
        recordingExists && id === recording.index.recordingId ? recording.index : null,
      storage: memory.storage,
      ffmpegPath,
      retain: async (callId, excerpts) => {
        receiptsByCallId.set(
          callId,
          await retainRecordingExcerpts({
            db,
            objectStorage: memory.storage,
            ...fixture,
            callId,
            excerpts,
            workspaceQuotaBytes: 16 * 1024 * 1024,
            retentionMs: null,
          }),
        );
      },
    });
    const tool = (name: string) => tools.find((candidate) => candidate.modelName === name)!;
    const context = (callId: string) =>
      ({
        operationId: crypto.randomUUID(),
        caller: { kind: "model" },
        sourceCallId: callId,
      }) as never;

    // 0:03 to 0:07 crosses the chunk boundaries at about 0:04 and 0:06.
    const audio = await tool(RECORDING_AUDIO_TOOL_NAME).execute(
      { recordingId: recording.index.recordingId, from: "0:03", to: "0:07" },
      context("call-audio"),
    );
    expect(audio.isError ?? false).toBe(false);
    const frames = await tool(RECORDING_FRAMES_TOOL_NAME).execute(
      { recordingId: recording.index.recordingId, from: "0:01", to: "0:05", everySeconds: 4 },
      context("call-frames"),
    );
    expect(frames.isError ?? false).toBe(false);
    expect(receiptsByCallId.get("call-audio")).toHaveLength(1);
    expect(receiptsByCallId.get("call-frames")).toHaveLength(2);
    expect([...receiptsByCallId.values()].flat().every((receipt) => receipt !== null)).toBeTrue();

    const live = [
      sdkResultItem("call-audio", RECORDING_AUDIO_TOOL_NAME, audio.content as never),
      sdkResultItem("call-frames", RECORDING_FRAMES_TOOL_NAME, frames.content as never),
    ];
    // History keeps receipts, never the bytes.
    const durable = compactRetainedScreenshotHistory(live, receiptsByCallId);
    expect(JSON.stringify(durable)).not.toContain("base64");

    const project = async (audioInput: boolean) =>
      JSON.stringify(
        await materializeRetainedScreenshotHistory({
          db,
          objectStorage: memory.storage,
          workspaceId: fixture.workspaceId,
          sessionId: fixture.sessionId,
          history: durable,
          audioInput,
        }),
      );
    const first = await project(true);
    // The model sees exactly the bytes the tool cut, in the SDK's own shape.
    expect(first).toBe(JSON.stringify(live));
    expect(await project(true)).toBe(first);

    // The call recording expires: its chunks are deleted and it is gone.
    for (const key of recording.sourceKeys) memory.objects.delete(key);
    recordingExists = false;
    memory.reads.length = 0;
    expect(await project(true)).toBe(first);
    expect(memory.reads.some((key) => key.includes("/recordings/"))).toBeFalse();
    expect(
      memory.reads.every((key) => /\/retained\/recording-(audio|frame)\./u.test(key)),
    ).toBeTrue();

    // A later model that cannot hear keeps the frames and a short note.
    const unheard = JSON.parse(await project(false)) as Array<{
      output: Array<Record<string, unknown>>;
    }>;
    expect(unheard[0]!.output[1]).toEqual({
      type: "input_text",
      text: expect.stringContaining("cannot take audio input"),
    });
    expect(JSON.stringify(unheard[1])).toBe(JSON.stringify(live[1]));

    // Kept with the chat: no expiry, and never in the person's Files.
    const rows = await admin<Array<{ artifactId: string; expiresAt: Date | null; status: string }>>`
      select artifact_id as "artifactId", retention_expires_at as "expiresAt", status
      from retained_screenshot_artifacts
      where workspace_id = ${fixture.workspaceId}`;
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.expiresAt === null && row.status === "ready")).toBeTrue();
    const listed = await listFilesForSubject(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      subjectId: null,
      limit: 50,
    });
    const excerptIds = new Set(rows.map((row) => row.artifactId));
    expect(listed.files.some((file) => excerptIds.has(file.id))).toBeFalse();

    // Deleting the chat queues the excerpts, and the reaper removes them.
    await deleteSession(fixture);
    const queued = await admin<Array<{ status: string }>>`
      select status from retained_screenshot_artifacts where workspace_id = ${fixture.workspaceId}`;
    expect(queued.map((row) => row.status)).toEqual([
      "cleanup_queued",
      "cleanup_queued",
      "cleanup_queued",
    ]);
    const maintenance = createRetainedScreenshotMaintenanceActivities(
      async () =>
        ({
          db,
          objectStorage: memory.storage,
          observability: { warn() {}, info() {} },
        }) as unknown as ActivityServices,
      { pendingGraceMs: 0, claimTimeoutMs: 0, batchSize: 20 },
    );
    const result = await maintenance.maintainRetainedScreenshots();
    expect(result).toMatchObject({ deleted: 3, retryable: 0 });
    expect(
      (
        await admin`select 1 from retained_screenshot_artifacts where workspace_id = ${fixture.workspaceId}`
      ).length,
    ).toBe(0);
    expect([...memory.objects.keys()].some((key) => key.includes("/retained/"))).toBeFalse();
  }, 180_000);

  test("a workspace's audio retention expires excerpts, which then project as no longer kept", async () => {
    if (!available) return;
    const fixture = await freshTurn();
    const memory = memoryStorage();
    const recording = callRecording(fixture.workspaceId, memory.objects);
    const days = 2;
    const retentionMs = days * 86_400_000;
    const receiptsByCallId = new Map<
      string,
      Array<import("@opengeni/contracts").RetainedArtifactMetadata | null>
    >();
    const tools = createRecordingMediaToolDefinitions({
      offer: { audio: true, frames: true },
      readIndex: async (id) => (id === recording.index.recordingId ? recording.index : null),
      storage: memory.storage,
      ffmpegPath,
      retain: async (callId, excerpts) => {
        receiptsByCallId.set(
          callId,
          await retainRecordingExcerpts({
            db,
            objectStorage: memory.storage,
            ...fixture,
            callId,
            excerpts,
            workspaceQuotaBytes: 16 * 1024 * 1024,
            retentionMs,
          }),
        );
      },
    });
    const tool = (name: string) => tools.find((candidate) => candidate.modelName === name)!;
    const context = (callId: string) =>
      ({
        operationId: crypto.randomUUID(),
        caller: { kind: "model" },
        sourceCallId: callId,
      }) as never;
    const before = Date.now();
    const audio = await tool(RECORDING_AUDIO_TOOL_NAME).execute(
      { recordingId: recording.index.recordingId, from: "0:01", to: "0:03" },
      context("call-audio"),
    );
    const frames = await tool(RECORDING_FRAMES_TOOL_NAME).execute(
      { recordingId: recording.index.recordingId, at: "0:01" },
      context("call-frames"),
    );
    const receipts = [...receiptsByCallId.values()].flat();
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts) {
      expect(receipt?.available).toBeTrue();
      if (!receipt?.available) continue;
      // The receipt in history says when the workspace's retention ends.
      expect(receipt.retention.policy).toBe("session_media");
      const expiresAt = Date.parse(receipt.retention.expiresAt!);
      expect(expiresAt).toBeGreaterThanOrEqual(before + retentionMs);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + retentionMs);
    }
    const live = [
      sdkResultItem("call-audio", RECORDING_AUDIO_TOOL_NAME, audio.content as never),
      sdkResultItem("call-frames", RECORDING_FRAMES_TOOL_NAME, frames.content as never),
    ];
    const durable = compactRetainedScreenshotHistory(live, receiptsByCallId);
    const project = async (now: Date) =>
      JSON.stringify(
        await materializeRetainedScreenshotHistory({
          db,
          objectStorage: memory.storage,
          workspaceId: fixture.workspaceId,
          sessionId: fixture.sessionId,
          history: durable,
          audioInput: true,
          now,
        }),
      );
    // Within the retention every request replays the same bytes.
    expect(await project(new Date())).toBe(JSON.stringify(live));
    // Past it, each excerpt is a short note instead, and no object is read.
    memory.reads.length = 0;
    const later = await project(new Date(Date.now() + (days + 1) * 86_400_000));
    expect(later).not.toContain("base64");
    expect(later).toContain("Audio excerpt");
    expect(later).toContain("Frame");
    expect(
      later.match(
        /is no longer kept\. If its recording is still kept, fetch that stretch from it again\./gu,
      ),
    ).toHaveLength(2);
    expect(memory.reads).toEqual([]);

    // The reaper deletes them once the expiry passes, as it does screenshots.
    await admin`
      update retained_screenshot_artifacts
      set retention_expires_at = now() - interval '1 minute'
      where workspace_id = ${fixture.workspaceId}`;
    const maintenance = createRetainedScreenshotMaintenanceActivities(
      async () =>
        ({
          db,
          objectStorage: memory.storage,
          observability: { warn() {}, info() {} },
        }) as unknown as ActivityServices,
      { pendingGraceMs: 0, claimTimeoutMs: 0, batchSize: 20 },
    );
    const result = await maintenance.maintainRetainedScreenshots();
    expect(result).toMatchObject({ retryable: 0 });
    expect([...memory.objects.keys()].some((key) => key.includes("/retained/"))).toBeFalse();
  }, 180_000);

  test("expiry only moves earlier: a shorter setting or 0 reaches kept excerpts, a longer or unset one revives none", async () => {
    if (!available) return;
    const fixture = await freshTurn();
    const memory = memoryStorage();
    const recording = callRecording(fixture.workspaceId, memory.objects);
    const setAudioDays = async (days: number | null) => {
      if (days === null) {
        await admin`update workspaces set settings = settings - 'recordings' where id = ${fixture.workspaceId}`;
        return;
      }
      await admin`
        update workspaces
        set settings = coalesce(settings, '{}'::jsonb)
          || ${admin.json({ recordings: { retention: { audioDays: days } } })}::jsonb
        where id = ${fixture.workspaceId}`;
    };
    await setAudioDays(5);
    const receiptsByCallId = new Map<
      string,
      Array<import("@opengeni/contracts").RetainedArtifactMetadata | null>
    >();
    const tools = createRecordingMediaToolDefinitions({
      offer: { audio: true, frames: true },
      readIndex: async (id) => (id === recording.index.recordingId ? recording.index : null),
      storage: memory.storage,
      ffmpegPath,
      retain: async (callId, excerpts) => {
        receiptsByCallId.set(
          callId,
          await retainRecordingExcerpts({
            db,
            objectStorage: memory.storage,
            ...fixture,
            callId,
            excerpts,
            workspaceQuotaBytes: 16 * 1024 * 1024,
            retentionMs: 5 * 86_400_000,
          }),
        );
      },
    });
    const tool = (name: string) => tools.find((candidate) => candidate.modelName === name)!;
    const context = (callId: string) =>
      ({
        operationId: crypto.randomUUID(),
        caller: { kind: "model" },
        sourceCallId: callId,
      }) as never;
    const audio = await tool(RECORDING_AUDIO_TOOL_NAME).execute(
      { recordingId: recording.index.recordingId, from: "0:01", to: "0:03" },
      context("call-audio"),
    );
    const frames = await tool(RECORDING_FRAMES_TOOL_NAME).execute(
      { recordingId: recording.index.recordingId, at: "0:01" },
      context("call-frames"),
    );
    const audioId = receiptsByCallId.get("call-audio")?.[0]?.artifactId;
    const frameId = receiptsByCallId.get("call-frames")?.[0]?.artifactId;
    expect(audioId).toBeString();
    expect(frameId).toBeString();
    const audioGone = `[Audio excerpt ${audioId} is no longer kept. If its recording is still kept, fetch that stretch from it again.]`;
    const frameGone = `[Frame ${frameId} is no longer kept. If its recording is still kept, fetch that stretch from it again.]`;
    const live = [
      sdkResultItem("call-audio", RECORDING_AUDIO_TOOL_NAME, audio.content as never),
      sdkResultItem("call-frames", RECORDING_FRAMES_TOOL_NAME, frames.content as never),
    ];
    const durable = compactRetainedScreenshotHistory(live, receiptsByCallId);
    const project = async (now = new Date()) =>
      JSON.stringify(
        await materializeRetainedScreenshotHistory({
          db,
          objectStorage: memory.storage,
          workspaceId: fixture.workspaceId,
          sessionId: fixture.sessionId,
          history: durable,
          audioInput: true,
          now,
        }),
      );
    const maintenance = createRetainedScreenshotMaintenanceActivities(
      async () =>
        ({
          db,
          objectStorage: memory.storage,
          observability: { warn() {}, info() {} },
        }) as unknown as ActivityServices,
      { pendingGraceMs: 0, claimTimeoutMs: 0, batchSize: 20 },
    );
    const reap = () => maintenance.maintainRetainedScreenshots();
    const rows = async () =>
      (
        await admin<{ artifact_id: string; status: string; retention_expires_at: Date | null }[]>`
          select artifact_id, status, retention_expires_at
          from retained_screenshot_artifacts
          where workspace_id = ${fixture.workspaceId}
          order by artifact_id`
      ).map((row) => ({
        id: row.artifact_id,
        status: row.status,
        expiresAt: row.retention_expires_at?.getTime() ?? null,
      }));
    const stored = await rows();
    expect(stored).toHaveLength(2);
    for (const row of stored) {
      expect(row.status).toBe("ready");
      expect(row.expiresAt).toBeGreaterThan(Date.now() + 4 * 86_400_000);
    }
    // Before expiry, every request replays the same bytes.
    const first = await project();
    expect(first).toBe(JSON.stringify(live));
    expect(await project()).toBe(first);
    const sixDays = new Date(Date.now() + 6 * 86_400_000);
    const pastStoredExpiry = (projected: string) => {
      expect(projected).not.toContain("base64");
      expect(projected).toContain(JSON.stringify(audioGone).slice(1, -1));
      expect(projected).toContain(JSON.stringify(frameGone).slice(1, -1));
    };

    // Lengthening, then unsetting, extends nothing: the stored expiry stands.
    for (const days of [30, null] as const) {
      await setAudioDays(days);
      await reap();
      expect(await rows()).toEqual(stored);
      expect(await project()).toBe(first);
      pastStoredExpiry(await project(sixDays));
    }

    // Shortening to 1 day reaches an excerpt kept for 2 days already, at the
    // reaper's next pass, and leaves the newer one.
    await admin`
      update retained_screenshot_artifacts
      set ready_at = now() - interval '2 days'
      where workspace_id = ${fixture.workspaceId} and artifact_id = ${audioId!}`;
    await setAudioDays(1);
    await reap();
    const statusOf = async () =>
      Object.fromEntries((await rows()).map((row) => [row.id, row.status]));
    // The reaper deletes its object and keeps the row as expired, as it does
    // for an expired screenshot.
    expect(await statusOf()).toEqual({ [audioId!]: "expired", [frameId!]: "ready" });
    const shortened = await project();
    expect(shortened).toContain(JSON.stringify(audioGone).slice(1, -1));
    expect(shortened).not.toContain(JSON.stringify(frameGone).slice(1, -1));
    expect(shortened).toContain("data:image/jpeg;base64,");
    expect(await project()).toBe(shortened);

    // Lengthening again never brings the expired excerpt back.
    await setAudioDays(30);
    await reap();
    expect(await project()).toBe(shortened);

    // 0 expires every excerpt the workspace kept; unsetting it afterwards
    // revives none.
    await setAudioDays(0);
    await reap();
    expect(await statusOf()).toEqual({ [audioId!]: "expired", [frameId!]: "expired" });
    const none = await project();
    pastStoredExpiry(none);
    await setAudioDays(null);
    expect(await project()).toBe(none);
    expect([...memory.objects.keys()].some((key) => key.includes("/retained/"))).toBeFalse();
  }, 180_000);

  test("quota eviction frees what expires first; an excerpt kept with its chat counts as 30 days after it was ready", async () => {
    if (!available) return;
    const fixture = await freshTurn();
    const memory = memoryStorage();
    const recording = callRecording(fixture.workspaceId, memory.objects);
    const kept: string[] = [];
    const tools = createRecordingMediaToolDefinitions({
      offer: { audio: true, frames: true },
      readIndex: async (id) => (id === recording.index.recordingId ? recording.index : null),
      storage: memory.storage,
      ffmpegPath,
      retain: async (callId, excerpts) => {
        const receipts = await retainRecordingExcerpts({
          db,
          objectStorage: memory.storage,
          ...fixture,
          callId,
          excerpts,
          workspaceQuotaBytes: 16 * 1024 * 1024,
          retentionMs: null,
        });
        for (const receipt of receipts) if (receipt) kept.push(receipt.artifactId);
      },
    });
    const tool = (name: string) => tools.find((candidate) => candidate.modelName === name)!;
    for (const [index, at] of ["0:01", "0:05", "0:06"].entries()) {
      await tool(RECORDING_FRAMES_TOOL_NAME).execute(
        { recordingId: recording.index.recordingId, at },
        {
          operationId: crypto.randomUUID(),
          caller: { kind: "model" },
          sourceCallId: `frames-${index}`,
        } as never,
      );
    }
    expect(kept).toHaveLength(3);
    const [fresh, oldKept, soon] = kept as [string, string, string];
    // The order looks only at expiry and readiness: one row stands for a
    // screenshot taken just now (30 days left), one for an excerpt kept with
    // its chat for 10 days (no expiry, so 20 days left), one for anything that
    // expires tomorrow.
    await admin`
      update retained_screenshot_artifacts
      set ready_at = now(), retention_expires_at = now() + interval '30 days'
      where workspace_id = ${fixture.workspaceId} and artifact_id = ${fresh}`;
    await admin`
      update retained_screenshot_artifacts
      set ready_at = now() - interval '10 days', retention_expires_at = null
      where workspace_id = ${fixture.workspaceId} and artifact_id = ${oldKept}`;
    await admin`
      update retained_screenshot_artifacts
      set retention_expires_at = now() + interval '1 day'
      where workspace_id = ${fixture.workspaceId} and artifact_id = ${soon}`;
    const sizes = Object.fromEntries(
      (
        await admin<{ artifact_id: string; size_bytes: string }[]>`
          select artifact_id, size_bytes from retained_screenshot_artifacts
          where workspace_id = ${fixture.workspaceId}`
      ).map((row) => [row.artifact_id, Number(row.size_bytes)]),
    );
    const makeRoom = (neededBytes: number) =>
      withRlsContext(
        db,
        { accountId: fixture.accountId, workspaceId: fixture.workspaceId },
        (scoped) =>
          scoped.transaction((tx) =>
            tx.execute(sql`select opengeni_private.make_room_for_retained_screenshot(
              ${fixture.accountId}::uuid, ${fixture.workspaceId}::uuid, ${neededBytes}::bigint)`),
          ),
      );
    const statuses = async () =>
      Object.fromEntries(
        (
          await admin<{ artifact_id: string; status: string }[]>`
            select artifact_id, status from retained_screenshot_artifacts
            where workspace_id = ${fixture.workspaceId}`
        ).map((row) => [row.artifact_id, row.status]),
      );
    await makeRoom(sizes[soon]!);
    expect(await statuses()).toEqual({
      [fresh]: "ready",
      [oldKept]: "ready",
      [soon]: "cleanup_queued",
    });
    // Next goes the excerpt kept with its chat, not the brand-new screenshot.
    await makeRoom(sizes[soon]! + sizes[oldKept]!);
    expect(await statuses()).toEqual({
      [fresh]: "ready",
      [oldKept]: "cleanup_queued",
      [soon]: "cleanup_queued",
    });
  }, 180_000);
});
