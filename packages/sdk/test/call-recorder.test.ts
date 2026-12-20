import { describe, expect, test } from "bun:test";
import { RECORDING_FRAME_KEEPALIVE_MILLISECONDS } from "@opengeni/contracts";
import {
  CALL_RECORDER_AUDIO_TRACK,
  CALL_RECORDER_FRAMES_TRACK,
  CALL_FRAME_KEEPALIVE_MS,
  CALL_FRAME_SIGNATURE_COLUMNS,
  CALL_FRAME_SIGNATURE_ROWS,
  callFrameChanged,
  callFrameSignatureFromRgba,
  callRecorderFrameSize,
  createCallFrameFilter,
  createCallRecorder,
  nativeCallCaptureSources,
  webCallCaptureSources,
  type CallCaptureSink,
  type CallCaptureSources,
  type CallRecorderClient,
  type NativeCallCapture,
} from "../src/call-recorder";

type Uploaded = {
  trackNumber: number;
  chunkNumber: number;
  startMs: number;
  durationMs: number;
  bytes: number;
  recordingId?: string;
  startsRun?: boolean;
};

function harness(
  options: {
    createStatus?: number;
    failPuts?: number;
    maxQueuedBytes?: number;
    /** What the server answers on create: the call's recording (possibly an earlier page's). */
    createResponse?: () => unknown;
    /** Refuse the next reservations as `chunk_conflict` (another page took the numbers). */
    conflicts?: number;
    /** What `chunks/complete` answers (all confirmed by default). */
    complete?: (request: { trackNumber: number; chunkNumbers: number[] }) => {
      uploaded: number[];
      missing: number[];
      refused?: number[];
    };
    /** The first this many `chunks/complete` requests never answer (a stalled network). */
    hangCompletes?: number;
    /** Every `chunks/complete` answers after this many real milliseconds (a slow link). */
    completeDelayMs?: number;
    /** Chunk numbers the server already holds: the reservation answers `uploaded: true`. */
    storedChunks?: number[];
    uploadStalledMs?: number;
    uploadTimeoutMs?: number;
  } = {},
) {
  let clock = 1_000_000;
  const uploaded: Uploaded[] = [];
  const pending = new Map<string, Omit<Uploaded, "bytes">>();
  let conflicts = options.conflicts ?? 0;
  const created: unknown[] = [];
  const completes: Array<{ trackNumber: number; chunkNumbers: number[] }> = [];
  const sleeps: number[] = [];
  let failPuts = options.failPuts ?? 0;
  let hangCompletes = options.hangCompletes ?? 0;
  let createCalls = 0;
  // Each state the recorder reported, in order, without repeats.
  const states: string[] = [];
  const client: CallRecorderClient = {
    async createCallRecording(_workspaceId, _sessionId, _realtimeId, request) {
      createCalls += 1;
      if (options.createStatus)
        throw Object.assign(new Error("refused"), { status: options.createStatus });
      created.push(request);
      return (options.createResponse?.() ?? {
        recording: {},
        elapsedMilliseconds: request.startedMillisecondsAgo ?? 0,
        created: true,
      }) as never;
    },
    async createRecordingUploads(_workspaceId, recordingId, request) {
      if (conflicts > 0) {
        conflicts -= 1;
        throw Object.assign(new Error("conflict"), {
          status: 409,
          details: { code: "chunk_conflict" },
        });
      }
      return {
        uploads: request.chunks.map((chunk) => {
          if (options.storedChunks?.includes(chunk.chunkNumber)) {
            return { chunkNumber: chunk.chunkNumber, uploaded: true, url: null, headers: {} };
          }
          const url = `https://storage.example.test/${request.trackNumber}/${chunk.chunkNumber}`;
          pending.set(url, {
            trackNumber: request.trackNumber,
            chunkNumber: chunk.chunkNumber,
            startMs: chunk.startMilliseconds,
            durationMs: chunk.durationMilliseconds,
            ...(recordingId === "77777777-7777-4777-8777-777777777777" ? {} : { recordingId }),
            ...(chunk.startsRun ? { startsRun: true } : {}),
          });
          return { chunkNumber: chunk.chunkNumber, uploaded: false, url, headers: {} };
        }),
      } as never;
    },
    async completeRecordingChunks(_workspaceId, _recordingId, request) {
      completes.push(request);
      if (hangCompletes > 0) {
        hangCompletes -= 1;
        return await new Promise<never>(() => undefined);
      }
      if (options.completeDelayMs) {
        await new Promise((done) => setTimeout(done, options.completeDelayMs));
      }
      return (options.complete?.(request) ?? {
        uploaded: request.chunkNumbers,
        missing: [],
        refused: [],
      }) as never;
    },
  };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (failPuts > 0) {
      failPuts -= 1;
      return new Response(null, { status: 503 });
    }
    const meta = pending.get(url)!;
    uploaded.push({ ...meta, bytes: (init.body as Uint8Array).byteLength });
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  let sink: CallCaptureSink | null = null;
  const events: string[] = [];
  const sources: CallCaptureSources = {
    audio(_microphone, next) {
      sink = next;
      events.push("audio:start");
      return {
        mimeType: "audio/webm;codecs=opus",
        restart: () => events.push("audio:restart"),
        setMuted: (muted) => events.push(`audio:muted:${muted}`),
        stop: async () => {
          events.push("audio:stop");
        },
      };
    },
    frames(_track, next) {
      sink = next;
      events.push("frames:start");
      return { stop: () => events.push("frames:stop") };
    },
  };
  const recorder = createCallRecorder({
    client,
    workspaceId: "workspace",
    sessionId: "session",
    realtimeId: "call",
    microphone: {} as MediaStream,
    sources,
    randomUUID: () => "77777777-7777-4777-8777-777777777777",
    now: () => clock,
    fetch: fetchImpl,
    // Instant backoff that still yields to the event loop.
    sleep: (milliseconds) => {
      sleeps.push(milliseconds);
      return new Promise<void>((done) => setTimeout(done, 0));
    },
    ...(options.maxQueuedBytes ? { maxQueuedBytes: options.maxQueuedBytes } : {}),
    ...(options.uploadStalledMs ? { uploadStalledMs: options.uploadStalledMs } : {}),
    ...(options.uploadTimeoutMs ? { uploadTimeoutMs: options.uploadTimeoutMs } : {}),
    onChange: (snapshot) => {
      if (states.at(-1) !== snapshot.state) states.push(snapshot.state);
    },
  });
  return {
    recorder,
    uploaded,
    created,
    completes,
    sleeps,
    events,
    states,
    createCalls: () => createCalls,
    conflictNext: () => {
      conflicts += 1;
    },
    sink: () => sink!,
    advance: (milliseconds: number) => {
      clock += milliseconds;
    },
  };
}

