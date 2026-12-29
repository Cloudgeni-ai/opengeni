import type {
  CompleteRecordingChunksRequest,
  CompleteRecordingChunksResponse,
  CreateCallRecordingRequest,
  CreateCallRecordingResponse,
  CreateRecordingUploadsRequest,
  CreateRecordingUploadsResponse,
  Recording,
} from "@opengeni/contracts";

/**
 * Records a voice call for the chat's agent: the caller's microphone and,
 * while they share a camera or screen, sampled JPEG frames, all on one call
 * clock (milliseconds since the recorder started). The agent fetches exact
 * stretches later with its recording tools; nothing is pushed to it.
 *
 * Recording is best-effort and never touches the call itself: capture runs
 * on a copy of the microphone track, uploads go out one at a time with
 * retries, the queue is bounded (frames are dropped before audio), and every
 * chunk that never arrives is simply missing on the server, which the tools
 * report as a gap. Nothing here throws into the caller.
 */

/** Track numbers of a call recording (they match the server's). */
export const CALL_RECORDER_AUDIO_TRACK = 0;
export const CALL_RECORDER_FRAMES_TRACK = 1;
/**
 * About one frame a second at up to 720p (within 1280x720, or 720x1280 held
 * upright) is plenty for the agent: on-screen text stays readable, and it is
 * light next to the video the call already sends.
 */
export const CALL_RECORDER_FRAME_INTERVAL_MS = 1_000;
export const CALL_RECORDER_FRAME_MAX_LONG_SIDE = 1_280;
export const CALL_RECORDER_FRAME_MAX_SHORT_SIDE = 720;

/** The size a captured frame is scaled down to, so it fits within 720p either way up. */
export function callRecorderFrameSize(
  width: number,
  height: number,
  limits: { maxLongSide?: number; maxShortSide?: number } = {},
): { width: number; height: number } {
  const longSide = limits.maxLongSide ?? CALL_RECORDER_FRAME_MAX_LONG_SIDE;
  const shortSide = limits.maxShortSide ?? CALL_RECORDER_FRAME_MAX_SHORT_SIDE;
  const scale = Math.min(
    1,
    longSide / Math.max(width, height, 1),
    shortSide / Math.max(Math.min(width, height), 1),
  );
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}
/** Audio is cut into chunks this long. */
export const CALL_RECORDER_AUDIO_TIMESLICE_MS = 5_000;
/**
 * On the web a new MediaRecorder (a new run, with its own header) starts
 * this often, overlapping the one it replaces by
 * CALL_RECORDER_AUDIO_RUN_OVERLAP_MS so no audio falls between them. The
 * server decodes an excerpt from the start of the run that holds it, so this
 * bounds what one excerpt costs to cut.
 */
export const CALL_RECORDER_AUDIO_RUN_MS = 120_000;
export const CALL_RECORDER_AUDIO_RUN_OVERLAP_MS = 1_000;

/**
 * A frame's look, for skipping one that shows the same as the last frame
 * uploaded: the mean brightness of each cell of a 32x18 grid (one byte
 * each). A typed line, an opened dialog or a moved window changes some cell
 * by far more than camera or encoder noise does.
 */
export const CALL_FRAME_SIGNATURE_COLUMNS = 32;
export const CALL_FRAME_SIGNATURE_ROWS = 18;
/** A frame counts as changed when any cell's brightness moved by at least this (of 255). */
export const CALL_FRAME_CHANGE_THRESHOLD = 8;
/**
 * While the picture stays the same, one frame still goes up this often. The
 * server's frame picker relies on it (RECORDING_FRAME_KEEPALIVE_MILLISECONDS
 * in the contracts; a test keeps the two equal).
 */
export const CALL_FRAME_KEEPALIVE_MS = 10_000;

/**
 * The signature of an RGBA image (a canvas's `ImageData`), sampling every
 * few pixels: plenty for cell means at a fraction of the reads.
 */
export function callFrameSignatureFromRgba(
  data: ArrayLike<number>,
  width: number,
  height: number,
): Uint8Array {
  const columns = CALL_FRAME_SIGNATURE_COLUMNS;
  const rows = CALL_FRAME_SIGNATURE_ROWS;
  const sums = new Float64Array(columns * rows);
  const counts = new Uint32Array(columns * rows);
  const step = Math.max(1, Math.floor(Math.min(width / columns, height / rows) / 4));
  for (let y = 0; y < height; y += step) {
    const row = Math.min(rows - 1, Math.floor((y * rows) / height));
    for (let x = 0; x < width; x += step) {
      const cell = row * columns + Math.min(columns - 1, Math.floor((x * columns) / width));
      const offset = (y * width + x) * 4;
      // Rec. 601 luma, in integer weights.
      sums[cell]! += (77 * data[offset]! + 150 * data[offset + 1]! + 29 * data[offset + 2]!) / 256;
      counts[cell]! += 1;
    }
  }
  const signature = new Uint8Array(columns * rows);
  for (let cell = 0; cell < signature.length; cell += 1) {
    signature[cell] = counts[cell]! > 0 ? Math.round(sums[cell]! / counts[cell]!) : 0;
  }
  return signature;
}

