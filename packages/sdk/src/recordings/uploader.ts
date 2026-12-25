import type { CreateRecordingUploadsRequest, FinalizeRecordingResponse } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { recordingLockHeld } from "./recording-lock";
import type {
  RecordingChunk,
  RecordingChunkStore,
  RecordingTransport,
  RecordingUploadStatus,
  StoredRecording,
  StoredRecordingChunk,
} from "./upload-types";

const UPLOAD_BATCH = 50;

const MIN_BACKOFF_MS = 1_000;

const MAX_BACKOFF_MS = 30_000;

/**
 * The failure code of an upload the server refused because it no longer has
 * the recording. Its audio is kept on this device ({@link StoredRecording.gone}).
 */
export const RECORDING_GONE = "recording_gone";

const RECORDING_GONE_MESSAGE =
  "The server no longer has this recording; its audio is kept on this device.";

/**
 * The failure code of an upload stopped because the local store lists a
 * chunk whose audio it can no longer read. Everything else stays stored.
 */
export const RECORDING_CHUNK_UNREADABLE = "chunk_unreadable";

/** Uploads to storage failing this many times in a row mean storage can't be reached from here. */
export const RECORDING_STORAGE_UNREACHABLE_FAILURES = 3;

/**
 * Whether this device can't reach storage: uploads to it keep failing while
 * the API still answers (not merely offline). The audio stays on the device
 * and is sent once storage is back, so this is something to tell people,
 * not a failure.
 */
export function recordingStorageUnreachable(
  status: RecordingUploadStatus | null | undefined,
): boolean {
  if (!status || status.failed || status.finalized || status.discarded) return false;
  if ((status.storageFailure?.failures ?? 0) < RECORDING_STORAGE_UNREACHABLE_FAILURES) return false;
  return status.retryingAfterError === null || status.retryingWhileOnline === true;
}

export type RecordingUploaderOptions = {
  client: RecordingTransport;
  store: RecordingChunkStore;
  /** Used for the presigned PUTs. Defaults to the global fetch. */
  fetch?: typeof fetch;
  onStatus?: (status: RecordingUploadStatus) => void;
  /** Recordings another live recorder owns; resume() leaves them alone. Defaults to Web Locks. */
  isCaptureActive?: (recordingId: string) => Promise<boolean>;
  /** Overridable for tests. */
  sleep?: (milliseconds: number) => Promise<void>;
};

type Pump = {
  running: Promise<void> | null;
  again: boolean;
  status: RecordingUploadStatus;
  waiters: Array<() => void>;
  wake: (() => void) | null;
  backoff: number;
  stoppedAtMs?: number;
  lastPutAtMs?: number;
  /** The next pass was asked for by retry(): it may ask the server about a recording it no longer had. */
  retried?: boolean;
};

class PermanentRecordingError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "PermanentRecordingError";
  }
}

/**
 * A presigned storage upload that failed after the API had just answered:
 * storage refused it (an HTTP error) or couldn't be reached from this page.
 * Retried like any other failure; the device is online.
 */
export class StorageUploadError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = "StorageUploadError";
  }
}

/** Whether a retried failure shows the device is online: something answered. */
function failedWhileOnline(error: unknown): boolean {
  if (error instanceof StorageUploadError) return true;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status > 0;
}

/**
 * Pushes locally stored chunks to the server and finalizes stopped
 * recordings. One uploader can serve many recordings; each runs serially.
 */
export class RecordingUploader {
  private readonly pumps = new Map<string, Pump>();
  /** The last metadata write per recording; each write waits for the one before. */
  private readonly writes = new Map<string, Promise<unknown>>();
  /** Discarded here but not yet on the server, with their workspaces: the next discard asks again. */
  private readonly undeleted = new Map<string, string>();
  private readonly listeners = new Set<(status: RecordingUploadStatus) => void>();
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private disposed = false;
  /** False once a server from before `lastStorageFailure` refused it. */
  private sendStorageFailures = true;
  private readonly onOnline = () => {
    for (const pump of this.pumps.values()) pump.wake?.();
  };

  constructor(private readonly options: RecordingUploaderOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.sleep =
      options.sleep ?? ((milliseconds) => new Promise((done) => setTimeout(done, milliseconds)));
    if (options.onStatus) this.listeners.add(options.onStatus);
    globalThis.addEventListener?.("online", this.onOnline);
  }