const bytes = (length: number) => new Uint8Array(length).fill(7);

async function until(condition: () => boolean): Promise<void> {
  for (let tick = 0; tick < 500 && !condition(); tick += 1) {
    await new Promise((done) => setTimeout(done, 1));
  }
  expect(condition()).toBeTrue();
}

describe("call recorder", () => {
  test("creates the recording, uploads audio and frames on the call clock, and flushes on stop", async () => {
    const h = harness();
    h.advance(5_000);
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    h.recorder.setVideoTrack({} as MediaStreamTrack);
    h.sink().frame({ bytes: bytes(40), atMs: h.sink().clockMs() });
    h.advance(5_000);
    h.sink().audio({ bytes: bytes(100), startMs: 5_000, durationMs: 5_000 });
    await h.recorder.stop();
    expect(h.created).toEqual([
      {
        recordingId: "77777777-7777-4777-8777-777777777777",
        audioMimeType: "audio/webm;codecs=opus",
        // Only a duration: how long this page had been capturing.
        startedMillisecondsAgo: 0,
      },
    ]);
    expect(h.uploaded.filter((item) => item.trackNumber === CALL_RECORDER_AUDIO_TRACK)).toEqual([
      { trackNumber: 0, chunkNumber: 0, startMs: 0, durationMs: 5_000, bytes: 100 },
      { trackNumber: 0, chunkNumber: 1, startMs: 5_000, durationMs: 5_000, bytes: 100 },
    ]);
    expect(h.uploaded.filter((item) => item.trackNumber === CALL_RECORDER_FRAMES_TRACK)).toEqual([
      // The first frame of a share begins a run.
      { trackNumber: 1, chunkNumber: 0, startMs: 5_000, durationMs: 0, bytes: 40, startsRun: true },
    ]);
    expect(h.recorder.snapshot()).toMatchObject({
      state: "stopped",
      uploadedChunks: 3,
      droppedChunks: 0,
    });
    expect(h.events).toEqual([
      "audio:start",
      "audio:muted:false",
      "frames:start",
      "frames:stop",
      "audio:stop",
    ]);
  });

  test("a refused create (4xx) stops quietly and keeps nothing", async () => {
    const h = harness({ createStatus: 403 });
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    await h.recorder.stop();
    expect(h.createCalls()).toBe(1);
    expect(h.uploaded).toEqual([]);
    expect(h.recorder.snapshot()).toMatchObject({ state: "failed", queuedBytes: 0 });
    expect(h.recorder.clockMs()).toBeNull();
  });

  test("failed uploads are retried, and a full queue drops frames before audio", async () => {
    const retried = harness({ failPuts: 2 });
    retried.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    await retried.recorder.stop();
    expect(retried.uploaded).toHaveLength(1);
    expect(retried.recorder.snapshot().droppedChunks).toBe(0);

    // Every upload fails: chunks are given up on and counted as gaps; a lost
    // audio chunk starts a new decodable run.
    const failing = harness({ failPuts: 1_000 });
    failing.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    // While the call goes on, every attempt fails and the chunk is given up on.
    for (let tick = 0; tick < 200 && failing.recorder.snapshot().droppedChunks === 0; tick += 1) {
      await new Promise((done) => setTimeout(done, 1));
    }
    expect(failing.events).toContain("audio:restart");
    await failing.recorder.stop();
    expect(failing.uploaded).toEqual([]);
    expect(failing.recorder.snapshot().droppedChunks).toBe(1);
  });

  test("over the queue bound the oldest frame goes first", async () => {
    const h = harness({ maxQueuedBytes: 250 });
    h.recorder.setVideoTrack({} as MediaStreamTrack);
    // Synchronously, before any upload settles.
    h.sink().frame({ bytes: bytes(100), atMs: 0 });
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    h.sink().frame({ bytes: bytes(100), atMs: 1_000 });
    await h.recorder.stop();
    expect(h.recorder.snapshot().droppedChunks).toBe(1);
    expect(h.uploaded.map((item) => [item.trackNumber, item.startMs])).toEqual(
      expect.arrayContaining([
        [0, 0],
        [1, 1_000],
      ]),
    );
    expect(h.uploaded.some((item) => item.trackNumber === 1 && item.startMs === 0)).toBeFalse();
  });

  test("mute reaches the capture, and a new microphone continues the same clock", async () => {
    const h = harness();
    h.recorder.setMuted(true);
    // No clock until the server has the recording.
    expect(h.recorder.clockMs()).toBeNull();
    await until(() => h.recorder.snapshot().state === "recording");
    h.advance(3_000);
    h.recorder.setMicrophone({} as MediaStream);
    expect(h.recorder.clockMs()).toBe(3_000);
    await h.recorder.stop();
    expect(h.events).toEqual([
      "audio:start",
      "audio:muted:false",
      "audio:muted:true",
      "audio:stop",
      "audio:start",
      "audio:muted:true",
      "audio:stop",
    ]);
  });
});