/** Whether two frame signatures differ enough to keep the second frame. */
export function callFrameChanged(previous: Uint8Array, next: Uint8Array): boolean {
  if (previous.length !== next.length) return true;
  for (let cell = 0; cell < next.length; cell += 1) {
    if (Math.abs(previous[cell]! - next[cell]!) >= CALL_FRAME_CHANGE_THRESHOLD) return true;
  }
  return false;
}

type HeldFrame = { bytes: Uint8Array; atMs: number };

/**
 * Decides which captured frames go up: a frame whose signature matches the
 * last uploaded one is held back, except that one goes up at least every
 * CALL_FRAME_KEEPALIVE_MS, so the server can tell an unchanged picture from
 * sharing that stopped. When sharing stops, the last held frame goes up, so
 * the picture is known up to that moment. A frame without a signature
 * always goes up.
 */
export function createCallFrameFilter(
  emit: (frame: HeldFrame) => void,
  keepAliveMs: number = CALL_FRAME_KEEPALIVE_MS,
) {
  let last: { signature: Uint8Array; atMs: number } | null = null;
  let held: HeldFrame | null = null;
  let skipped = 0;
  return {
    offer(frame: HeldFrame & { signature?: Uint8Array | null | undefined }) {
      const signature = frame.signature ?? null;
      if (
        signature &&
        last &&
        frame.atMs - last.atMs < keepAliveMs &&
        !callFrameChanged(last.signature, signature)
      ) {
        held = { bytes: frame.bytes, atMs: frame.atMs };
        skipped += 1;
        return;
      }
      held = null;
      last = signature ? { signature, atMs: frame.atMs } : null;
      emit({ bytes: frame.bytes, atMs: frame.atMs });
    },
    /** Sharing stopped: send the last frame held back, if any. */
    flush() {
      const pending = held;
      held = null;
      last = null;
      if (pending) emit(pending);
    },
    /** Frames held back as unchanged so far. */
    skipped: () => skipped,
  };
}
/** Captured bytes held while uploads catch up; past this the oldest frames, then audio, go. */
export const CALL_RECORDER_MAX_QUEUED_BYTES = 8 * 1024 * 1024;
const UPLOAD_ATTEMPTS = 6;
/** Failed upload attempts in a row after which the recorder reports itself interrupted. */
const INTERRUPTED_AFTER_FAILURES = 3;
/**
 * An upload request with no answer yet after this shows the recording as
 * interrupted (a stalled network neither answers nor fails), until an
 * upload goes through with every request answered within this time, or the
 * queue is empty. A slow but working link therefore stays interrupted
 * instead of flickering back and forth once per batch.
 */
export const CALL_RECORDER_UPLOAD_STALLED_MS = 20_000;
/** An upload request with no answer after this is given up as a failed attempt. */
export const CALL_RECORDER_UPLOAD_TIMEOUT_MS = 60_000;
const UPLOAD_BATCH = 8;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;
/**
 * How late a native audio chunk may be handed over and still count as back
 * to back with the one before (on a simulator, chunks arrived up to ~370 ms
 * late); a longer silence from the device is recorded as a gap. The clock
 * never drifts further than this from when the audio arrived.
 */
const NATIVE_AUDIO_DELIVERY_JITTER_MS = 1_000;

export type CallRecorderClient = {
  createCallRecording(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: CreateCallRecordingRequest,
  ): Promise<CreateCallRecordingResponse>;
  createRecordingUploads(
    workspaceId: string,
    recordingId: string,
    request: CreateRecordingUploadsRequest,
  ): Promise<CreateRecordingUploadsResponse>;
  completeRecordingChunks(
    workspaceId: string,
    recordingId: string,
    request: CompleteRecordingChunksRequest,
  ): Promise<CompleteRecordingChunksResponse>;
};