  /** Listen to upload progress of every recording; returns an unsubscribe function. */
  subscribe(listener: (status: RecordingUploadStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Read, change and write one recording's stored record with no other write to
   * it in between. Capture (chunk counts), stop (phase) and the upload pass
   * (created) all update the same record concurrently; without this a slower
   * write would put back a copy that loses the other's change, such as a stop.
   */
  private async mutate(
    recordingId: string,
    change: (recording: StoredRecording) => StoredRecording | null,
  ): Promise<StoredRecording | null> {
    const store = this.options.store;
    return await this.exclusive(recordingId, async () => {
      const current = await store.getRecording(recordingId);
      if (!current) return null;
      const changed = change(current);
      if (!changed) return current;
      await store.putRecording(changed);
      return changed;
    });
  }

  /**
   * Run `work` with no other change to this recording's stored record in
   * between. Discarding takes a turn too, so a change already reading the
   * record can't write it back after the recording was thrown away.
   */
  private async exclusive<T>(recordingId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(recordingId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.writes.set(recordingId, next);
    try {
      return await next;
    } finally {
      if (this.writes.get(recordingId) === next) this.writes.delete(recordingId);
    }
  }

  /** Stop background work. Stored chunks stay for a later resume(). */
  dispose(): void {
    this.disposed = true;
    globalThis.removeEventListener?.("online", this.onOnline);
    for (const pump of this.pumps.values()) pump.wake?.();
  }

  /** Remember a new recording locally and start telling the server about it. */
  async begin(
    recording: Omit<StoredRecording, "created" | "updatedAt" | "phase" | "endedAt" | "chunkCounts">,
  ): Promise<void> {
    await this.options.store.putRecording({
      ...recording,
      created: false,
      phase: "capturing",
      endedAt: null,
      chunkCounts: Object.fromEntries(
        recording.create.tracks.map((track) => [track.trackNumber, 0]),
      ),
      updatedAt: Date.now(),
    });
    this.kick(recording.recordingId);
  }

  /**
   * Give a recording a new title. Before the server has the recording, the
   * title goes out when it is created; after, with the next upload pass, so a
   * dropped connection only delays it. Once the recording is finalized and its
   * local copy is gone, the server is updated directly.
   */
  async rename(workspaceId: string, recordingId: string, title: string): Promise<void> {
    const stored = await this.mutate(recordingId, (recording) => {
      // A name someone gives is theirs, not a guess for the server to replace.
      const { titleSource: _guess, ...create } = recording.create;
      return {
        ...recording,
        create: { ...create, title },
        ...(recording.created ? { pendingTitle: title } : {}),
        updatedAt: Date.now(),
      };
    });
    if (stored) {
      this.kick(recordingId);
      return;
    }
    const client = this.options.client;
    if (!client.updateRecording) {
      throw new Error("This recordings client can't rename a recording (no updateRecording).");
    }
    await client.updateRecording(workspaceId, recordingId, { title });
  }

  /** Store one captured chunk locally, then upload it in the background. */
  async addChunk(chunk: RecordingChunk): Promise<void> {
    const store = this.options.store;
    await store.putChunk(chunk);
    await this.mutate(chunk.recordingId, (recording) => {
      const count = Math.max(recording.chunkCounts[chunk.trackNumber] ?? 0, chunk.chunkNumber + 1);
      return {
        ...recording,
        chunkCounts: { ...recording.chunkCounts, [chunk.trackNumber]: count },
        updatedAt: Date.now(),
      };
    });
    this.kick(chunk.recordingId);
  }

  /**
   * Capture is over: upload what is left, then finalize, which starts
   * transcription. Resolves once the server has every chunk, retrying while
   * offline; pass a signal to stop waiting (the upload continues).
   */
  async finish(
    recordingId: string,
    options: { endedAt?: Date; signal?: AbortSignal; stoppedAtMs?: number } = {},
  ): Promise<RecordingUploadStatus> {
    const stoppedAtMs = options.stoppedAtMs ?? performance.now();
    const pump = this.pumps.get(recordingId);
    if (pump) pump.stoppedAtMs ??= stoppedAtMs;
    await this.mutate(recordingId, (recording) =>
      recording.phase === "capturing"
        ? {
            ...recording,
            phase: "stopped",
            endedAt: (options.endedAt ?? new Date()).toISOString(),
            updatedAt: Date.now(),
          }
        : null,
    );
    return await this.settled(recordingId, options.signal, stoppedAtMs);
  }

  /**
   * Throw a recording away: its local chunks and whatever the server already
   * has. When the server can't delete it, this rejects, and calling it again
   * asks the server again.
   */
  async discard(recordingId: string): Promise<void> {
    const store = this.options.store;
    const recording = await this.exclusive(recordingId, async () => {
      const current = await store.getRecording(recordingId);
      await store.deleteRecording(recordingId);
      return current;
    });
    this.pumps.delete(recordingId);
    if (recording?.created) this.undeleted.set(recordingId, recording.workspaceId);
    const workspaceId = this.undeleted.get(recordingId);
    if (workspaceId === undefined) return;
    await this.options.client.deleteRecording(workspaceId, recordingId).catch((error: unknown) => {
      if ((error as { status?: unknown }).status !== 404) throw error;
    });
    this.undeleted.delete(recordingId);
  }

  /**
   * Finish every recording an earlier page or app run left behind: upload its
   * stored chunks and finalize it with what was captured. Recordings a live
   * recorder still owns are skipped, and so are those `only` leaves out, such
   * as another feature's recordings sharing the same store.
   */
  async resume(
    options: { only?: (recording: StoredRecording) => boolean } = {},
  ): Promise<string[]> {
    const store = this.options.store;
    const resumed: string[] = [];
    for (const recording of await store.listRecordings()) {
      if (options.only && !options.only(recording)) continue;
      // The server no longer has it: its audio waits here for its owner.
      if (recording.gone) continue;
      if (await this.captureActive(recording.recordingId)) continue;
      if (recording.phase === "capturing") {
        await this.mutate(recording.recordingId, (current) =>
          current.phase === "capturing"
            ? {
                ...current,
                phase: "stopped",
                endedAt: new Date(current.updatedAt).toISOString(),
                updatedAt: Date.now(),
              }
            : null,
        );
      }
      resumed.push(recording.recordingId);
      this.kick(recording.recordingId);
    }
    return resumed;
  }

  status(recordingId: string): RecordingUploadStatus | null {
    return this.pumps.get(recordingId)?.status ?? null;
  }

  /**
   * Try a recording again after a failure retrying couldn't fix, once its
   * cause is fixed (credits added, a model chosen). Its audio stays stored
   * here until the server has it, so nothing is lost by failing. False when
   * this uploader holds no failed upload for it.
   */
  retry(recordingId: string): boolean {
    const pump = this.pumps.get(recordingId);
    if (!pump?.status.failed) return false;
    pump.retried = true;
    this.kick(recordingId);
    return true;
  }

  /** The finalize result, once a finished recording is on the server. */
  readonly finalized = new Map<string, FinalizeRecordingResponse>();

  private async captureActive(recordingId: string): Promise<boolean> {
    if (this.options.isCaptureActive) return await this.options.isCaptureActive(recordingId);
    return await recordingLockHeld(recordingId);
  }

  private async settled(
    recordingId: string,
    signal?: AbortSignal,
    stoppedAtMs?: number,
  ): Promise<RecordingUploadStatus> {
    const pump = this.kick(recordingId, stoppedAtMs);
    for (;;) {
      signal?.throwIfAborted();
      if (pump.status.finalized || pump.status.discarded || pump.status.failed) {
        return pump.status;
      }
      await new Promise<void>((done, fail) => {
        const onAbort = () => fail(signal!.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        pump.waiters.push(() => {
          signal?.removeEventListener("abort", onAbort);
          done();
        });
      });
    }
  }

  private kick(recordingId: string, stoppedAtMs?: number): Pump {
    let pump = this.pumps.get(recordingId);
    if (!pump) {
      pump = {
        running: null,
        again: false,
        wake: null,
        backoff: MIN_BACKOFF_MS,
        waiters: [],
        status: {
          recordingId,
          created: false,
          pendingChunks: 0,
          pendingBytes: 0,
          uploading: false,
          retryingAfterError: null,
          failed: null,
          finalized: false,
          discarded: false,
        },
      };
      this.pumps.set(recordingId, pump);
    }
    if (stoppedAtMs !== undefined) pump.stoppedAtMs ??= stoppedAtMs;
    // A new pass is a new attempt: what failed before says nothing about it,
    // so whoever waits for this pass waits for its own result.
    if (pump.status.failed) this.update(pump, { failed: null });
    pump.again = true;
    pump.wake?.();
    this.startPump(recordingId, pump);
    return pump;
  }

  private startPump(recordingId: string, pump: Pump): void {
    if (pump.running || this.disposed) return;
    pump.running = this.run(recordingId, pump).finally(() => {
      pump.running = null;
      // A kick that landed after the last pass decided it was done, but before
      // this cleanup ran, found the pump still running: serve it now.
      if (pump.again) this.startPump(recordingId, pump);
    });
  }

  private update(pump: Pump, patch: Partial<RecordingUploadStatus>): void {
    pump.status = { ...pump.status, ...patch };
    for (const listener of this.listeners) listener(pump.status);
    const waiters = pump.waiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  private async run(recordingId: string, pump: Pump): Promise<void> {
    while (pump.again && !this.disposed) {
      pump.again = false;
      try {
        const done = await this.step(recordingId, pump);
        pump.backoff = MIN_BACKOFF_MS;
        if (pump.status.retryingAfterError) {
          const { retryingWhileOnline: _settled, ...rest } = pump.status;
          pump.status = rest;
          this.update(pump, { retryingAfterError: null });
        }
        if (done) return;
      } catch (error) {
        if (error instanceof PermanentRecordingError) {
          // Passes asked for before it failed would only fail the same way;
          // the next kick, such as retry(), starts again.
          pump.again = false;
          let failed = { code: error.code, message: error.message };
          if (error.status === 404) {
            // The server no longer has a recording it had: remember it, so
            // no later page keeps asking, and keep the audio for its owner.
            const kept = await this.mutate(recordingId, (current) =>
              current.created && !current.gone
                ? { ...current, gone: new Date().toISOString(), updatedAt: Date.now() }
                : null,
            ).catch(() => null);
            if (kept?.gone) failed = { code: RECORDING_GONE, message: RECORDING_GONE_MESSAGE };
          }
          this.update(pump, {
            uploading: false,
            failed,
          });
          return;
        }
        this.update(pump, {
          uploading: false,
          retryingAfterError: errorMessage(error),
          retryingWhileOnline: failedWhileOnline(error),
        });
        const delay = pump.backoff;
        pump.backoff = Math.min(pump.backoff * 2, MAX_BACKOFF_MS);
        await new Promise<void>((done) => {
          const finish = () => {
            pump.wake = null;
            done();
          };
          pump.wake = finish;
          void this.sleep(delay).then(finish);
        });
        pump.again = true;
      }
    }
  }

  /** One pass: create, upload everything stored, finalize when stopped. True when nothing is left. */
  private async step(recordingId: string, pump: Pump): Promise<boolean> {
    const { store, client } = this.options;
    const retried = pump.retried === true;
    pump.retried = false;
    let recording = await store.getRecording(recordingId);
    if (!recording) {
      // Finalized earlier (its local copy is removed then) or discarded: nothing is left to send.
      this.update(pump, {
        pendingChunks: 0,
        pendingBytes: 0,
        uploading: false,
        finalized: true,
      });
      return true;
    }
    if (recording.gone) {
      // Only asked again on request: a new chunk or another page would only
      // be refused again.
      if (!retried) throw new PermanentRecordingError(RECORDING_GONE, RECORDING_GONE_MESSAGE, 404);
      recording =
        (await this.mutate(recordingId, (current) => {
          const { gone: _asked, ...rest } = current;
          return { ...rest, updatedAt: Date.now() };
        })) ?? recording;
    }
    if (!recording.created) {
      const workspaceId = recording.workspaceId;
      const sent = recording.create;
      const refused = (error: unknown) =>
        error instanceof PermanentRecordingError && error.status === 400;
      const made = await guarded(() => client.createRecording(workspaceId, sent)).catch(
        async (error: unknown) => {
          if (!refused(error)) throw error;
          const { callApp, ...withoutCallApp } = sent;
          if (callApp !== undefined) {
            // A server from before callApp refuses it: sent without it.
            const older = await guarded(() => client.createRecording(workspaceId, withoutCallApp))
              .then((value) => ({ value }))
              .catch((again: unknown) => {
                if (refused(again)) return null;
                throw again;
              });
            if (older) return older.value;
          }
          // A server from before titleSource (or calendarEvent) refuses the
          // field: the recording is sent without them, as every one was then.
          if (sent.titleSource === undefined && sent.calendarEvent === undefined) throw error;
          const {
            titleSource: _unknownThere,
            calendarEvent: _unknownToo,
            ...oldest
          } = withoutCallApp;
          return await guarded(() => client.createRecording(workspaceId, oldest));
        },
      );
      recording = await this.mutate(recordingId, (current) => ({
        ...current,
        created: true,
        // Renamed while the server was creating it: send the newer title too.
        ...(current.create.title !== sent.title && current.create.title !== undefined
          ? { pendingTitle: current.create.title }
          : {}),
        updatedAt: Date.now(),
      }));
      if (!recording) {
        // Discarded while the server was creating it: discard saw no server
        // copy to remove, so remove the one just made.
        await guarded(() => client.deleteRecording(workspaceId, recordingId)).catch(
          (error: unknown) => {
            if (error instanceof PermanentRecordingError && error.status === 404) return;
            throw error;
          },
        );
        this.update(pump, {
          pendingChunks: 0,
          pendingBytes: 0,
          uploading: false,
          discarded: true,
        });
        return true;
      }
      // Named by the server, such as after a calendar event: the recorder shows it.
      if (
        made?.titleSource === "calendar" &&
        made.title !== sent.title &&
        recording.create.title === sent.title
      ) {
        this.update(pump, { serverTitle: made.title });
      }
    }
    if (!pump.status.created) this.update(pump, { created: true });
    if (recording.pendingTitle !== undefined) {
      const title = recording.pendingTitle;
      const workspaceId = recording.workspaceId;
      const update = client.updateRecording?.bind(client);
      // A title the server refuses for good is dropped; it never holds up the audio.
      if (update) {
        await guarded(() => update(workspaceId, recordingId, { title })).catch((error: unknown) => {
          if (!(error instanceof PermanentRecordingError)) throw error;
        });
      }
      recording =
        (await this.mutate(recordingId, (current) => {
          if (current.pendingTitle !== title) return null;
          const { pendingTitle: _sent, ...rest } = current;
          return { ...rest, updatedAt: Date.now() };
        })) ?? recording;
    }
    // A native recorder writes each chunk file where the store keeps it before
    // capture counts it. While capturing, send only counted chunks: otherwise a
    // chunk could be uploaded and removed before capture reads it, and the
    // recording would be finalized without it. The record is read before each
    // listing, so a stopped recording's listing holds everything it captured.
    // The highest chunk of each track this pass saw stored, so a stopped
    // recording is never finalized, or removed as empty, with counts short of
    // the audio this device holds (as when two pages wrote its record at once).
    const stored = new Map<number, number>();
    const pending = async () => {
      const current: StoredRecording = (await store.getRecording(recordingId)) ?? recording!;
      recording = current;
      const listed = await store.listChunks(recordingId);
      for (const chunk of listed) {
        stored.set(
          chunk.trackNumber,
          Math.max(stored.get(chunk.trackNumber) ?? 0, chunk.chunkNumber + 1),
        );
      }
      if (current.phase !== "capturing") return listed;
      return listed.filter(
        (chunk) => chunk.chunkNumber < (current.chunkCounts[chunk.trackNumber] ?? 0),
      );
    };
    let chunks = await pending();
    this.update(pump, {
      pendingChunks: chunks.length,
      pendingBytes: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
      uploading: chunks.length > 0,
    });
    let alreadyFinalized = false;
    while (chunks.length > 0) {
      const trackNumber = chunks[0]!.trackNumber;
      const batch = chunks
        .filter((chunk) => chunk.trackNumber === trackNumber)
        .slice(0, UPLOAD_BATCH);
      try {
        await this.uploadBatch(recording, batch, pump);
      } catch (error) {
        // Another device or an earlier attempt already finalized it: the server has what it needs.
        if (error instanceof PermanentRecordingError && error.code === "not_capturing") {
          alreadyFinalized = true;
          break;
        }
        throw error;
      }
      chunks = await pending();
      this.update(pump, {
        pendingChunks: chunks.length,
        pendingBytes: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
      });
    }
    this.update(pump, { uploading: false });
    if (recording.phase !== "stopped") return !pump.again;
    const counted = recording.chunkCounts;
    if ([...stored].some(([track, count]) => count > (counted[track] ?? 0))) {
      recording =
        (await this.mutate(recordingId, (current) => {
          const chunkCounts = { ...current.chunkCounts };
          for (const [track, count] of stored) {
            chunkCounts[track] = Math.max(chunkCounts[track] ?? 0, count);
          }
          return { ...current, chunkCounts, updatedAt: Date.now() };
        })) ?? recording;
    }
    const captured = Object.values(recording.chunkCounts).reduce((sum, count) => sum + count, 0);
    if (captured === 0 && !alreadyFinalized) {
      await this.removeEmpty(recording, pump);
      return true;
    }
    const finalizeStarted = performance.now();
    const finalized = await guarded(() =>
      client.finalizeRecording(recording!.workspaceId, recordingId, {
        ...(recording!.endedAt ? { endedAt: recording!.endedAt } : {}),
        tracks: Object.entries(recording!.chunkCounts).map(([track, chunkCount]) => ({
          trackNumber: Number(track),
          chunkCount,
        })),
      }),
    ).catch((error: unknown) => {
      if (alreadyFinalized && error instanceof PermanentRecordingError) return null;
      // Ended on the server without this device (it went quiet too long):
      // the server keeps what arrived, and nothing more can be added.
      if (error instanceof PermanentRecordingError && error.code === "already_finalized") {
        return null;
      }
      if (error instanceof PermanentRecordingError && error.code === "empty_recording") {
        return "empty" as const;
      }
      throw error;
    });
    if (finalized === "empty") {
      await this.removeEmpty(recording, pump);
      return true;
    }
    if (finalized) {
      this.finalized.set(recordingId, finalized);
      const finalizeMs = performance.now() - finalizeStarted;
      const stopToLastPutMs =
        pump.stoppedAtMs === undefined
          ? undefined
          : Math.max(0, (pump.lastPutAtMs ?? pump.stoppedAtMs) - pump.stoppedAtMs);
      void Promise.resolve()
        .then(() =>
          client.reportRecordingTimings?.(recording!.workspaceId, recordingId, {
            purpose: recording!.create.purpose ?? "meeting",
            stopToLastPutMs,
            finalizeMs,
          }),
        )
        .catch(() => undefined);
    }
    await store.deleteRecording(recordingId);
    this.update(pump, { pendingChunks: 0, pendingBytes: 0, finalized: true });
    return true;
  }

  /** Remove a recording that ended without any audio, on the server and here. */
  private async removeEmpty(recording: StoredRecording, pump: Pump): Promise<void> {
    const { client, store } = this.options;
    if (recording.created) {
      await guarded(() =>
        client.deleteRecording(recording.workspaceId, recording.recordingId),
      ).catch((error: unknown) => {
        // Already gone (deleted elsewhere): nothing is left to remove there.
        if (error instanceof PermanentRecordingError && error.status === 404) return;
        throw error;
      });
    }
    await store.deleteRecording(recording.recordingId);
    this.update(pump, { pendingChunks: 0, pendingBytes: 0, discarded: true });
  }

  private async uploadBatch(
    recording: StoredRecording,
    batch: StoredRecordingChunk[],
    pump: Pump,
  ): Promise<void> {
    const { client, store } = this.options;
    const trackNumber = batch[0]!.trackNumber;
    const request: CreateRecordingUploadsRequest = {
      trackNumber,
      chunks: batch.map((chunk) => ({
        chunkNumber: chunk.chunkNumber,
        byteLength: chunk.byteLength,
        sha256: chunk.sha256,
        startMilliseconds: Math.max(0, Math.round(chunk.startMilliseconds)),
        durationMilliseconds: Math.max(0, Math.round(chunk.durationMilliseconds)),
      })),
    };
    const reserve = (body: CreateRecordingUploadsRequest) =>
      guarded(() =>
        client.createRecordingUploads(recording.workspaceId, recording.recordingId, body),
      );
    const failure = this.sendStorageFailures ? pump.status.storageFailure : undefined;
    const { uploads } = failure
      ? await reserve({ ...request, lastStorageFailure: failure }).catch(async (error: unknown) => {
          // A server from before lastStorageFailure refuses it: sent without it from now on.
          if (!(error instanceof PermanentRecordingError && error.status === 400)) throw error;
          this.sendStorageFailures = false;
          return await reserve(request);
        })
      : await reserve(request);
    const byNumber = new Map(batch.map((chunk) => [chunk.chunkNumber, chunk]));
    const put: number[] = [];
    const measured: Array<readonly [number, number]> = [];
    for (const upload of uploads) {
      const chunk = byNumber.get(upload.chunkNumber);
      if (!chunk) continue;
      if (upload.uploaded || !upload.url) {
        put.push(upload.chunkNumber);
        continue;
      }
      const bytes = await store.readChunk(recording.recordingId, trackNumber, chunk.chunkNumber);
      if (!bytes) {
        // Gone since the listing (another uploader confirmed it): the next pass lists again.
        const listed = await store.listChunks(recording.recordingId);
        const still = listed.some(
          (other) => other.trackNumber === trackNumber && other.chunkNumber === chunk.chunkNumber,
        );
        if (!still) continue;
        // Listed but unreadable: listing again would only find it again. Stop
        // here and keep everything stored, rather than loop or count the
        // recording as empty.
        throw new PermanentRecordingError(
          RECORDING_CHUNK_UNREADABLE,
          `Audio piece ${chunk.chunkNumber} of track ${trackNumber} is stored on this device but can't be read.`,
        );
      }
      const putStarted = performance.now();
      // The API answered just now, so a PUT that can't reach storage at all
      // (a cross-origin refusal reads the same as a dropped connection here)
      // is storage refusing this page, not this device being offline.
      const response = await this.fetchImpl(upload.url, {
        method: "PUT",
        headers: upload.headers,
        body: bytes as unknown as BodyInit,
      }).catch((error: unknown) => {
        this.storageFailed(pump, null, errorName(error));
        throw new StorageUploadError(errorMessage(error), null);
      });
      if (!response.ok) {
        this.storageFailed(pump, response.status, null);
        // An expired or refused URL: the next pass reserves again and gets a fresh one.
        throw new StorageUploadError(
          `Storage refused a chunk upload (HTTP ${response.status}).`,
          response.status,
        );
      }
      if (pump.status.storageFailure) {
        const { storageFailure: _through, ...rest } = pump.status;
        pump.status = rest;
        this.update(pump, {});
      }
      pump.lastPutAtMs = performance.now();
      measured.push([upload.chunkNumber, Math.round(pump.lastPutAtMs - putStarted)]);
      put.push(upload.chunkNumber);
    }
    if (put.length === 0) return;
    const result = await guarded(() =>
      client.completeRecordingChunks(
        recording.workspaceId,
        recording.recordingId,
        {
          trackNumber,
          chunkNumbers: put,
        },
        measured.length
          ? { purpose: recording.create.purpose ?? "meeting", puts: measured }
          : undefined,
      ),
    );
    if (result.uploaded.length > 0) {
      await store.deleteChunks(recording.recordingId, trackNumber, result.uploaded);
    }
    if (result.missing.length > 0) {
      throw new Error(`${result.missing.length} chunk(s) did not reach storage; retrying.`);
    }
  }

  /** One more upload to storage failed: count it, for the status and the next reservation. */
  private storageFailed(pump: Pump, status: number | null, error: string | null): void {
    const at = new Date().toISOString();
    const previous = pump.status.storageFailure;
    this.update(pump, {
      storageFailure: {
        failures: Math.min((previous?.failures ?? 0) + 1, 1_000_000),
        since: previous?.since ?? at,
        at,
        status,
        error: error === null ? null : error.slice(0, 300),
      },
    });
  }
}

/** An error as `Name: message`, for diagnosis. */
function errorName(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/** Turn API refusals that retrying cannot fix into a permanent error. */
/**
 * Refusals that time or a fresh credential fix: an expired or not yet loaded
 * sign-in, a timeout, and rate limiting. The recording itself is fine, so
 * these are retried with backoff instead of failing the upload.
 */
const RETRYABLE_REFUSALS = new Set([401, 408, 425, 429]);

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    const retryable = (error as { retryable?: unknown }).retryable;
    if (
      typeof status === "number" &&
      status >= 400 &&
      status < 500 &&
      retryable !== true &&
      !RETRYABLE_REFUSALS.has(status)
    ) {
      const details = (error as { details?: { code?: unknown } }).details;
      const code =
        typeof details?.code === "string"
          ? details.code
          : typeof (error as { code?: unknown }).code === "string"
            ? String((error as { code: string }).code)
            : `http_${status}`;
      throw new PermanentRecordingError(code, errorMessage(error), status);
    }
    throw error;
  }
}