describe("a call's recording found again", () => {
  test("a reloaded page continues the server's recording: its id, its clock and its chunk numbers", async () => {
    const earlier = "88888888-8888-4888-8888-888888888888";
    const h = harness({
      createResponse: () => ({
        recording: {
          id: earlier,
          tracks: [
            { trackNumber: 0, nextChunkNumber: 12 },
            { trackNumber: 1, nextChunkNumber: 40 },
          ],
        },
        // The first page started a minute before this one.
        elapsedMilliseconds: 60_000,
        created: false,
      }),
    });
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000, startsRun: true });
    h.recorder.setVideoTrack({} as MediaStreamTrack);
    h.sink().frame({ bytes: bytes(40), atMs: 2_000 });
    await until(() => h.recorder.snapshot().uploadedChunks === 2);
    expect(h.recorder.recordingId).toBe(earlier);
    expect(h.recorder.snapshot().recordingId).toBe(earlier);
    h.advance(5_000);
    expect(h.recorder.clockMs()).toBe(65_000);
    await h.recorder.stop();
    expect(h.uploaded).toEqual([
      {
        trackNumber: 0,
        chunkNumber: 12,
        startMs: 60_000,
        durationMs: 5_000,
        bytes: 100,
        recordingId: earlier,
        startsRun: true,
      },
      {
        trackNumber: 1,
        chunkNumber: 40,
        startMs: 62_000,
        durationMs: 0,
        bytes: 40,
        recordingId: earlier,
        startsRun: true,
      },
    ]);
  });

  test("after numbers another page took, queued audio starts a new run under the server's next ones", async () => {
    let next = 0;
    const h = harness({
      conflicts: 1,
      createResponse: () => ({
        recording: { tracks: [{ trackNumber: 0, nextChunkNumber: next }] },
        elapsedMilliseconds: 0,
        created: next === 0,
      }),
    });
    await until(() => h.recorder.snapshot().state === "recording");
    // Meanwhile a second page reserved 0..6.
    next = 7;
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000, startsRun: true });
    h.sink().audio({ bytes: bytes(100), startMs: 5_000, durationMs: 5_000 });
    // The old run's audio is gone (its numbers are), and a new run starts.
    await until(() => h.events.includes("audio:restart"));
    expect(h.events.filter((event) => event === "audio:restart")).toHaveLength(1);
    h.sink().audio({ bytes: bytes(100), startMs: 10_000, durationMs: 5_000, startsRun: true });
    await h.recorder.stop();
    expect(h.createCalls()).toBe(2);
    expect(h.uploaded.map((item) => [item.chunkNumber, item.startMs, item.startsRun])).toEqual([
      [7, 10_000, true],
    ]);
    expect(h.recorder.snapshot()).toMatchObject({ droppedChunks: 2, uploadedChunks: 1 });
  });

  test("frames another page's numbers refused go again under new ones, the first starting a run", async () => {
    let next = 0;
    const h = harness({
      conflicts: 0,
      createResponse: () => ({
        recording: { tracks: [{ trackNumber: 1, nextChunkNumber: next }] },
        elapsedMilliseconds: 0,
        created: next === 0,
      }),
    });
    await until(() => h.recorder.snapshot().state === "recording");
    h.recorder.setVideoTrack({} as MediaStreamTrack);
    h.sink().frame({ bytes: bytes(40), atMs: 0 });
    await until(() => h.recorder.snapshot().uploadedChunks === 1);
    next = 30;
    h.conflictNext();
    h.sink().frame({ bytes: bytes(40), atMs: 1_000 });
    await h.recorder.stop();
    expect(
      h.uploaded.map((item) => [item.chunkNumber, item.startMs, item.startsRun === true]),
    ).toEqual([
      [0, 0, true],
      [30, 1_000, true],
    ]);
    expect(h.events).not.toContain("audio:restart");
  });

  test("uploads that keep failing show as interrupted until one goes through", async () => {
    const states: string[] = [];
    const h = harness({ failPuts: 3 });
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    await until(() => h.recorder.snapshot().uploadedChunks === 1);
    states.push(h.recorder.snapshot().state);
    await h.recorder.stop();
    expect(states).toEqual(["recording"]);
    const seen = new Set<string>();
    const watched = harness({ failPuts: 1_000 });
    watched.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    await until(() => {
      seen.add(watched.recorder.snapshot().state);
      return watched.recorder.snapshot().state === "interrupted";
    });
    await watched.recorder.stop();
    expect(seen.has("interrupted")).toBeTrue();
  });

  test("a new share, or a lost frame, begins a new run of frames", async () => {
    const shares = harness();
    shares.recorder.setVideoTrack({} as MediaStreamTrack);
    shares.sink().frame({ bytes: bytes(40), atMs: 0 });
    shares.sink().frame({ bytes: bytes(40), atMs: 1_000 });
    shares.recorder.setVideoTrack({} as MediaStreamTrack);
    shares.sink().frame({ bytes: bytes(40), atMs: 9_000 });
    await shares.recorder.stop();
    expect(shares.uploaded.map((item) => [item.startMs, item.startsRun === true])).toEqual([
      [0, true],
      [1_000, false],
      [9_000, true],
    ]);

    const lossy = harness({ maxQueuedBytes: 250 });
    lossy.recorder.setVideoTrack({} as MediaStreamTrack);
    lossy.sink().frame({ bytes: bytes(40), atMs: 0 });
    await until(() => lossy.recorder.snapshot().uploadedChunks === 1);
    // Three frames at once over the bound: the first is already being sent,
    // so the next oldest is dropped, and the frame after it begins a run.
    for (const atMs of [1_000, 2_000, 3_000]) lossy.sink().frame({ bytes: bytes(100), atMs });
    await lossy.recorder.stop();
    expect(lossy.recorder.snapshot().droppedChunks).toBe(1);
    expect(lossy.uploaded.map((item) => [item.startMs, item.startsRun === true])).toEqual([
      [0, true],
      [1_000, false],
      [3_000, true],
    ]);
  });
});