/** The three recordings calls a call recorder makes, over any client with `requestJson`. */
export function callRecorderClientFromTransport(transport: {
  requestJson<T>(method: string, path: string, body?: unknown): Promise<T>;
}): CallRecorderClient {
  const workspace = (workspaceId: string) => `/v1/workspaces/${encodeURIComponent(workspaceId)}`;
  return {
    createCallRecording: async (workspaceId, sessionId, realtimeId, request) =>
      await transport.requestJson<CreateCallRecordingResponse>(
        "POST",
        `${workspace(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/realtime/${encodeURIComponent(realtimeId)}/recording`,
        request,
      ),
    createRecordingUploads: async (workspaceId, recordingId, request) =>
      await transport.requestJson<CreateRecordingUploadsResponse>(
        "POST",
        `${workspace(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/uploads`,
        request,
      ),
    completeRecordingChunks: async (workspaceId, recordingId, request) =>
      await transport.requestJson<CompleteRecordingChunksResponse>(
        "POST",
        `${workspace(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/chunks/complete`,
        request,
      ),
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Where a capture source hands what it captured. Times are on the capture
 * clock (milliseconds since this recorder started); the recorder moves them
 * onto the call recording's own clock when it uploads them.
 */
export type CallCaptureSink = {
  /** Milliseconds since this recorder started. */
  clockMs(): number;
  /**
   * One encoded audio chunk. `startsRun` marks the first chunk of a new
   * container stream (it carries the header): the server decodes from there.
   */
  audio(chunk: {
    bytes: Uint8Array;
    startMs: number;
    durationMs: number;
    startsRun?: boolean;
  }): void;
  frame(frame: { bytes: Uint8Array; atMs: number }): void;
};

export type CallAudioCapture = {
  /** The container or codec every chunk is in (audio/webm, audio/mp4, audio/aac...). */
  readonly mimeType: string;
  /** Begin a new decodable run after a chunk was lost, when the format needs one. */
  restart?(): void;
  /** Record silence while the caller is muted. */
  setMuted?(muted: boolean): void;
  stop(): Promise<void>;
};

export type CallFrameCapture = { stop(): void };

/**
 * How a platform captures a call: the web uses MediaRecorder and a canvas
 * (`webCallCaptureSources`); React Native passes native taps through
 * `nativeCallCaptureSources`. Either returns null when it cannot capture.
 */
export type CallCaptureSources = {
  audio(microphone: MediaStream, sink: CallCaptureSink): CallAudioCapture | null;
  frames?(video: MediaStreamTrack, sink: CallCaptureSink): CallFrameCapture | null;
};

export type CallRecorderSnapshot = {
  /** The call's recording: the server's, once created (a reloaded page continues the same one). */
  recordingId: string;
  /**
   * `interrupted`: uploads keep failing or get no answer (chunks may be lost
   * as gaps); it is `recording` again once one goes through.
   */
  state: "starting" | "recording" | "interrupted" | "stopped" | "failed";
  uploadedChunks: number;
  /** Chunks given up on (queue full, uploads kept failing, or refused): gaps on the server. */
  droppedChunks: number;
  /** Of those, chunks the server refused outright (an invalid frame, say). */
  refusedChunks: number;
  queuedBytes: number;
};

export type CallRecorder = {
  /** Ours until the server answers, then the call's recording id (see snapshot). */
  readonly recordingId: string;
  /**
   * The call recording's clock (time since the call's recording started on
   * the server), or null until the server created or found the recording,
   * and after it refused.
   */
  clockMs(): number | null;
  /** The camera or screen being shared now, or null when sharing stopped. */
  setVideoTrack(track: MediaStreamTrack | null): void;
  /**
   * The call's microphone now. Null stops capturing it (and frees the
   * device); a new one continues the same recording on the same clock, as a
   * new run of chunks.
   */
  setMicrophone(microphone: MediaStream | null): void;
  /** The caller muted (or unmuted) themselves: a muted stretch is recorded as silence. */
  setMuted(muted: boolean): void;
  snapshot(): CallRecorderSnapshot;
  /** Stop capturing and give queued chunks a short while to go out. */
  stop(options?: { flushTimeoutMs?: number }): Promise<void>;
};

export type CreateCallRecorderOptions = {
  client: CallRecorderClient;
  workspaceId: string;
  sessionId: string;
  realtimeId: string;
  microphone: MediaStream;
  sources: CallCaptureSources;
  randomUUID?: (() => string) | undefined;
  /**
   * A monotonic clock in milliseconds (performance.now by default). Only
   * durations on it leave the device, so a wrong wall clock never moves the
   * call clock.
   */
  now?: (() => number) | undefined;
  fetch?: typeof fetch | undefined;
  sleep?: ((milliseconds: number) => Promise<void>) | undefined;
  maxQueuedBytes?: number | undefined;
  /** See `CALL_RECORDER_UPLOAD_STALLED_MS`. */
  uploadStalledMs?: number | undefined;
  /** See `CALL_RECORDER_UPLOAD_TIMEOUT_MS`. */
  uploadTimeoutMs?: number | undefined;
  onChange?: ((snapshot: CallRecorderSnapshot) => void) | undefined;
};

type QueuedChunk = {
  trackNumber: number;
  /** Given when the chunk is first sent, from where the server's recording continues. */
  chunkNumber: number | null;
  bytes: Uint8Array;
  /** On the capture clock. */
  startMs: number;
  durationMs: number;
  startsRun: boolean;
  attempts: number;
  /** Being sent now: never dropped for room, since it may already be stored. */
  sending: boolean;
};

function isChunkConflict(error: unknown): boolean {
  const candidate = error as { status?: unknown; details?: { code?: unknown } } | null;
  return candidate?.status === 409 && candidate.details?.code === "chunk_conflict";
}

export function createCallRecorder(options: CreateCallRecorderOptions): CallRecorder {
  const randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
  const now =
    options.now ??
    (typeof globalThis.performance?.now === "function"
      ? () => globalThis.performance.now()
      : () => Date.now());
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const sleep =
    options.sleep ??
    ((milliseconds) => new Promise<void>((done) => setTimeout(done, milliseconds)));
  const maxQueuedBytes = options.maxQueuedBytes ?? CALL_RECORDER_MAX_QUEUED_BYTES;
  const uploadStalledMs = options.uploadStalledMs ?? CALL_RECORDER_UPLOAD_STALLED_MS;
  const uploadTimeoutMs = options.uploadTimeoutMs ?? CALL_RECORDER_UPLOAD_TIMEOUT_MS;
  let recordingId = randomUUID();
  const startedAt = now();
  // The call clock is the capture clock plus this, once the server answered:
  // 0 on the page that created the recording, and what the server's call
  // clock was ahead of ours on a page that found it there (a reload).
  let clockOffsetMs = 0;
  let anchored = false;
  // The next chunk number per track, continued from the server's recording.
  const nextChunkNumber = new Map<number, number>();
  const queue: QueuedChunk[] = [];
  let queuedBytes = 0;
  let state: CallRecorderSnapshot["state"] = "starting";
  let uploadedChunks = 0;
  let droppedChunks = 0;
  let refusedChunks = 0;
  let failuresInARow = 0;
  // A request of the current batch went past uploadStalledMs.
  let batchStalled = false;
  let created = false;
  let stopping = false;
  // Once stopping, uploads end at this time whatever is left.
  let flushDeadline = Number.POSITIVE_INFINITY;
  let pumping: Promise<void> | null = null;
  let frames: CallFrameCapture | null = null;
  let audio: CallAudioCapture | null = null;
  let muted = false;
  // The next frame breaks continuity: a new share, or frames were lost.
  let framesBreak = true;

  const snapshot = (): CallRecorderSnapshot => ({
    recordingId,
    state,
    uploadedChunks,
    droppedChunks,
    refusedChunks,
    queuedBytes,
  });
  const changed = () => {
    try {
      options.onChange?.(snapshot());
    } catch {
      // A host's listener never breaks the recording.
    }
  };
  const clockMs = () => Math.max(0, now() - startedAt);

  /**
   * One request of an upload, bounded. A request with no answer shows the
   * recording as interrupted after `uploadStalledMs` and fails after
   * `uploadTimeoutMs` (aborting its transfer), so the queue never waits on a
   * stalled network for ever.
   */
  const bounded = <T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
      const stalled = setTimeout(() => {
        batchStalled = true;
        if (state !== "recording") return;
        state = "interrupted";
        changed();
      }, uploadStalledMs);
      const timeout = setTimeout(() => {
        controller.abort();
        reject(new Error("A call recording upload got no answer"));
      }, uploadTimeoutMs);
      work(controller.signal)
        .then(resolve, reject)
        .finally(() => {
          clearTimeout(stalled);
          clearTimeout(timeout);
        });
    });
  };

  const drop = (index: number) => {
    if (index < 0) return;
    const [lost] = queue.splice(index, 1);
    if (!lost) return;
    queuedBytes -= lost.bytes.byteLength;
    droppedChunks += 1;
    // A lost audio chunk breaks a container's stream: start a new run.
    if (lost.trackNumber === CALL_RECORDER_AUDIO_TRACK) audio?.restart?.();
    // A lost frame: the next one must not be read as "unchanged" across it.
    else {
      const next = queue.slice(index).find((item) => item.trackNumber === lost.trackNumber);
      if (next) next.startsRun = true;
      else framesBreak = true;
    }
  };

  const enqueue = (
    trackNumber: number,
    bytes: Uint8Array,
    startMs: number,
    durationMs: number,
    startsRun: boolean,
  ) => {
    if (stopping || bytes.byteLength === 0) return;
    queue.push({
      trackNumber,
      chunkNumber: null,
      bytes,
      startMs: Math.max(0, Math.round(startMs)),
      durationMs: Math.max(0, Math.round(durationMs)),
      startsRun,
      attempts: 0,
      sending: false,
    });
    queuedBytes += bytes.byteLength;
    // `drop` lowers queuedBytes; frames go first so speech survives a slow link.
    for (let over = queuedBytes > maxQueuedBytes; over && queue.length > 1;) {
      const oldestFrame = queue.findIndex(
        (item) => item.trackNumber !== CALL_RECORDER_AUDIO_TRACK && !item.sending,
      );
      const oldest = oldestFrame === -1 ? queue.findIndex((item) => !item.sending) : oldestFrame;
      if (oldest === -1) break;
      drop(oldest);
      over = queuedBytes > maxQueuedBytes;
    }
    pump();
  };

  const sink: CallCaptureSink = {
    clockMs,
    audio: (chunk) =>
      enqueue(
        CALL_RECORDER_AUDIO_TRACK,
        chunk.bytes,
        chunk.startMs,
        chunk.durationMs,
        chunk.startsRun === true,
      ),
    frame: (frame) => {
      const startsRun = framesBreak;
      framesBreak = false;
      enqueue(CALL_RECORDER_FRAMES_TRACK, frame.bytes, frame.atMs, 0, startsRun);
    },
  };

  /** Continue chunk numbers where the server's recording has them. */
  const adoptNumbering = (recording: Recording | null | undefined) => {
    if (!recording || typeof recording !== "object") return;
    if (typeof recording.id === "string" && recording.id) recordingId = recording.id;
    for (const track of recording.tracks ?? []) {
      if (typeof track.nextChunkNumber !== "number") continue;
      nextChunkNumber.set(
        track.trackNumber,
        Math.max(nextChunkNumber.get(track.trackNumber) ?? 0, track.nextChunkNumber),
      );
    }
  };

  /**
   * Adopt the server's recording: its id, where its chunk numbers continue
   * and, the first time, its clock. `atMs` is the capture clock when the
   * answer arrived.
   */
  const adopt = (answer: CreateCallRecordingResponse | null | undefined, atMs: number) => {
    if (!answer || typeof answer !== "object") return;
    adoptNumbering(answer.recording);
    if (anchored) return;
    anchored = true;
    // Created here: the server started its clock when our capture did.
    // Found there: anchor to where the server's call clock was at the answer.
    if (!answer.created && typeof answer.elapsedMilliseconds === "number") {
      clockOffsetMs = Math.round(answer.elapsedMilliseconds - atMs);
    }
  };

  const createOnce = async (): Promise<[CreateCallRecordingResponse, number]> => {
    const answer = await bounded(() =>
      options.client.createCallRecording(
        options.workspaceId,
        options.sessionId,
        options.realtimeId,
        {
          recordingId,
          audioMimeType: audio?.mimeType || "audio/webm",
          startedMillisecondsAgo: Math.round(clockMs()),
        },
      ),
    );
    return [answer, clockMs()];
  };

  const create = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < UPLOAD_ATTEMPTS; attempt += 1) {
      try {
        adopt(...(await createOnce()));
        return true;
      } catch (error) {
        // Refused outright (recordings off, not this caller's call): stop quietly.
        const status = (error as { status?: unknown } | null)?.status;
        if (
          typeof status === "number" &&
          status >= 400 &&
          status < 500 &&
          status !== 408 &&
          status !== 429
        ) {
          return false;
        }
        await sleep(BACKOFF_MS[attempt] ?? 30_000);
      }
    }
    return false;
  };

  /** Take a chunk out of the queue as stored. */
  const settle = (item: QueuedChunk) => {
    const index = queue.indexOf(item);
    if (index === -1) return;
    queue.splice(index, 1);
    queuedBytes -= item.bytes.byteLength;
    uploadedChunks += 1;
  };

  /**
   * Send one batch of one track. Answers the chunks the server did not
   * confirm (they count as a failed attempt); chunks it refused are dropped
   * here at once, as gaps.
   */
  const uploadBatch = async (batch: QueuedChunk[]): Promise<QueuedChunk[]> => {
    const trackNumber = batch[0]!.trackNumber;
    for (const item of batch) {
      if (item.chunkNumber !== null) continue;
      const next = nextChunkNumber.get(trackNumber) ?? 0;
      item.chunkNumber = next;
      nextChunkNumber.set(trackNumber, next + 1);
    }
    const descriptors = await Promise.all(
      batch.map(async (item) => ({
        chunkNumber: item.chunkNumber!,
        byteLength: item.bytes.byteLength,
        sha256: await sha256Hex(item.bytes),
        startMilliseconds: Math.max(0, item.startMs + clockOffsetMs),
        durationMilliseconds: item.durationMs,
        ...(item.startsRun ? { startsRun: true } : {}),
      })),
    );
    let uploads: CreateRecordingUploadsResponse["uploads"];
    try {
      ({ uploads } = await bounded(() =>
        options.client.createRecordingUploads(options.workspaceId, recordingId, {
          trackNumber,
          chunks: descriptors,
        }),
      ));
    } catch (error) {
      if (!isChunkConflict(error)) throw error;
      // Another page of this call took these numbers: continue after the
      // server's. Audio queued so far belongs to a run whose numbers are
      // gone, so it is dropped and a new run starts; frames go again under
      // new numbers, the first of them starting a run.
      adoptNumbering((await createOnce())[0].recording);
      if (trackNumber === CALL_RECORDER_AUDIO_TRACK) {
        for (let index = queue.length - 1; index >= 0; index -= 1) {
          const item = queue[index]!;
          if (item.trackNumber !== CALL_RECORDER_AUDIO_TRACK) continue;
          queue.splice(index, 1);
          queuedBytes -= item.bytes.byteLength;
          droppedChunks += 1;
        }
        audio?.restart?.();
        return [];
      }
      for (const item of batch) item.chunkNumber = null;
      const first = queue.find((item) => item.trackNumber === trackNumber);
      if (first) first.startsRun = true;
      return batch.filter((item) => queue.includes(item));
    }
    const put: number[] = [];
    const stored: QueuedChunk[] = [];
    for (const upload of uploads) {
      const item = batch.find((candidate) => candidate.chunkNumber === upload.chunkNumber);
      if (!item) continue;
      if (upload.uploaded) {
        // The server already holds it (an earlier attempt's answer was lost).
        stored.push(item);
        continue;
      }
      if (upload.url) {
        const url = upload.url;
        const response = await bounded((signal) =>
          fetchImpl(url, {
            method: "PUT",
            headers: upload.headers,
            body: item.bytes as unknown as BodyInit,
            signal,
          }),
        );
        if (!response.ok) throw new Error(`Storage refused a call chunk (HTTP ${response.status})`);
      }
      put.push(upload.chunkNumber);
    }
    for (const item of stored) settle(item);
    if (put.length === 0) return batch.filter((item) => queue.includes(item));
    const result = await bounded(() =>
      options.client.completeRecordingChunks(options.workspaceId, recordingId, {
        trackNumber,
        chunkNumbers: put,
      }),
    );
    const confirmed = new Set(result.uploaded);
    const refused = new Set(result.refused ?? []);
    const unconfirmed: QueuedChunk[] = [];
    for (const item of batch) {
      if (!queue.includes(item)) continue;
      if (item.chunkNumber !== null && confirmed.has(item.chunkNumber)) settle(item);
      else if (item.chunkNumber !== null && refused.has(item.chunkNumber)) {
        // Sending it again gets the same answer: give it up now, as a gap.
        item.sending = false;
        drop(queue.indexOf(item));
        refusedChunks += 1;
      } else unconfirmed.push(item);
    }
    return unconfirmed;
  };

  /** Stopping, and the time to flush has passed: whatever is left is lost. */
  const flushOver = () => stopping && now() >= flushDeadline;
  const pause = async (milliseconds: number) =>
    await sleep(
      stopping ? Math.max(0, Math.min(milliseconds, flushDeadline - now())) : milliseconds,
    );

  const run = async () => {
    if (!created) {
      created = await create();
      if (!created) {
        state = "failed";
        queue.length = 0;
        queuedBytes = 0;
        changed();
        await stopCapture();
        return;
      }
      if (state === "starting") state = "recording";
      changed();
    }
    while (queue.length > 0) {
      if (flushOver()) {
        droppedChunks += queue.length;
        queue.length = 0;
        queuedBytes = 0;
        changed();
        return;
      }
      // Audio first, so a slow link loses frames rather than speech.
      const head =
        queue.find((item) => item.trackNumber === CALL_RECORDER_AUDIO_TRACK) ?? queue[0]!;
      const batch = queue
        .filter((item) => item.trackNumber === head.trackNumber)
        .slice(0, UPLOAD_BATCH);
      for (const item of batch) item.sending = true;
      batchStalled = false;
      let unconfirmed: QueuedChunk[];
      try {
        unconfirmed = await uploadBatch(batch);
      } catch {
        unconfirmed = batch.filter((item) => queue.includes(item));
      }
      for (const item of batch) item.sending = false;
      if (unconfirmed.length > 0) {
        // Failed, or not confirmed: one more attempt each, with backoff.
        for (const item of unconfirmed) item.attempts += 1;
        for (const item of unconfirmed) {
          if (item.attempts >= UPLOAD_ATTEMPTS) drop(queue.indexOf(item));
        }
        failuresInARow += 1;
        if (failuresInARow >= INTERRUPTED_AFTER_FAILURES && state === "recording") {
          state = "interrupted";
        }
        changed();
        const attempts = Math.max(...unconfirmed.map((item) => item.attempts));
        await pause(BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1] ?? 1_000);
        continue;
      }
      failuresInARow = 0;
      // Back to recording only once uploads keep up again: this batch's
      // requests all answered in time, or nothing is left waiting.
      if (state === "interrupted" && (!batchStalled || queue.length === 0)) state = "recording";
      changed();
    }
  };

  function pump() {
    if (pumping) return;
    pumping = run()
      .catch(() => undefined)
      .finally(() => {
        pumping = null;
        if (queue.length > 0 && state !== "failed" && !stopping) pump();
      });
  }

  async function stopCapture() {
    frames?.stop();
    frames = null;
    const current = audio;
    audio = null;
    await current?.stop().catch(() => undefined);
  }

  const startAudio = (microphone: MediaStream) => {
    try {
      const started = options.sources.audio(microphone, sink);
      started?.setMuted?.(muted);
      return started;
    } catch {
      return null;
    }
  };
  audio = startAudio(options.microphone);
  // Without the caller's voice there is nothing to keep: no recording at all.
  if (audio) pump();
  else state = "failed";

  return {
    get recordingId() {
      return recordingId;
    },
    clockMs: () => (created && state !== "failed" ? clockMs() + clockOffsetMs : null),
    setVideoTrack(track) {
      frames?.stop();
      frames = null;
      if (!track || stopping || state === "failed") return;
      // Its first frame begins a new run: nothing stands across the switch.
      framesBreak = true;
      try {
        frames = options.sources.frames?.(track, sink) ?? null;
      } catch {
        frames = null;
      }
    },
    snapshot,
    setMicrophone(microphone) {
      if (stopping || state === "failed") return;
      const previous = audio;
      audio = null;
      void previous?.stop().catch(() => undefined);
      if (microphone) audio = startAudio(microphone);
    },
    setMuted(next) {
      muted = next;
      audio?.setMuted?.(next);
    },
    async stop(stopOptions) {
      if (stopping) return;
      // The last audio chunk arrives while the capture stops.
      await stopCapture();
      stopping = true;
      flushDeadline = now() + (stopOptions?.flushTimeoutMs ?? 5_000);
      // A failed create (in `run`) ends the flush early.
      const failed = () => state === "failed";
      while ((pumping || queue.length > 0) && now() < flushDeadline && !failed()) {
        if (!pumping) pump();
        await Promise.race([pumping, sleep(250)]);
      }
      // Anything still queued is lost; the pump ends on its own at its next step.
      if (queue.some((item) => !item.sending)) {
        for (let index = queue.length - 1; index >= 0; index -= 1) {
          if (queue[index]!.sending) continue;
          queuedBytes -= queue[index]!.bytes.byteLength;
          queue.splice(index, 1);
          droppedChunks += 1;
        }
      }
      if (state !== "failed") state = "stopped";
      changed();
    },
  };
}

