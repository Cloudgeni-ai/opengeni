import { describe, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import type {
  CompleteRecordingChunksRequest,
  CreateRecordingRequest,
  CreateRecordingUploadsRequest,
  FinalizeRecordingRequest,
} from "@opengeni/contracts";
import {
  audioFileCreatedAt,
  audioFileDurationMilliseconds,
  createIndexedDbRecordingChunkStore,
  createMemoryRecordingChunkStore,
  desktopSystemAudioSource,
  discardLocalRecordingsOf,
  localRecordingsOf,
  RECORDING_AUDIO_UPLOAD_PIECE_BYTES,
  RECORDING_STORAGE_UNREACHABLE_FAILURES,
  RecorderCaptureError,
  RecordingUploader,
  recordingStorageUnreachable,
  sha256Hex,
  uploadRecordingAudio,
  type RecordingChunk,
  type RecordingUploadStatus,
  type RecordingTransport,
} from "../src/recordings";
import type { DesktopBridge } from "../src/desktop-bridge";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const RECORDING = "22222222-2222-4222-8222-222222222222";

/** An in-memory server with the recording API's contract, plus a fake storage. */
function fakeServer() {
  const stored = new Map<string, Uint8Array>();
  const reserved = new Map<string, { sha256: string; byteLength: number; uploaded: boolean }>();
  const state = {
    created: 0,
    finalized: null as FinalizeRecordingRequest | null,
    deleted: false,
    capturing: true,
    /** The server already ended the recording without this device (it went quiet too long). */
    endedWithoutDevice: false,
    putFailures: 0,
    dropStorageOnce: false,
    refuse: null as null | { status: number; code: string },
    calls: [] as string[],
    createdTitle: undefined as string | undefined,
    createdTitleSource: undefined as string | undefined,
    /** A title the server names an unnamed or app-named recording with, as from a calendar event. */
    calendarTitle: undefined as string | undefined,
    titles: [] as string[],
  };
  const key = (track: number, chunk: number) => `${track}/${chunk}`;
  const refusal = () => {
    if (!state.refuse) return;
    const error = Object.assign(new Error(`refused ${state.refuse.code}`), {
      status: state.refuse.status,
      retryable: false,
      details: { code: state.refuse.code },
    });
    throw error;
  };
  const client: RecordingTransport = {
    async createRecording(_workspaceId: string, request: CreateRecordingRequest) {
      state.calls.push("create");
      refusal();
      state.created += 1;
      state.createdTitle = request.title;
      state.createdTitleSource = request.titleSource;
      const fromCalendar =
        state.calendarTitle !== undefined &&
        (request.title === undefined || request.titleSource === "app");
      return {
        id: request.recordingId,
        ...(fromCalendar
          ? { title: state.calendarTitle, titleSource: "calendar" }
          : request.title
            ? {
                title: request.title,
                titleSource: request.titleSource ?? "person",
              }
            : { title: "Recording", titleSource: "default" }),
      } as never;
    },
    async createRecordingUploads(
      _workspaceId: string,
      _recordingId: string,
      request: CreateRecordingUploadsRequest,
    ) {
      state.calls.push(`reserve:${request.trackNumber}:${request.chunks.length}`);
      refusal();
      if (!state.capturing) {
        throw Object.assign(new Error("not capturing"), {
          status: 409,
          details: { code: "not_capturing" },
        });
      }
      return {
        uploads: request.chunks.map((chunk) => {
          const id = key(request.trackNumber, chunk.chunkNumber);
          const row = reserved.get(id) ?? { ...chunk, uploaded: false };
          reserved.set(id, row);
          return {
            chunkNumber: chunk.chunkNumber,
            uploaded: row.uploaded,
            url: row.uploaded ? null : `https://storage.test/${id}`,
            method: "PUT" as const,
            headers: { "x-amz-checksum-sha256": chunk.sha256 },
            expiresAt: row.uploaded ? null : new Date().toISOString(),
          };
        }),
      };
    },
    async completeRecordingChunks(
      _workspaceId: string,
      _recordingId: string,
      request: CompleteRecordingChunksRequest,
    ) {
      state.calls.push(`complete:${request.chunkNumbers.join(",")}`);
      const uploaded: number[] = [];
      const missing: number[] = [];
      for (const chunkNumber of request.chunkNumbers) {
        const id = key(request.trackNumber, chunkNumber);
        const row = reserved.get(id);
        if (row && stored.get(id)?.byteLength === row.byteLength) {
          row.uploaded = true;
          uploaded.push(chunkNumber);
        } else missing.push(chunkNumber);
      }
      return { uploaded, missing };
    },
    async finalizeRecording(
      _workspaceId: string,
      _recordingId: string,
      request: FinalizeRecordingRequest,
    ) {
      state.calls.push("finalize");
      if (state.endedWithoutDevice) {
        throw Object.assign(new Error("already finalized"), {
          status: 409,
          details: { code: "already_finalized" },
        });
      }
      for (const track of request.tracks) {
        for (let chunk = 0; chunk < track.chunkCount; chunk += 1) {
          if (!reserved.get(key(track.trackNumber, chunk))?.uploaded) {
            throw Object.assign(new Error("missing"), {
              status: 409,
              details: { code: "chunks_not_uploaded" },
            });
          }
        }
      }
      state.finalized = request;
      state.capturing = false;
      return {
        recording: { id: RECORDING },
        transcript: { id: "v1" },
      } as never;
    },
    async deleteRecording() {
      state.calls.push("delete");
      state.deleted = true;
    },
    async updateRecording(_workspaceId: string, _recordingId: string, request: { title?: string }) {
      state.calls.push("update");
      if (request.title !== undefined) state.titles.push(request.title);
      return { id: RECORDING } as never;
    },
  };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (state.putFailures > 0) {
      state.putFailures -= 1;
      throw new TypeError("network down");
    }
    const id = String(url).replace("https://storage.test/", "");
    if (state.dropStorageOnce) {
      state.dropStorageOnce = false;
      return new Response(null, { status: 200 });
    }
    stored.set(id, init.body as Uint8Array);
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  return { client, fetchImpl, state, stored };
}

async function testChunk(
  trackNumber: number,
  chunkNumber: number,
  text: string,
): Promise<RecordingChunk> {
  const bytes = new TextEncoder().encode(text);
  return {
    recordingId: RECORDING,
    trackNumber,
    chunkNumber,
    bytes,
    sha256: await sha256Hex(bytes),
    startMilliseconds: chunkNumber * 5_000,
    durationMilliseconds: 5_000,
  };
}

const create: CreateRecordingRequest = {
  recordingId: RECORDING,
  tracks: [
    {
      trackNumber: 0,
      source: "microphone",
      mimeType: "audio/webm;codecs=opus",
    },
    { trackNumber: 1, source: "system", mimeType: "audio/webm;codecs=opus" },
  ],
};

function uploaderFor(
  server: ReturnType<typeof fakeServer>,
  store = createMemoryRecordingChunkStore(),
) {
  const uploader = new RecordingUploader({
    client: server.client,
    store,
    fetch: server.fetchImpl,
    sleep: async () => {},
    isCaptureActive: async () => false,
  });
  return { uploader, store };
}

describe("local recordings of a person", () => {
  test("a recording keeps who made it, to find and remove at their sign-out", async () => {
    const server = fakeServer();
    const { uploader, store } = uploaderFor(server);
    await uploader.begin({ workspaceId: WORKSPACE, recordingId: RECORDING, ownerId: "a", create });
    await uploader.addChunk(await testChunk(0, 0, "mic-0"));
    const { ownerId: _owner, ...untagged } = (await store.getRecording(RECORDING))!;
    await store.putRecording({ ...untagged, recordingId: "untagged" });
    await store.putRecording({
      ...(await store.getRecording(RECORDING))!,
      recordingId: "theirs",
      ownerId: "b",
    });
    expect((await store.getRecording(RECORDING))?.ownerId).toBe("a");
    const of = async (owner: string | null) =>
      (await localRecordingsOf(store, owner)).map((each) => each.recordingId).sort();
    expect(await of("a")).toEqual([RECORDING, "untagged"]);
    expect(await of(null)).toEqual([RECORDING, "theirs", "untagged"]);

    expect((await discardLocalRecordingsOf(store, "a")).sort()).toEqual([RECORDING, "untagged"]);
    expect(await of(null)).toEqual(["theirs"]);
    expect(await store.listChunks(RECORDING)).toEqual([]);
    uploader.dispose();
  });
});

describe("RecordingUploader", () => {
  test("stores chunks locally, uploads them straight to storage and finalizes with the counts", async () => {
    const server = fakeServer();
    const { uploader, store } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await uploader.addChunk(await testChunk(0, 0, "mic-0"));
    await uploader.addChunk(await testChunk(1, 0, "sys-0"));
    await uploader.addChunk(await testChunk(0, 1, "mic-1"));
    const status = await uploader.finish(RECORDING);

    expect(status.finalized).toBe(true);
    expect(status.failed).toBeNull();
    expect(server.state.created).toBe(1);
    expect(server.state.finalized?.tracks).toEqual([
      { trackNumber: 0, chunkCount: 2 },
      { trackNumber: 1, chunkCount: 1 },
    ]);
    expect(new TextDecoder().decode(server.stored.get("0/1"))).toBe("mic-1");
    expect(await store.listRecordings()).toEqual([]);
    expect(uploader.finalized.get(RECORDING)).toBeDefined();
  });

  test("keeps retrying through network loss and loses nothing", async () => {
    const server = fakeServer();
    server.state.putFailures = 3;
    const { uploader } = uploaderFor(server);
    const seen: Array<string | null> = [];
    uploader.subscribe((status) => seen.push(status.retryingAfterError));
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    await uploader.addChunk(await testChunk(0, 1, "b"));
    const status = await uploader.finish(RECORDING);

    expect(status.finalized).toBe(true);
    expect(seen).toContain("network down");
    expect(status.retryingAfterError).toBeNull();
    expect(server.state.finalized?.tracks).toEqual([
      { trackNumber: 0, chunkCount: 2 },
      { trackNumber: 1, chunkCount: 0 },
    ]);
  });

  test("a chunk that did not reach storage is uploaded again", async () => {
    const server = fakeServer();
    server.state.dropStorageOnce = true;
    const { uploader } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);
    expect(status.finalized).toBe(true);
    expect(server.state.calls.filter((call) => call.startsWith("reserve")).length).toBeGreaterThan(
      1,
    );
    expect(server.stored.has("0/0")).toBe(true);
  });

  test("the status says when the server has the recording, before any audio is sent", async () => {
    const server = fakeServer();
    const { uploader } = uploaderFor(server);
    const createdBeforeAudio: boolean[] = [];
    uploader.subscribe((status) => {
      if (status.created && server.stored.size === 0) createdBeforeAudio.push(true);
    });
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    expect(uploader.status(RECORDING)?.created).toBe(false);
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);
    expect(status.created).toBe(true);
    expect(createdBeforeAudio.length).toBeGreaterThan(0);
  });

  test("resume() finishes a recording an earlier page left behind", async () => {
    const server = fakeServer();
    const store = createMemoryRecordingChunkStore();
    // An earlier page captured two chunks, then the tab was closed before they uploaded.
    const earlier = new RecordingUploader({
      client: server.client,
      store,
      fetch: (async () => {
        throw new TypeError("offline");
      }) as unknown as typeof fetch,
      sleep: () => new Promise(() => {}),
    });
    await earlier.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await earlier.addChunk(await testChunk(0, 0, "a"));
    await earlier.addChunk(await testChunk(1, 0, "b"));
    earlier.dispose();
    expect((await store.listChunks(RECORDING)).length).toBe(2);

    const { uploader } = uploaderFor(server, store);
    expect(await uploader.resume()).toEqual([RECORDING]);
    const status = await uploader.finish(RECORDING);
    expect(status.finalized).toBe(true);
    expect(server.state.finalized?.endedAt).toBeString();
    expect(server.state.finalized?.tracks).toEqual([
      { trackNumber: 0, chunkCount: 1 },
      { trackNumber: 1, chunkCount: 1 },
    ]);
  });

  /** A recording an earlier page stopped, with its audio still stored here. */
  async function leftBehind(
    store: ReturnType<typeof createMemoryRecordingChunkStore>,
    record: { created: boolean; chunkCounts: Record<number, number> },
    chunks: RecordingChunk[],
  ) {
    await store.putRecording({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
      ...record,
      phase: "stopped",
      endedAt: new Date().toISOString(),
      updatedAt: Date.now(),
    });
    for (const chunk of chunks) await store.putChunk(chunk);
  }

  test("uploads to storage failing while the API answers are counted, said, sent with the next reservation and cleared", async () => {
    const server = fakeServer();
    server.state.putFailures = RECORDING_STORAGE_UNREACHABLE_FAILURES;
    const reserved: Array<CreateRecordingUploadsRequest["lastStorageFailure"]> = [];
    const reserve = server.client.createRecordingUploads.bind(server.client);
    server.client.createRecordingUploads = async (workspaceId, recordingId, request) => {
      reserved.push(request.lastStorageFailure);
      return await reserve(workspaceId, recordingId, request);
    };
    const { uploader } = uploaderFor(server);
    const seen: RecordingUploadStatus[] = [];
    uploader.subscribe((status) => seen.push(status));
    await uploader.begin({ workspaceId: WORKSPACE, recordingId: RECORDING, create });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);

    expect(status.finalized).toBe(true);
    expect(status.storageFailure).toBeUndefined();
    expect(recordingStorageUnreachable(status)).toBe(false);
    const counts = seen.map((entry) => entry.storageFailure?.failures ?? 0);
    expect(Math.max(...counts)).toBe(RECORDING_STORAGE_UNREACHABLE_FAILURES);
    // Unreachable only once it kept failing, not at the first failure.
    const unreachable = seen.filter((entry) => recordingStorageUnreachable(entry));
    expect(unreachable.length).toBeGreaterThan(0);
    expect(
      unreachable.every(
        (entry) => entry.storageFailure!.failures >= RECORDING_STORAGE_UNREACHABLE_FAILURES,
      ),
    ).toBe(true);
    // The first reservation had nothing to report; each later one says what failed.
    expect(reserved[0]).toBeUndefined();
    expect(reserved.at(-1)).toMatchObject({
      failures: RECORDING_STORAGE_UNREACHABLE_FAILURES,
      status: null,
      error: "TypeError: network down",
    });
    expect(reserved.at(-1)!.since <= reserved.at(-1)!.at).toBe(true);
  });

  test("a server from before storage diagnostics refuses them once, and gets the reservation without them", async () => {
    const server = fakeServer();
    server.state.putFailures = 1;
    const reserved: boolean[] = [];
    const reserve = server.client.createRecordingUploads.bind(server.client);
    server.client.createRecordingUploads = async (workspaceId, recordingId, request) => {
      reserved.push(request.lastStorageFailure !== undefined);
      if (request.lastStorageFailure) {
        throw Object.assign(new Error("unknown field"), {
          status: 400,
          details: { code: "invalid_request" },
        });
      }
      return await reserve(workspaceId, recordingId, request);
    };
    const { uploader } = uploaderFor(server);
    await uploader.begin({ workspaceId: WORKSPACE, recordingId: RECORDING, create });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);

    expect(status.failed).toBeNull();
    expect(status.finalized).toBe(true);
    expect(reserved).toEqual([false, true, false]);
  });

  test("a stored chunk that can't be read stops the upload instead of looping, and the recording is kept", async () => {
    const server = fakeServer();
    const memory = createMemoryRecordingChunkStore();
    await leftBehind(memory, { created: true, chunkCounts: { 0: 1, 1: 0 } }, [
      await testChunk(0, 0, "a"),
    ]);
    // Listed, but its bytes are gone (a store that lost them).
    const store = { ...memory, readChunk: async () => null };
    // Without a guard the uploader would reserve the same chunk forever: refuse after a few.
    let reserves = 0;
    const reserve = server.client.createRecordingUploads.bind(server.client);
    server.client.createRecordingUploads = async (...args) => {
      reserves += 1;
      if (reserves > 5) {
        throw Object.assign(new Error("looping"), { status: 400, details: { code: "looping" } });
      }
      return await reserve(...args);
    };
    const { uploader } = uploaderFor(server, store);
    expect(await uploader.resume()).toEqual([RECORDING]);
    const status = await uploader.finish(RECORDING);

    expect(status.failed?.code).toBe("chunk_unreadable");
    expect(reserves).toBe(1);
    expect(status.discarded).toBe(false);
    expect(server.state.deleted).toBe(false);
    expect(await memory.getRecording(RECORDING)).not.toBeNull();
    expect((await memory.listChunks(RECORDING)).length).toBe(1);
  });

  test("a stopped recording whose counts miss its stored audio is finalized with it, never removed as empty", async () => {
    const server = fakeServer();
    const store = createMemoryRecordingChunkStore();
    // Two pages wrote its record at once and the later write lost the count.
    await leftBehind(store, { created: false, chunkCounts: { 0: 0, 1: 0 } }, [
      await testChunk(0, 0, "a"),
      await testChunk(0, 1, "b"),
    ]);
    const { uploader } = uploaderFor(server, store);
    expect(await uploader.resume()).toEqual([RECORDING]);
    const status = await uploader.finish(RECORDING);

    expect(status.discarded).toBe(false);
    expect(status.finalized).toBe(true);
    expect(server.state.deleted).toBe(false);
    expect(server.state.finalized?.tracks).toEqual([
      { trackNumber: 0, chunkCount: 2 },
      { trackNumber: 1, chunkCount: 0 },
    ]);
  });

  test("a recording the server no longer has keeps its audio here and is not asked about again", async () => {
    const server = fakeServer();
    const store = createMemoryRecordingChunkStore();
    await leftBehind(store, { created: true, chunkCounts: { 0: 1, 1: 0 } }, [
      await testChunk(0, 0, "a"),
    ]);
    // Deleted on the server (by its owner elsewhere, or by retention).
    server.state.refuse = { status: 404, code: "not_found" };
    const { uploader } = uploaderFor(server, store);
    expect(await uploader.resume()).toEqual([RECORDING]);
    const status = await uploader.finish(RECORDING);

    expect(status.failed?.code).toBe("recording_gone");
    expect(status.discarded).toBe(false);
    const kept = await store.getRecording(RECORDING);
    expect(kept?.gone).toBeString();
    expect((await store.listChunks(RECORDING)).length).toBe(1);
    const asked = server.state.calls.length;

    // Every later page and app run leaves it alone instead of retrying it forever.
    const later = uploaderFor(server, store).uploader;
    expect(await later.resume()).toEqual([]);
    expect((await later.finish(RECORDING)).failed?.code).toBe("recording_gone");
    expect(server.state.calls.length).toBe(asked);
    expect((await store.listChunks(RECORDING)).length).toBe(1);

    // Its owner can still ask again; once the server takes it, it is finished as usual.
    server.state.refuse = null;
    expect(later.retry(RECORDING)).toBe(true);
    const retried = await later.finish(RECORDING);
    expect(retried.finalized).toBe(true);
    expect(await store.getRecording(RECORDING)).toBeNull();
  });

  test("a device back after the server ended its recording without it lets the recording go", async () => {
    const server = fakeServer();
    const store = createMemoryRecordingChunkStore();
    const { uploader } = uploaderFor(server, store);
    await uploader.begin({ workspaceId: WORKSPACE, recordingId: RECORDING, create });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    // Every piece reached the server, but the device went away before it finalized.
    server.state.endedWithoutDevice = true;
    const status = await uploader.finish(RECORDING);
    expect(status.finalized).toBe(true);
    expect(status.failed).toBeFalsy();
    expect(await store.listChunks(RECORDING)).toEqual([]);
  });

  test("resume() leaves a recording that is still being captured alone", async () => {
    const server = fakeServer();
    const store = createMemoryRecordingChunkStore();
    const live = new RecordingUploader({
      client: server.client,
      store,
      fetch: server.fetchImpl,
      sleep: async () => {},
    });
    await live.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    const other = new RecordingUploader({
      client: server.client,
      store,
      fetch: server.fetchImpl,
      isCaptureActive: async () => true,
    });
    expect(await other.resume()).toEqual([]);
    expect((await store.getRecording(RECORDING))?.phase).toBe("capturing");
  });

  test("a refusal retrying cannot fix fails the upload and keeps the local copy", async () => {
    const server = fakeServer();
    server.state.refuse = { status: 403, code: "forbidden" };
    const { uploader, store } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);
    expect(status.finalized).toBe(false);
    expect(status.failed?.code).toBe("forbidden");
    expect((await store.listChunks(RECORDING)).length).toBe(1);
  });

  test("storage refusing every upload is retried, never dropped, and a later page finishes it once storage accepts", async () => {
    const server = fakeServer();
    const store = createMemoryRecordingChunkStore();
    // Storage turns this page away: an HTTP refusal, or a cross-origin
    // refusal that reaches fetch as a TypeError, the way a dropped connection does.
    let attempts = 0;
    const refusing = (async () => {
      attempts += 1;
      if (attempts % 2 === 0) throw new TypeError("Failed to fetch");
      return new Response(null, { status: 403 });
    }) as unknown as typeof fetch;
    let retries = 0;
    let reachedRetries: () => void = () => {};
    const enoughRetries = new Promise<void>((done) => (reachedRetries = done));
    const earlier = new RecordingUploader({
      client: server.client,
      store,
      fetch: refusing,
      isCaptureActive: async () => false,
      sleep: async () => {
        retries += 1;
        if (retries >= 6) {
          reachedRetries();
          await new Promise(() => {});
        }
      },
    });
    const seen: Array<{ error: string | null; online: boolean | undefined }> = [];
    earlier.subscribe((status) =>
      seen.push({ error: status.retryingAfterError, online: status.retryingWhileOnline }),
    );
    await earlier.begin({ workspaceId: WORKSPACE, recordingId: RECORDING, create });
    await earlier.addChunk(await testChunk(0, 0, "a"));
    await earlier.addChunk(await testChunk(0, 1, "b"));
    const stopping = new AbortController();
    const finishing = earlier.finish(RECORDING, { signal: stopping.signal }).catch(() => null);
    await enoughRetries;
    stopping.abort();
    await finishing;

    // Still retrying, never failed, and both refusals count as online.
    const status = earlier.status(RECORDING)!;
    expect(status.failed).toBeNull();
    expect(status.finalized).toBe(false);
    const retried = seen.filter((entry) => entry.error !== null);
    expect(retried.some((entry) => entry.error?.includes("HTTP 403"))).toBe(true);
    expect(retried.some((entry) => entry.error === "Failed to fetch")).toBe(true);
    expect(retried.every((entry) => entry.online === true)).toBe(true);
    // Every chunk is still here, stopped, for a later page.
    expect((await store.listChunks(RECORDING)).length).toBe(2);
    expect((await store.getRecording(RECORDING))?.phase).toBe("stopped");
    expect(server.stored.size).toBe(0);
    earlier.dispose();

    // The tab is closed and opened again after storage is fixed.
    const { uploader } = uploaderFor(server, store);
    expect(await uploader.resume()).toEqual([RECORDING]);
    const finished = await uploader.finish(RECORDING);
    expect(finished.finalized).toBe(true);
    expect(server.state.finalized?.tracks).toEqual([
      { trackNumber: 0, chunkCount: 2 },
      { trackNumber: 1, chunkCount: 0 },
    ]);
    expect(await store.listRecordings()).toEqual([]);
  });

  test("an API that can't be reached at all reads as offline, not as a refused upload", async () => {
    const server = fakeServer();
    const unreachable = {
      ...server.client,
      createRecordingUploads: async () => {
        throw new TypeError("Failed to fetch");
      },
    };
    const store = createMemoryRecordingChunkStore();
    let reachedRetry: () => void = () => {};
    const retrying = new Promise<void>((done) => (reachedRetry = done));
    const uploader = new RecordingUploader({
      client: unreachable,
      store,
      fetch: server.fetchImpl,
      isCaptureActive: async () => false,
      sleep: async () => {
        reachedRetry();
        await new Promise(() => {});
      },
    });
    await uploader.begin({ workspaceId: WORKSPACE, recordingId: RECORDING, create });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const stopping = new AbortController();
    const finishing = uploader.finish(RECORDING, { signal: stopping.signal }).catch(() => null);
    await retrying;
    stopping.abort();
    await finishing;
    expect(uploader.status(RECORDING)?.retryingAfterError).toBe("Failed to fetch");
    expect(uploader.status(RECORDING)?.retryingWhileOnline).toBe(false);
    uploader.dispose();
  });

  test("retry() finishes a failed upload once its cause is fixed, from the audio kept here", async () => {
    const server = fakeServer();
    server.state.refuse = { status: 402, code: "insufficient_credits" };
    const { uploader, store } = uploaderFor(server);
    expect(uploader.retry(RECORDING)).toBe(false);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const failed = await uploader.finish(RECORDING);
    expect(failed.failed?.code).toBe("insufficient_credits");
    expect((await store.listChunks(RECORDING)).length).toBe(1);
    // Credits are added, or a model that needs none is chosen.
    server.state.refuse = null;
    // retry() itself runs the upload again: no other call finishes it.
    const finalized = new Promise<RecordingUploadStatus>((resolve) => {
      uploader.subscribe((status) => {
        if (status.recordingId === RECORDING && status.finalized) resolve(status);
      });
    });
    expect(uploader.retry(RECORDING)).toBe(true);
    const status = await finalized;
    expect(status.failed).toBeNull();
    expect(uploader.finalized.has(RECORDING)).toBe(true);
    expect(await store.getRecording(RECORDING)).toBeNull();
    // Nothing is left to try again.
    expect(uploader.retry(RECORDING)).toBe(false);
  });

  test("a sign-in that is not valid yet is retried, not failed", async () => {
    const server = fakeServer();
    server.state.refuse = { status: 401, code: "unauthorized" };
    // Backoff has to yield here, or retrying the refusal would never let the test run.
    const uploader = new RecordingUploader({
      client: server.client,
      store: createMemoryRecordingChunkStore(),
      fetch: server.fetchImpl,
      sleep: () => new Promise((done) => setTimeout(done, 1)),
      isCaptureActive: async () => false,
    });
    const seen: Array<string | null> = [];
    uploader.subscribe((status) => seen.push(status.retryingAfterError));
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    for (let attempt = 0; attempt < 50 && !seen.some(Boolean); attempt += 1) {
      await new Promise((done) => setTimeout(done, 1));
    }
    // The app signs in again (or its token loads): the same upload carries on.
    server.state.refuse = null;
    const status = await uploader.finish(RECORDING);
    expect(seen.some((error) => error?.includes("unauthorized"))).toBe(true);
    expect(status.failed).toBeNull();
    expect(status.finalized).toBe(true);
  });

  test("a recording stopped before any audio is removed instead of finalized", async () => {
    const server = fakeServer();
    const { uploader, store } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    const status = await uploader.finish(RECORDING);
    expect(status.discarded).toBe(true);
    expect(status.finalized).toBe(false);
    expect(status.failed).toBeNull();
    expect(server.state.calls).not.toContain("finalize");
    expect(server.state.deleted).toBe(true);
    expect(await store.getRecording(RECORDING)).toBeNull();
  });

  test("resume removes an earlier run's recording that never captured audio", async () => {
    const server = fakeServer();
    const store = createMemoryRecordingChunkStore();
    const first = uploaderFor(server, store).uploader;
    await first.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    for (let attempt = 0; attempt < 20 && server.state.created === 0; attempt += 1) {
      await new Promise((done) => setTimeout(done, 1));
    }
    // The app was killed while capturing: a new run finds it still "capturing".
    const next = uploaderFor(server, store).uploader;
    expect(await next.resume()).toEqual([RECORDING]);
    for (let attempt = 0; attempt < 50 && !next.status(RECORDING)?.discarded; attempt += 1) {
      await new Promise((done) => setTimeout(done, 1));
    }
    expect(next.status(RECORDING)?.discarded).toBe(true);
    expect(server.state.deleted).toBe(true);
    expect(await store.listRecordings()).toEqual([]);
  });

  test("discard removes the local copy and the server's", async () => {
    const server = fakeServer();
    const { uploader, store } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    // Let the background pass create it on the server.
    for (let attempt = 0; attempt < 20 && server.state.created === 0; attempt += 1) {
      await new Promise((done) => setTimeout(done, 1));
    }
    await uploader.discard(RECORDING);
    expect(await store.getRecording(RECORDING)).toBeNull();
    expect(server.state.deleted).toBe(true);
  });

  test("discarding again deletes what the server couldn't delete the first time", async () => {
    const server = fakeServer();
    const { uploader, store } = uploaderFor(server);
    await uploader.begin({ workspaceId: WORKSPACE, recordingId: RECORDING, create });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    for (let attempt = 0; attempt < 20 && server.state.created === 0; attempt += 1) {
      await new Promise((done) => setTimeout(done, 1));
    }
    const deleteRecording = server.client.deleteRecording.bind(server.client);
    const asked: string[] = [];
    let offline = true;
    server.client.deleteRecording = async (...args: Parameters<typeof deleteRecording>) => {
      asked.push(`${args[0]}/${args[1]}`);
      if (offline) throw new TypeError("Failed to fetch");
      return await deleteRecording(...args);
    };
    await expect(uploader.discard(RECORDING)).rejects.toThrow("Failed to fetch");
    expect(await store.getRecording(RECORDING)).toBeNull();
    await expect(uploader.discard(RECORDING)).rejects.toThrow("Failed to fetch");
    expect(server.state.deleted).toBe(false);
    offline = false;
    await uploader.discard(RECORDING);
    expect(server.state.deleted).toBe(true);
    // Deleted now, so there is nothing more to ask.
    await uploader.discard(RECORDING);
    expect(asked).toEqual(Array(3).fill(`${WORKSPACE}/${RECORDING}`));
  });

  test("discard waits for a change being written, so the recording stays gone", async () => {
    const server = fakeServer();
    const memory = createMemoryRecordingChunkStore();
    // Hold the next write of the record until the test lets it through.
    let holdWrite: (() => void) | null = null;
    let writeHeld: (() => void) | null = null;
    const held = new Promise<void>((done) => (writeHeld = done));
    const store: typeof memory = {
      ...memory,
      async putRecording(recording) {
        if (recording.chunkCounts[0] === 1 && !holdWrite) {
          const gate = new Promise<void>((done) => (holdWrite = done));
          writeHeld!();
          await gate;
        }
        await memory.putRecording(recording);
      },
    };
    const { uploader } = uploaderFor(server, store);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    const adding = uploader.addChunk(await testChunk(0, 0, "a"));
    await held;
    const discarding = uploader.discard(RECORDING);
    holdWrite!();
    await adding;
    await discarding;
    expect(await store.getRecording(RECORDING)).toBeNull();
    expect(await store.listRecordings()).toEqual([]);
  });

  test("a recording discarded while the server creates it is removed there too", async () => {
    const server = fakeServer();
    let finishCreate: (() => void) | null = null;
    let createStarted: (() => void) | null = null;
    const started = new Promise<void>((done) => (createStarted = done));
    const create0 = server.client.createRecording.bind(server.client);
    server.client.createRecording = async (...args: Parameters<typeof create0>) => {
      createStarted!();
      await new Promise<void>((done) => (finishCreate = done));
      return await create0(...args);
    };
    const { uploader, store } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await started;
    // The record still says the server has no copy, so discard has none to remove.
    await uploader.discard(RECORDING);
    expect(server.state.deleted).toBe(false);
    finishCreate!();
    for (let attempt = 0; attempt < 50 && !server.state.deleted; attempt += 1) {
      await new Promise((done) => setTimeout(done, 1));
    }
    expect(server.state.created).toBe(1);
    expect(server.state.deleted).toBe(true);
    expect(await store.listRecordings()).toEqual([]);
  });

  test("a rename while the server creates the recording follows it there", async () => {
    const server = fakeServer();
    let finishCreate: (() => void) | null = null;
    let createStarted: (() => void) | null = null;
    const started = new Promise<void>((done) => (createStarted = done));
    const create0 = server.client.createRecording.bind(server.client);
    server.client.createRecording = async (...args: Parameters<typeof create0>) => {
      createStarted!();
      await new Promise<void>((done) => (finishCreate = done));
      return await create0(...args);
    };
    const { uploader } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await started;
    await uploader.rename(WORKSPACE, RECORDING, "Customer call");
    finishCreate!();
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);
    expect(status.finalized).toBe(true);
    expect(server.state.createdTitle).toBeUndefined();
    expect(server.state.titles).toEqual(["Customer call"]);
    expect(server.state.calls.indexOf("update")).toBeGreaterThan(
      server.state.calls.indexOf("create"),
    );
  });

  test("a name the server found for an unnamed recording shows in its status", async () => {
    const server = fakeServer();
    server.state.calendarTitle = "Quarterly planning with Acme";
    const { uploader } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);
    expect(status.serverTitle).toBe("Quarterly planning with Acme");
    expect(server.state.titles).toEqual([]);
  });

  test("a server from before title sources still gets the app's title", async () => {
    const server = fakeServer();
    const create0 = server.client.createRecording.bind(server.client);
    server.client.createRecording = async (...args: Parameters<typeof create0>) => {
      if (args[1].titleSource !== undefined) {
        throw Object.assign(new Error("Unrecognized key: titleSource"), {
          status: 400,
          retryable: false,
          details: { code: "invalid_request" },
        });
      }
      return await create0(...args);
    };
    const { uploader } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create: { ...create, title: "Zoom meeting", titleSource: "app" },
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);
    expect(status.failed).toBeNull();
    expect(status.finalized).toBe(true);
    expect(server.state.createdTitle).toBe("Zoom meeting");
  });

  test("a server from before callApp still gets the app's title as a guess", async () => {
    const server = fakeServer();
    const sent: Array<Record<string, unknown>> = [];
    const create0 = server.client.createRecording.bind(server.client);
    server.client.createRecording = async (...args: Parameters<typeof create0>) => {
      sent.push({ ...args[1] });
      if (args[1].callApp !== undefined) {
        throw Object.assign(new Error("Unrecognized key: callApp"), {
          status: 400,
          retryable: false,
          details: { code: "invalid_request" },
        });
      }
      return await create0(...args);
    };
    const { uploader } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create: { ...create, title: "Slack huddle", titleSource: "app", callApp: "Slack" },
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);
    expect(status.failed).toBeNull();
    expect(status.finalized).toBe(true);
    expect(server.state.createdTitle).toBe("Slack huddle");
    // Only the field it doesn't know is left out: the title stays the app's guess.
    expect(sent.map((request) => [request.titleSource, request.callApp])).toEqual([
      ["app", "Slack"],
      ["app", undefined],
    ]);
  });

  test("a name someone typed is sent as theirs and never replaced by the server's", async () => {
    const server = fakeServer();
    server.state.calendarTitle = "Quarterly planning with Acme";
    const { uploader } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create: { ...create, title: "Board prep" },
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);
    expect(server.state.createdTitle).toBe("Board prep");
    expect(status.serverTitle).toBeUndefined();
  });

  test("renaming before the server has it turns the app's guess into the person's name", async () => {
    const server = fakeServer();
    server.state.calendarTitle = "Quarterly planning with Acme";
    server.state.refuse = { status: 503, code: "unavailable" };
    const { uploader } = uploaderFor(server);
    let refused = true;
    const create0 = server.client.createRecording.bind(server.client);
    server.client.createRecording = async (...args: Parameters<typeof create0>) => {
      if (refused)
        throw Object.assign(new Error("offline"), {
          status: 0,
          retryable: true,
        });
      return await create0(...args);
    };
    server.state.refuse = null;
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create: { ...create, title: "Zoom meeting", titleSource: "app" },
    });
    await uploader.rename(WORKSPACE, RECORDING, "Customer call");
    refused = false;
    await uploader.addChunk(await testChunk(0, 0, "a"));
    const status = await uploader.finish(RECORDING);
    expect(server.state.createdTitle).toBe("Customer call");
    expect(server.state.createdTitleSource).toBeUndefined();
    expect(status.serverTitle).toBeUndefined();
  });

  test("a rename after the server has the recording waits out a dropped connection", async () => {
    const server = fakeServer();
    const { uploader, store } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    for (let attempt = 0; attempt < 50 && !uploader.status(RECORDING)?.created; attempt += 1) {
      await new Promise((done) => setTimeout(done, 1));
    }
    const update0 = server.client.updateRecording!.bind(server.client);
    let failures = 2;
    server.client.updateRecording = async (...args: Parameters<typeof update0>) => {
      if (failures-- > 0) throw new TypeError("network down");
      return await update0(...args);
    };
    await uploader.rename(WORKSPACE, RECORDING, "Weekly sync");
    expect((await store.getRecording(RECORDING))?.pendingTitle).toBe("Weekly sync");
    await uploader.addChunk(await testChunk(0, 0, "a"));
    await uploader.finish(RECORDING);
    expect(server.state.titles).toEqual(["Weekly sync"]);
    expect(await store.listRecordings()).toEqual([]);
  });

  test("a rename once the recording is finalized goes straight to the server", async () => {
    const server = fakeServer();
    const { uploader } = uploaderFor(server);
    await uploader.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await uploader.addChunk(await testChunk(0, 0, "a"));
    await uploader.finish(RECORDING);
    await uploader.rename(WORKSPACE, RECORDING, "Retro");
    expect(server.state.titles).toEqual(["Retro"]);
  });

  test("the IndexedDB store survives a reopen and keeps chunks in order", async () => {
    const factory = new IDBFactory();
    const first = createIndexedDbRecordingChunkStore({
      indexedDB: factory,
      databaseName: "t",
    });
    const server = fakeServer();
    const capture = new RecordingUploader({
      client: server.client,
      store: first,
      fetch: (async () => {
        throw new TypeError("offline");
      }) as unknown as typeof fetch,
      sleep: () => new Promise(() => {}),
    });
    await capture.begin({
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      create,
    });
    await capture.addChunk(await testChunk(1, 0, "s0"));
    await capture.addChunk(await testChunk(0, 1, "m1"));
    await capture.addChunk(await testChunk(0, 0, "m0"));
    capture.dispose();

    // A new page opens the same database.
    const reopened = createIndexedDbRecordingChunkStore({
      indexedDB: factory,
      databaseName: "t",
    });
    const chunks = await reopened.listChunks(RECORDING);
    expect(chunks.map((item) => `${item.trackNumber}/${item.chunkNumber}`)).toEqual([
      "0/0",
      "0/1",
      "1/0",
    ]);
    expect(chunks[0]).not.toHaveProperty("bytes");
    expect(chunks[0]!.byteLength).toBe(2);
    expect(new TextDecoder().decode((await reopened.readChunk(RECORDING, 0, 0))!)).toBe("m0");
    expect((await reopened.getRecording(RECORDING))?.chunkCounts).toEqual({
      0: 2,
      1: 1,
    });

    const { uploader } = uploaderFor(server, reopened);
    await uploader.resume();
    expect((await uploader.finish(RECORDING)).finalized).toBe(true);
    expect(await reopened.listRecordings()).toEqual([]);
    expect(await reopened.listChunks(RECORDING)).toEqual([]);
    expect(await reopened.readChunk(RECORDING, 0, 0)).toBeNull();
  });

  test("an IndexedDB store from the first version keeps its chunks after the upgrade", async () => {
    const factory = new IDBFactory();
    // The first version's layout: chunk records carried their bytes.
    await new Promise<void>((resolve, reject) => {
      const request = factory.open("old", 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("recordings", { keyPath: "recordingId" });
        db.createObjectStore("chunks", {
          keyPath: ["recordingId", "trackNumber", "chunkNumber"],
        }).createIndex("recordingId", "recordingId");
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(["chunks"], "readwrite");
        tx.objectStore("chunks").put({
          recordingId: RECORDING,
          trackNumber: 0,
          chunkNumber: 0,
          bytes: new TextEncoder().encode("old"),
          sha256: "x",
          startMilliseconds: 0,
          durationMilliseconds: 5_000,
        });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
    const store = createIndexedDbRecordingChunkStore({
      indexedDB: factory,
      databaseName: "old",
    });
    expect(await store.listChunks(RECORDING)).toEqual([
      {
        recordingId: RECORDING,
        trackNumber: 0,
        chunkNumber: 0,
        byteLength: 3,
        sha256: "x",
        startMilliseconds: 0,
        durationMilliseconds: 5_000,
      },
    ]);
    expect(new TextDecoder().decode((await store.readChunk(RECORDING, 0, 0))!)).toBe("old");
  });
});

describe("desktopSystemAudioSource", () => {
  type Frame = {
    numberOfFrames: number;
    sampleRate: number;
    timestamp: number;
    data: Float32Array;
  };

  function fakeDesktop(start: () => Promise<{ captureId: string; sampleRate: number }>) {
    const sampleListeners = new Set<(id: string, samples: Float32Array) => void>();
    const endedListeners = new Set<(id: string, error: unknown) => void>();
    const stopped: string[] = [];
    const bridge = {
      version: 1,
      capabilities: ["systemAudio"],
      systemAudio: {
        start,
        stop: async (id: string) => {
          stopped.push(id);
        },
        onSamples: (listener: (id: string, samples: Float32Array) => void) => {
          sampleListeners.add(listener);
          return () => sampleListeners.delete(listener);
        },
        onEnded: (listener: (id: string, error: unknown) => void) => {
          endedListeners.add(listener);
          return () => endedListeners.delete(listener);
        },
      },
    } as unknown as DesktopBridge;
    return {
      bridge,
      stopped,
      listeners: () => sampleListeners.size + endedListeners.size,
      samples: (id: string, values: number[]) => {
        for (const listener of sampleListeners) listener(id, new Float32Array(values));
      },
      end: (id: string) => {
        for (const listener of [...endedListeners]) listener(id, null);
      },
    };
  }

  function withMediaGlobals<T>(run: (frames: Frame[], tracks: EventTarget[]) => Promise<T>) {
    const frames: Frame[] = [];
    const tracks: EventTarget[] = [];
    const scope = globalThis as Record<string, unknown>;
    const saved = ["MediaStreamTrackGenerator", "AudioData", "MediaStream"].map(
      (name) => [name, scope[name]] as const,
    );
    scope.MediaStreamTrackGenerator = class extends EventTarget {
      readyState = "live";
      writable = {
        getWriter: () => ({
          write: async (frame: Frame) => {
            frames.push(frame);
          },
          close: async () => undefined,
        }),
      };
      constructor() {
        super();
        tracks.push(this);
      }
      stop() {
        this.readyState = "ended";
      }
    };
    scope.AudioData = class {
      constructor(init: Frame) {
        Object.assign(this, init);
      }
      close() {}
    };
    scope.MediaStream = class {
      constructor(readonly members: unknown[]) {}
    };
    return run(frames, tracks).finally(() => {
      for (const [name, value] of saved) scope[name] = value;
    });
  }

  test("none outside a desktop app that can record other apps' audio", () => {
    expect(desktopSystemAudioSource(null)).toBeNull();
    expect(
      desktopSystemAudioSource({
        version: 1,
        capabilities: [],
      } as unknown as DesktopBridge),
    ).toBeNull();
  });

  test("an app that only records other apps' audio defines it on its own global", async () => {
    await withMediaGlobals(async (frames) => {
      const desktop = fakeDesktop(async () => ({
        captureId: "cap-1",
        sampleRate: 4,
      }));
      const scope = globalThis as Record<string, unknown>;
      // Half an implementation is no implementation.
      scope.opengeniSystemAudio = { start: desktop.bridge.systemAudio!.start };
      expect(desktopSystemAudioSource(null)).toBeNull();
      scope.opengeniSystemAudio = desktop.bridge.systemAudio;
      try {
        const source = desktopSystemAudioSource(null);
        expect(source?.kind).toBe("desktop");
        const capture = await source!.open();
        desktop.samples("cap-1", [0.5]);
        expect(frames).toHaveLength(1);
        capture.stop();
        expect(desktop.stopped).toEqual(["cap-1"]);
      } finally {
        delete scope.opengeniSystemAudio;
      }
    });
  });

  test("turns the app's samples into a track, keeping samples that beat the start", async () => {
    await withMediaGlobals(async (frames, tracks) => {
      let desktop!: ReturnType<typeof fakeDesktop>;
      desktop = fakeDesktop(async () => {
        // The app's first samples can arrive before start() resolves.
        desktop.samples("cap-1", [0.1, 0.2]);
        desktop.samples("other", [9]);
        return { captureId: "cap-1", sampleRate: 4 };
      });
      const source = desktopSystemAudioSource(desktop.bridge);
      expect(source?.kind).toBe("desktop");
      const capture = await source!.open();
      desktop.samples("cap-1", [0.3, 0.4, 0.5, 0.6]);
      expect(frames.map((frame) => [...frame.data])).toEqual([
        [0.1, 0.2].map(Math.fround),
        [0.3, 0.4, 0.5, 0.6].map(Math.fround),
      ]);
      // Timestamps in microseconds follow the samples: 2 samples at 4 Hz.
      expect(frames.map((frame) => frame.timestamp)).toEqual([0, 500_000]);
      let ended = false;
      tracks[0]!.addEventListener("ended", () => {
        ended = true;
      });
      desktop.end("cap-1");
      expect(ended).toBe(true);
      capture.stop();
      expect(desktop.stopped).toEqual(["cap-1"]);
      expect(desktop.listeners()).toBe(0);
    });
  });

  test("a refused start becomes the recorder's system audio error", async () => {
    await withMediaGlobals(async () => {
      const desktop = fakeDesktop(async () => {
        throw {
          code: "permission_denied",
          message: "Allow it in System Settings.",
        };
      });
      const error = await desktopSystemAudioSource(desktop.bridge)!
        .open()
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(RecorderCaptureError);
      expect(error).toMatchObject({
        code: "system_audio_unavailable",
        message: "Allow it in System Settings.",
        reason: "permission_denied",
      });
      expect(desktop.listeners()).toBe(0);
    });
  });

  test("a refusal without a known reason counts as a failed capture", async () => {
    await withMediaGlobals(async () => {
      const desktop = fakeDesktop(async () => {
        throw new Error("helper exited");
      });
      const error = await desktopSystemAudioSource(desktop.bridge)!
        .open()
        .catch((reason: unknown) => reason);
      expect(error).toMatchObject({
        code: "system_audio_unavailable",
        message: "helper exited",
        reason: "capture_failed",
      });
    });
  });
});

describe("uploadRecordingAudio", () => {
  test("sends kept audio as one microphone track, in pieces that join back into it", async () => {
    const calls: Array<{ kind: string; value: unknown }> = [];
    const uploader = {
      begin: async (value: unknown) => {
        calls.push({ kind: "begin", value });
      },
      addChunk: async (value: RecordingChunk) => {
        calls.push({ kind: "chunk", value });
      },
      finish: async (recordingId: string) => {
        calls.push({ kind: "finish", value: recordingId });
        return { recordingId, discarded: false, failed: null } as never;
      },
    } as unknown as RecordingUploader;
    const bytes = new Uint8Array(RECORDING_AUDIO_UPLOAD_PIECE_BYTES + 10).fill(7);
    await uploadRecordingAudio({
      uploader,
      workspaceId: "workspace",
      recordingId: "recording",
      audio: new Blob([bytes], { type: "audio/webm;codecs=opus" }),
      durationMilliseconds: 4_000,
      create: {
        purpose: "dictation",
        transcription: { keyterms: ["Kubernetes"] },
      },
    });
    expect(calls.map((call) => call.kind)).toEqual(["begin", "chunk", "chunk", "finish"]);
    expect(calls[0]!.value).toMatchObject({
      workspaceId: "workspace",
      recordingId: "recording",
      create: {
        recordingId: "recording",
        purpose: "dictation",
        transcription: { keyterms: ["Kubernetes"] },
        tracks: [
          {
            trackNumber: 0,
            source: "microphone",
            mimeType: "audio/webm;codecs=opus",
          },
        ],
      },
    });
    const chunks = calls.slice(1, 3).map((call) => call.value as RecordingChunk);
    expect(chunks.map((chunk) => chunk.bytes.byteLength)).toEqual([
      RECORDING_AUDIO_UPLOAD_PIECE_BYTES,
      10,
    ]);
    expect(chunks[0]!.startMilliseconds).toBe(0);
    expect(chunks[1]!.startMilliseconds + chunks[1]!.durationMilliseconds).toBe(4_000);
    expect(chunks[0]!.sha256).toBe(await sha256Hex(chunks[0]!.bytes));
  });

  test("refuses empty audio or audio without a type", async () => {
    const uploader = {} as RecordingUploader;
    await expect(
      uploadRecordingAudio({
        uploader,
        workspaceId: "w",
        audio: new Blob([], { type: "audio/wav" }),
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      uploadRecordingAudio({
        uploader,
        workspaceId: "w",
        audio: new Blob([new Uint8Array(3)]),
      }),
    ).rejects.toThrow(TypeError);
  });

  test("places a brought-in file at its own date, for as long as it plays", async () => {
    const order: string[] = [];
    let begun: { create: CreateRecordingRequest } | undefined;
    let endedAt: Date | undefined;
    const uploader = {
      begin: async (value: { create: CreateRecordingRequest }) => {
        order.push("begin");
        begun = value;
      },
      addChunk: async () => {
        order.push("chunk");
      },
      finish: async (recordingId: string, options: { endedAt: Date }) => {
        order.push("finish");
        endedAt = options.endedAt;
        return { recordingId, discarded: false, failed: null } as never;
      },
    } as unknown as RecordingUploader;
    await uploadRecordingAudio({
      uploader,
      workspaceId: "w",
      recordingId: "call",
      audio: new Blob([mp4WithDuration(0, 44_100, 44_100 * 754)], {
        type: "audio/mp4",
      }),
      source: "upload",
      create: { purpose: "meeting", startedAt: "2026-10-31T09:00:00.000Z" },
      onStored: (id) => order.push(`stored:${id}`),
    });
    expect(order).toEqual(["begin", "chunk", "stored:call", "finish"]);
    expect(begun!.create.startedAt).toBe("2026-10-31T09:00:00.000Z");
    expect(begun!.create.tracks[0]!.source).toBe("upload");
    expect(endedAt!.toISOString()).toBe("2026-10-31T09:12:34.000Z");
  });
});

/** A minimal MP4: an ftyp box, then a moov holding one mvhd. */
function mp4WithDuration(
  version: 0 | 1,
  timescale: number,
  duration: number,
  created?: Date,
): Uint8Array<ArrayBuffer> {
  const box = (type: string, body: Uint8Array) => {
    const out = new Uint8Array(8 + body.byteLength);
    new DataView(out.buffer).setUint32(0, out.byteLength);
    out.set(new TextEncoder().encode(type), 4);
    out.set(body, 8);
    return out;
  };
  const mvhd = new Uint8Array(version === 1 ? 112 : 100);
  const view = new DataView(mvhd.buffer);
  mvhd[0] = version;
  const createdSeconds = created ? Math.round(created.getTime() / 1000) + 2_082_844_800 : 0;
  if (version === 1) {
    view.setBigUint64(4, BigInt(createdSeconds));
    view.setUint32(20, timescale);
    view.setBigUint64(24, BigInt(duration));
  } else {
    view.setUint32(4, createdSeconds);
    view.setUint32(12, timescale);
    view.setUint32(16, duration);
  }
  const ftyp = box("ftyp", new TextEncoder().encode("M4A \0\0\0\0isomM4A "));
  const moov = box("moov", box("mvhd", mvhd));
  const file = new Uint8Array(ftyp.byteLength + moov.byteLength);
  file.set(ftyp);
  file.set(moov, ftyp.byteLength);
  return file;
}

describe("audioFileDurationMilliseconds", () => {
  test("reads an M4A's length from its movie header, in both header versions", () => {
    expect(audioFileDurationMilliseconds(mp4WithDuration(0, 600, 600 * 65))).toBe(65_000);
    expect(audioFileDurationMilliseconds(mp4WithDuration(1, 48_000, 48_000 * 3 * 3600))).toBe(
      3 * 3600 * 1000,
    );
  });

  test("knows nothing of other containers or a broken header", () => {
    expect(audioFileDurationMilliseconds(new TextEncoder().encode("\x1aE\xdf\xa3webm"))).toBeNull();
    expect(audioFileDurationMilliseconds(mp4WithDuration(0, 0, 100))).toBeNull();
    expect(audioFileDurationMilliseconds(mp4WithDuration(0, 600, 0xffffffff))).toBeNull();
    expect(audioFileDurationMilliseconds(mp4WithDuration(0, 600, 6000).subarray(0, 40))).toBeNull();
  });

  test("reads when an M4A was recorded, when it says", () => {
    const at = new Date("2026-10-31T14:05:09.000Z");
    expect(audioFileCreatedAt(mp4WithDuration(0, 600, 6000, at))).toEqual(at);
    expect(audioFileCreatedAt(mp4WithDuration(1, 600, 6000, at))).toEqual(at);
    expect(audioFileCreatedAt(mp4WithDuration(0, 600, 6000))).toBeNull();
  });

  test("an import without a start lands at the time the file was recorded", async () => {
    let startedAt: string | undefined;
    let endedAt: Date | undefined;
    const uploader = {
      begin: async (value: { create: CreateRecordingRequest }) => {
        startedAt = value.create.startedAt;
      },
      addChunk: async () => {},
      finish: async (recordingId: string, options: { endedAt: Date }) => {
        endedAt = options.endedAt;
        return { recordingId, discarded: false, failed: null } as never;
      },
    } as unknown as RecordingUploader;
    const at = new Date("2026-10-31T14:05:00.000Z");
    await uploadRecordingAudio({
      uploader,
      workspaceId: "w",
      audio: new Blob([mp4WithDuration(0, 1000, 90_000, at)], {
        type: "audio/mp4",
      }),
    });
    expect(startedAt).toBe(at.toISOString());
    expect(endedAt!.toISOString()).toBe("2026-10-31T14:06:30.000Z");
  });
});