describe("chunks the server does not confirm", () => {
  test("a refused chunk is dropped at once and counted, and never sent again", async () => {
    const h = harness({
      complete: (request) =>
        request.trackNumber === CALL_RECORDER_FRAMES_TRACK
          ? { uploaded: [], missing: [], refused: request.chunkNumbers }
          : { uploaded: request.chunkNumbers, missing: [], refused: [] },
    });
    h.recorder.setVideoTrack({} as MediaStreamTrack);
    h.sink().frame({ bytes: bytes(40), atMs: 0 });
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    await h.recorder.stop();
    expect(h.completes.filter((item) => item.trackNumber === CALL_RECORDER_FRAMES_TRACK)).toEqual([
      { trackNumber: 1, chunkNumbers: [0] },
    ]);
    expect(h.recorder.snapshot()).toMatchObject({
      state: "stopped",
      uploadedChunks: 1,
      droppedChunks: 1,
      refusedChunks: 1,
      queuedBytes: 0,
    });
    // A refused frame breaks nothing for audio.
    expect(h.events).not.toContain("audio:restart");
  });

  test("an unconfirmed chunk is a failed attempt: it backs off and is dropped after the last one", async () => {
    const h = harness({
      complete: (request) => ({ uploaded: [], missing: request.chunkNumbers, refused: [] }),
    });
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    await until(() => h.recorder.snapshot().droppedChunks === 1);
    // Six attempts, not a tight loop, each followed by a longer wait.
    expect(h.completes).toHaveLength(6);
    expect(h.sleeps.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 15_000]);
    expect(h.events).toContain("audio:restart");
    await h.recorder.stop();
    expect(h.completes).toHaveLength(6);
    expect(h.recorder.snapshot()).toMatchObject({ uploadedChunks: 0, queuedBytes: 0 });
  });

  test("an upload with no answer shows as interrupted and fails its attempt instead of waiting for ever", async () => {
    const h = harness({ hangCompletes: 1, uploadStalledMs: 20, uploadTimeoutMs: 120 });
    await until(() => h.recorder.snapshot().state === "recording");
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    // No answer, no error: the mark says so before the request is given up.
    await until(() => h.recorder.snapshot().state === "interrupted");
    expect(h.completes).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    // Given up as a failed attempt, backed off, sent again and confirmed.
    await until(() => h.recorder.snapshot().uploadedChunks === 1);
    expect(h.sleeps).toEqual([1_000]);
    expect(h.completes).toHaveLength(2);
    expect(h.recorder.snapshot()).toMatchObject({
      state: "recording",
      droppedChunks: 0,
      queuedBytes: 0,
    });
    await h.recorder.stop();
  });

  test("a slow but working link stays interrupted until uploads keep up again, without flickering", async () => {
    // Every answer comes after the stall threshold, but it does come.
    const h = harness({ completeDelayMs: 60, uploadStalledMs: 20, uploadTimeoutMs: 5_000 });
    await until(() => h.recorder.snapshot().state === "recording");
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    await until(() => h.recorder.snapshot().state === "interrupted");
    // More audio arrives while that answer is still on its way.
    h.sink().audio({ bytes: bytes(100), startMs: 5_000, durationMs: 5_000 });
    await until(() => h.recorder.snapshot().uploadedChunks === 1);
    // The first went through slowly with more waiting: still interrupted.
    expect(h.recorder.snapshot().state).toBe("interrupted");
    // The second, also slow, empties the queue: recording again.
    await until(() => h.recorder.snapshot().uploadedChunks === 2);
    expect(h.recorder.snapshot().state).toBe("recording");
    // One interruption, one recovery: no toggle per batch.
    expect(h.states).toEqual(["recording", "interrupted", "recording"]);
    expect(h.recorder.snapshot()).toMatchObject({ droppedChunks: 0, queuedBytes: 0 });
    await h.recorder.stop();
  });

  test("a chunk the server already holds is settled at once, never sent again or counted lost", async () => {
    const h = harness({
      storedChunks: [0],
      // Were it asked to confirm it again, it would say missing.
      complete: (request) => ({ uploaded: [], missing: request.chunkNumbers, refused: [] }),
    });
    await until(() => h.recorder.snapshot().state === "recording");
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    await until(() => h.recorder.snapshot().uploadedChunks === 1);
    expect(h.uploaded).toHaveLength(0);
    expect(h.completes).toHaveLength(0);
    expect(h.events).not.toContain("audio:restart");
    expect(h.recorder.snapshot()).toMatchObject({
      state: "recording",
      droppedChunks: 0,
      queuedBytes: 0,
    });
    await h.recorder.stop();
  });

  test("once stopping, uploads end at the flush deadline and nothing runs on", async () => {
    let advance: (milliseconds: number) => void = () => undefined;
    const h = harness({
      complete: (request) => {
        // Every round trip takes a second of the flush.
        advance(1_000);
        return { uploaded: [], missing: request.chunkNumbers, refused: [] };
      },
    });
    advance = h.advance;
    await until(() => h.recorder.snapshot().state === "recording");
    h.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
    h.sink().audio({ bytes: bytes(100), startMs: 5_000, durationMs: 5_000 });
    await h.recorder.stop({ flushTimeoutMs: 2_500 });
    const rounds = h.completes.length;
    expect(rounds).toBeLessThanOrEqual(4);
    // Long after stop, the pump has ended: no further rounds.
    for (let tick = 0; tick < 50; tick += 1) await new Promise((done) => setTimeout(done, 1));
    expect(h.completes.length).toBe(rounds);
    expect(h.recorder.snapshot()).toMatchObject({
      state: "stopped",
      uploadedChunks: 0,
      droppedChunks: 2,
      queuedBytes: 0,
    });
  });
});