/**
 * Capture on the web: a MediaRecorder on a copy of the microphone track, cut
 * every few seconds. Every two minutes a new one starts a new run (its first
 * chunk carries the header, and the server decodes a run from it), a second
 * before the old one stops, so nothing is lost between runs. And about one
 * JPEG a second of the shared camera or screen, scaled to at most 720
 * pixels, skipping frames that look the same as the last one uploaded.
 */
export function webCallCaptureSources(
  options: {
    timesliceMs?: number;
    /** How often a new MediaRecorder run starts (see CALL_RECORDER_AUDIO_RUN_MS). */
    runMs?: number;
    runOverlapMs?: number;
    frameIntervalMs?: number;
    frameMaxLongSide?: number;
    frameMaxShortSide?: number;
    jpegQuality?: number;
  } = {},
): CallCaptureSources {
  const timesliceMs = options.timesliceMs ?? CALL_RECORDER_AUDIO_TIMESLICE_MS;
  const runMs = options.runMs ?? CALL_RECORDER_AUDIO_RUN_MS;
  const overlapMs = options.runOverlapMs ?? CALL_RECORDER_AUDIO_RUN_OVERLAP_MS;
  const intervalMs = options.frameIntervalMs ?? CALL_RECORDER_FRAME_INTERVAL_MS;
  const frameLimits = {
    maxLongSide: options.frameMaxLongSide ?? CALL_RECORDER_FRAME_MAX_LONG_SIDE,
    maxShortSide: options.frameMaxShortSide ?? CALL_RECORDER_FRAME_MAX_SHORT_SIDE,
  };
  const quality = options.jpegQuality ?? 0.7;
  return {
    audio(microphone, sink) {
      const Recorder = (globalThis as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
      const source = microphone.getAudioTracks()[0];
      if (!Recorder || !source) return null;
      const mimeType = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/mp4",
        "audio/ogg;codecs=opus",
      ].find(
        (type) => typeof Recorder.isTypeSupported !== "function" || Recorder.isTypeSupported(type),
      );
      if (!mimeType) return null;
      // A copy: stopping the recording never stops the call's microphone.
      const track = source.clone();
      const stream = new MediaStream([track]);
      let current: MediaRecorder | null = null;
      const retiring = new Set<MediaRecorder>();
      // Each run's chunks go out after the previous run's last one, so a run
      // stays whole in chunk order even while two overlap.
      let previousRunDone: Promise<void> = Promise.resolve();
      let stopped = false;
      const begin = (): MediaRecorder | null => {
        let next: MediaRecorder;
        try {
          next = new Recorder(stream, { mimeType, audioBitsPerSecond: 32_000 });
        } catch {
          return null;
        }
        let lastAt = sink.clockMs();
        let first = true;
        let chain = previousRunDone;
        let finish: () => void = () => {};
        previousRunDone = new Promise<void>((done) => {
          finish = done;
        });
        next.ondataavailable = (event: BlobEvent) => {
          const at = sink.clockMs();
          const startMs = lastAt;
          lastAt = at;
          if (!event.data || event.data.size === 0) return;
          const read = event.data.arrayBuffer();
          chain = chain
            .then(async () => {
              const buffer = await read;
              sink.audio({
                bytes: new Uint8Array(buffer),
                startMs,
                durationMs: at - startMs,
                // Its first chunk carries the container header.
                ...(first ? { startsRun: true } : {}),
              });
              first = false;
            })
            .catch(() => undefined);
        };
        // The last chunk is handed over before `stop` fires.
        next.onstop = () => void chain.then(finish);
        try {
          next.start(timesliceMs);
        } catch {
          finish();
          return null;
        }
        return next;
      };
      const retire = (recorder: MediaRecorder | null, afterMs: number) => {
        if (!recorder || recorder.state === "inactive") return;
        retiring.add(recorder);
        setTimeout(() => {
          retiring.delete(recorder);
          if (recorder.state !== "inactive") recorder.stop();
        }, afterMs);
      };
      // A new run, overlapping the one it replaces so nothing falls between.
      const rotate = () => {
        if (stopped) return;
        const next = begin();
        if (!next) return;
        const previous = current;
        current = next;
        retire(previous, overlapMs);
      };
      current = begin();
      if (!current) {
        track.stop();
        return null;
      }
      const timer = setInterval(rotate, runMs);
      return {
        mimeType: mimeType.split(";")[0]!,
        setMuted(muted) {
          // A disabled track records silence; the clock keeps running.
          track.enabled = !muted;
        },
        restart: rotate,
        async stop() {
          stopped = true;
          clearInterval(timer);
          const recorders = [current, ...retiring];
          current = null;
          retiring.clear();
          for (const recorder of recorders) {
            if (recorder && recorder.state !== "inactive") recorder.stop();
          }
          await Promise.race([
            previousRunDone,
            new Promise<void>((done) => setTimeout(done, 2_000)),
          ]);
          track.stop();
        },
      };
    },
    frames(video, sink) {
      if (typeof document === "undefined") return null;
      const element = document.createElement("video");
      element.muted = true;
      element.playsInline = true;
      element.srcObject = new MediaStream([video]);
      void element.play().catch(() => undefined);
      const canvas = document.createElement("canvas");
      const filter = createCallFrameFilter((frame) => sink.frame(frame));
      let busy = false;
      const timer = setInterval(() => {
        if (busy || element.videoWidth === 0 || element.videoHeight === 0) return;
        busy = true;
        const atMs = sink.clockMs();
        const size = callRecorderFrameSize(element.videoWidth, element.videoHeight, frameLimits);
        canvas.width = size.width;
        canvas.height = size.height;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context?.drawImage(element, 0, 0, canvas.width, canvas.height);
        // A canvas that cannot be read (tainted) just uploads every frame.
        let signature: Uint8Array | null = null;
        try {
          const image = context?.getImageData(0, 0, canvas.width, canvas.height);
          if (image) signature = callFrameSignatureFromRgba(image.data, image.width, image.height);
        } catch {
          signature = null;
        }
        canvas.toBlob(
          (blob) => {
            busy = false;
            if (!blob) return;
            void blob
              .arrayBuffer()
              .then((buffer) => filter.offer({ bytes: new Uint8Array(buffer), atMs, signature }))
              .catch(() => undefined);
          },
          "image/jpeg",
          quality,
        );
      }, intervalMs);
      return {
        stop() {
          clearInterval(timer);
          filter.flush();
          element.pause();
          element.srcObject = null;
        },
      };
    },
  };
}

/**
 * The native side of call capture on React Native: a tap on the call's
 * audio device that hands out encoded chunks (AAC in ADTS on iOS and
 * Android), and a sink on the shared video track that hands out JPEG frames.
 * The native module owns encoding and scaling; times are taken here.
 */
export type NativeCallCapture = {
  /** The codec of every audio chunk; `audio/aac` (ADTS) for the built-in taps. */
  readonly audioMimeType: string;
  /**
   * Start the tap. Each chunk may say how much audio it holds: the chunk is
   * then placed to end when it arrived, so audio the device never delivered
   * (an interruption, a ringing line) becomes an honest gap rather than a
   * stretched chunk.
   */
  startAudio(options: {
    timesliceMs: number;
    onChunk(bytes: Uint8Array, info?: { durationMs?: number }): void;
  }): void;
  /** Tap silence while the caller is muted. */
  setAudioMuted(muted: boolean): void;
  stopAudio(): Promise<void>;
  startFrames(options: {
    track: MediaStreamTrack;
    intervalMs: number;
    /** Scale each frame down to fit within these (see callRecorderFrameSize). */
    maxLongSide: number;
    maxShortSide: number;
    /**
     * Each JPEG frame, with its signature when the native side computes one
     * (CALL_FRAME_SIGNATURE_COLUMNS x CALL_FRAME_SIGNATURE_ROWS cell means of
     * brightness, row by row): a frame that looks the same as the last one
     * uploaded is then held back. Without one every frame goes up.
     */
    onFrame(bytes: Uint8Array, info?: { signature?: Uint8Array }): void;
  }): void;
  stopFrames(): void;
};