describe("the call clock with a device clock that is off", () => {
  const skews = [
    ["slow", -60 * 60_000],
    ["fast", 60 * 60_000],
  ] as const;
  for (const [name, skew] of skews) {
    test(`a device clock an hour ${name} moves nothing, on the creating page and on an adopting one`, async () => {
      const realNow = Date.now;
      Date.now = () => realNow() + skew;
      try {
        // Creating page: only how long it has captured crosses the wire.
        const creating = harness();
        creating.advance(5_000);
        creating.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
        await until(() => creating.recorder.snapshot().uploadedChunks === 1);
        expect(creating.created).toEqual([expect.objectContaining({ startedMillisecondsAgo: 0 })]);
        expect(JSON.stringify(creating.created)).not.toContain("startedAt");
        expect(creating.recorder.clockMs()).toBe(5_000);
        expect(creating.uploaded.map((item) => item.startMs)).toEqual([0]);
        await creating.recorder.stop();

        // Adopting page (a reload 90 s into the call): anchored to the
        // server's elapsed time, whatever the device's wall clock says.
        const adopting = harness({
          createResponse: () => ({
            recording: { id: "99999999-9999-4999-8999-999999999999", tracks: [] },
            elapsedMilliseconds: 90_000,
            created: false,
          }),
        });
        await until(() => adopting.recorder.snapshot().state === "recording");
        adopting.advance(5_000);
        adopting.sink().audio({ bytes: bytes(100), startMs: 0, durationMs: 5_000 });
        await until(() => adopting.recorder.snapshot().uploadedChunks === 1);
        expect(adopting.recorder.clockMs()).toBe(95_000);
        expect(adopting.uploaded.map((item) => item.startMs)).toEqual([90_000]);
        await adopting.recorder.stop();
      } finally {
        Date.now = realNow;
      }
    });
  }
});

describe("web audio capture", () => {
  test("a new run overlaps the old one, and every run stays whole in chunk order", async () => {
    type Fake = {
      state: string;
      ondataavailable: ((event: { data: unknown }) => void) | null;
      onstop: (() => void) | null;
      emit(label: string): void;
      stop(): void;
      start(): void;
    };
    const recorders: Fake[] = [];
    class FakeRecorder implements Fake {
      state = "inactive";
      ondataavailable: Fake["ondataavailable"] = null;
      onstop: Fake["onstop"] = null;
      static isTypeSupported = () => true;
      constructor() {
        recorders.push(this);
      }
      start() {
        this.state = "recording";
      }
      emit(label: string) {
        const encoded = new TextEncoder().encode(label);
        this.ondataavailable?.({
          data: { size: encoded.byteLength, arrayBuffer: async () => encoded.buffer },
        });
      }
      stop() {
        this.state = "inactive";
        this.emit(`final-${recorders.indexOf(this)}`);
        queueMicrotask(() => this.onstop?.());
      }
    }
    const globals = globalThis as Record<string, unknown>;
    const saved = { MediaRecorder: globals.MediaRecorder, MediaStream: globals.MediaStream };
    globals.MediaRecorder = FakeRecorder;
    globals.MediaStream = class FakeStream {
      getTracks() {
        return [];
      }
    };
    try {
      let clock = 0;
      const chunks: Array<{ label: string; startMs: number; startsRun: boolean }> = [];
      const sink: CallCaptureSink = {
        clockMs: () => clock,
        audio: (chunk) =>
          chunks.push({
            label: new TextDecoder().decode(chunk.bytes),
            startMs: chunk.startMs,
            startsRun: chunk.startsRun === true,
          }),
        frame: () => {},
      };
      const track = { clone: () => ({ stop() {}, enabled: true }) };
      const capture = webCallCaptureSources({ runMs: 1e9, runOverlapMs: 5 }).audio(
        { getAudioTracks: () => [track] } as unknown as MediaStream,
        sink,
      )!;
      clock = 5_000;
      recorders[0]!.emit("a1");
      clock = 9_000;
      capture.restart!();
      clock = 9_500;
      // The new run's first chunk arrives before the old run's last one.
      recorders[1]!.emit("b1");
      await new Promise((done) => setTimeout(done, 20));
      clock = 14_000;
      recorders[1]!.emit("b2");
      await capture.stop();
      expect(chunks).toEqual([
        { label: "a1", startMs: 0, startsRun: true },
        // The old run went on for its overlap after the new one started at 9 s.
        { label: "final-0", startMs: 5_000, startsRun: false },
        { label: "b1", startMs: 9_000, startsRun: true },
        { label: "b2", startMs: 9_500, startsRun: false },
        { label: "final-1", startMs: 14_000, startsRun: false },
      ]);
    } finally {
      globals.MediaRecorder = saved.MediaRecorder;
      globals.MediaStream = saved.MediaStream;
    }
  });
});