export function nativeCallCaptureSources(native: NativeCallCapture): CallCaptureSources {
  return {
    audio(_microphone, sink) {
      let lastEnd = sink.clockMs();
      native.startAudio({
        timesliceMs: CALL_RECORDER_AUDIO_TIMESLICE_MS,
        onChunk: (bytes, info) => {
          const at = sink.clockMs();
          const held = info?.durationMs;
          const durationMs =
            typeof held === "number" && Number.isFinite(held) && held > 0
              ? Math.round(held)
              : at - lastEnd;
          // Back to back with the previous chunk unless audio stopped coming:
          // a chunk handed over a little late (the bridge's delivery jitter)
          // is no gap, and must not push every later chunk off the call clock.
          const arrivedStart = at - durationMs;
          const startMs =
            arrivedStart - lastEnd > NATIVE_AUDIO_DELIVERY_JITTER_MS ? arrivedStart : lastEnd;
          lastEnd = startMs + durationMs;
          sink.audio({ bytes, startMs, durationMs });
        },
      });
      // ADTS frames stand alone: a lost chunk needs no new run.
      return {
        mimeType: native.audioMimeType,
        setMuted: (muted) => native.setAudioMuted(muted),
        stop: () => native.stopAudio(),
      };
    },
    frames(track, sink) {
      const filter = createCallFrameFilter((frame) => sink.frame(frame));
      native.startFrames({
        track,
        intervalMs: CALL_RECORDER_FRAME_INTERVAL_MS,
        maxLongSide: CALL_RECORDER_FRAME_MAX_LONG_SIDE,
        maxShortSide: CALL_RECORDER_FRAME_MAX_SHORT_SIDE,
        onFrame: (bytes, info) =>
          filter.offer({ bytes, atMs: sink.clockMs(), signature: info?.signature ?? null }),
      });
      return {
        stop: () => {
          filter.flush();
          native.stopFrames();
        },
      };
    },
  };
}