describe("native capture sources", () => {
  test("frames fit within 720p either way up and are never scaled up", () => {
    expect(callRecorderFrameSize(1920, 1080)).toEqual({ width: 1280, height: 720 });
    expect(callRecorderFrameSize(1080, 1920)).toEqual({ width: 720, height: 1280 });
    expect(callRecorderFrameSize(2560, 1600)).toEqual({ width: 1152, height: 720 });
    expect(callRecorderFrameSize(3840, 1080)).toEqual({ width: 1280, height: 360 });
    expect(callRecorderFrameSize(640, 480)).toEqual({ width: 640, height: 480 });
  });

  test("native chunks are placed back to back on the call clock", () => {
    let onChunk: ((bytes: Uint8Array) => void) | null = null;
    let onFrame: ((bytes: Uint8Array) => void) | null = null;
    const native: NativeCallCapture = {
      audioMimeType: "audio/aac",
      startAudio: (options) => {
        onChunk = options.onChunk;
      },
      setAudioMuted: () => {},
      stopAudio: async () => {},
      startFrames: (options) => {
        expect(options).toMatchObject({ intervalMs: 1_000, maxLongSide: 1_280, maxShortSide: 720 });
        onFrame = options.onFrame;
      },
      stopFrames: () => {},
    };
    let clock = 2_000;
    const audio: Array<{ startMs: number; durationMs: number }> = [];
    const frames: number[] = [];
    const sink: CallCaptureSink = {
      clockMs: () => clock,
      audio: (chunk) => audio.push({ startMs: chunk.startMs, durationMs: chunk.durationMs }),
      frame: (frame) => frames.push(frame.atMs),
    };
    const sources = nativeCallCaptureSources(native);
    expect(sources.audio({} as MediaStream, sink)?.mimeType).toBe("audio/aac");
    clock = 7_000;
    onChunk!(bytes(10));
    clock = 12_050;
    onChunk!(bytes(10));
    expect(audio).toEqual([
      { startMs: 2_000, durationMs: 5_000 },
      { startMs: 7_000, durationMs: 5_050 },
    ]);
    sources.frames!({} as MediaStreamTrack, sink);
    onFrame!(bytes(5));
    expect(frames).toEqual([12_050]);
  });

  test("native chunks that say how much audio they hold stay back to back through delivery jitter", () => {
    let onChunk: ((bytes: Uint8Array, info?: { durationMs?: number }) => void) | null = null;
    const native: NativeCallCapture = {
      audioMimeType: "audio/aac",
      startAudio: (options) => {
        onChunk = options.onChunk;
      },
      setAudioMuted: () => {},
      stopAudio: async () => {},
      startFrames: () => {},
      stopFrames: () => {},
    };
    let clock = 1_000;
    const audio: Array<{ startMs: number; durationMs: number }> = [];
    const sink: CallCaptureSink = {
      clockMs: () => clock,
      audio: (chunk) => audio.push({ startMs: chunk.startMs, durationMs: chunk.durationMs }),
      frame: () => {},
    };
    nativeCallCaptureSources(native).audio({} as MediaStream, sink);
    // Arrives a little after its 5 s of audio: still back to back.
    clock = 6_080;
    onChunk!(bytes(10), { durationMs: 5_000 });
    // Handed over 80 ms late, then on time: no gap and no drift.
    clock = 11_080;
    onChunk!(bytes(10), { durationMs: 5_000 });
    clock = 16_000;
    onChunk!(bytes(10), { durationMs: 5_000 });
    // The line went quiet for 20 s (an interruption): a gap, then 5 s.
    clock = 41_100;
    onChunk!(bytes(10), { durationMs: 5_000 });
    // Late delivery never overlaps the previous chunk.
    clock = 44_000;
    onChunk!(bytes(10), { durationMs: 5_000 });
    expect(audio).toEqual([
      { startMs: 1_000, durationMs: 5_000 },
      { startMs: 6_000, durationMs: 5_000 },
      { startMs: 11_000, durationMs: 5_000 },
      { startMs: 36_100, durationMs: 5_000 },
      { startMs: 41_100, durationMs: 5_000 },
    ]);
  });
});

/** A 1280x720 RGBA image of one grey, with an optional darker block. */
function screen(grey: number, block?: { x: number; y: number; width: number; height: number }) {
  const width = 1280;
  const height = 720;
  const data = new Uint8ClampedArray(width * height * 4).fill(grey);
  if (block) {
    for (let y = block.y; y < block.y + block.height; y += 1) {
      for (let x = block.x; x < block.x + block.width; x += 1) {
        const at = (y * width + x) * 4;
        data[at] = data[at + 1] = data[at + 2] = 20;
      }
    }
  }
  return callFrameSignatureFromRgba(data, width, height);
}

describe("unchanged frames", () => {
  test("a signature tells a still picture from a small real change", () => {
    const still = screen(200);
    expect(still).toHaveLength(CALL_FRAME_SIGNATURE_COLUMNS * CALL_FRAME_SIGNATURE_ROWS);
    expect(callFrameChanged(still, screen(200))).toBeFalse();
    // Encoder or sensor noise of a few levels is no change.
    expect(callFrameChanged(still, screen(203))).toBeFalse();
    // A line of text, about 300x14 pixels, is.
    expect(callFrameChanged(still, screen(200, { x: 100, y: 300, width: 300, height: 14 }))).toBe(
      true,
    );
    // So is a cursor-sized mark.
    expect(callFrameChanged(still, screen(200, { x: 640, y: 360, width: 16, height: 16 }))).toBe(
      true,
    );
  });

  test("a still picture goes up once, then at the keep-alive, and its last frame when sharing stops", () => {
    // The server's frame picker relies on the same keep-alive.
    expect(CALL_FRAME_KEEPALIVE_MS).toBe(RECORDING_FRAME_KEEPALIVE_MILLISECONDS);
    const sent: number[] = [];
    const filter = createCallFrameFilter((frame) => sent.push(frame.atMs));
    const still = screen(200);
    const changed = screen(200, { x: 100, y: 300, width: 300, height: 14 });
    for (let atMs = 0; atMs <= 12_000; atMs += 1_000) {
      filter.offer({ bytes: bytes(1), atMs, signature: atMs < 12_000 ? still : changed });
    }
    // 0 s first, 10 s keep-alive, 12 s changed.
    expect(sent).toEqual([0, 10_000, 12_000]);
    filter.offer({ bytes: bytes(1), atMs: 13_000, signature: changed });
    filter.offer({ bytes: bytes(1), atMs: 14_000, signature: changed });
    // 1-9 s, 11 s, 13 s and 14 s were held back.
    expect(filter.skipped()).toBe(12);
    filter.flush();
    // Sharing stopped at 14 s: the picture is known up to then.
    expect(sent).toEqual([0, 10_000, 12_000, 14_000]);
    filter.flush();
    expect(sent).toHaveLength(4);
    // Without a signature every frame goes up.
    filter.offer({ bytes: bytes(1), atMs: 20_000 });
    filter.offer({ bytes: bytes(1), atMs: 21_000 });
    expect(sent).toEqual([0, 10_000, 12_000, 14_000, 20_000, 21_000]);
  });

  test("native frames with a signature skip an unchanged picture; frame chunk numbers stay consecutive", async () => {
    let onFrame: ((bytes: Uint8Array, info?: { signature?: Uint8Array }) => void) | null = null;
    let stopped = false;
    const native: NativeCallCapture = {
      audioMimeType: "audio/aac",
      startAudio: () => {},
      setAudioMuted: () => {},
      stopAudio: async () => {},
      startFrames: (options) => {
        onFrame = options.onFrame;
      },
      stopFrames: () => {
        stopped = true;
      },
    };
    let clock = 0;
    const frames: number[] = [];
    const sink: CallCaptureSink = {
      clockMs: () => clock,
      audio: () => {},
      frame: (frame) => frames.push(frame.atMs),
    };
    const capture = nativeCallCaptureSources(native).frames!({} as MediaStreamTrack, sink)!;
    const still = screen(90);
    for (clock = 0; clock < 5_000; clock += 1_000) onFrame!(bytes(4), { signature: still });
    expect(frames).toEqual([0]);
    capture.stop();
    expect(stopped).toBeTrue();
    expect(frames).toEqual([0, 4_000]);
  });
});
