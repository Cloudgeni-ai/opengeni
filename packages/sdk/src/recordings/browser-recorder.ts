import type { RecordingCaptureSource } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import type { DesktopSystemAudioErrorCode } from "../desktop-bridge";
import {
  type LiveTranscriber,
  type LiveTranscriptTransport,
  createLiveTranscriber,
} from "../recording-live";
import { ownerNameField } from "../recording-owner";
import {
  SILENT_MICROPHONE_AFTER_MS,
  SILENT_MICROPHONE_LEVEL,
  SILENT_MICROPHONE_REOPENS,
} from "../recording-silence";
import { createIndexedDbRecordingChunkStore } from "./chunk-stores";
import {
  type Recorder,
  RecorderCaptureError,
  type RecorderErrorCode,
  type RecorderOptions,
  type RecorderPlatform,
  type RecorderSnapshot,
  type RecorderTrackLoss,
} from "./recorder-types";
import { holdRecordingLock, recordingLockHeld } from "./recording-lock";
import { defaultSystemAudioSource, displaySystemAudioSource } from "./system-audio";
import type { RecordingTransport } from "./upload-types";
import { RecordingUploader } from "./uploader";

const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];

/** The audio format this browser records in, or null when it cannot record. */
export function preferredRecordingMimeType(): string | null {
  const recorder = (globalThis as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
  if (!recorder) return null;
  if (typeof recorder.isTypeSupported !== "function") return "";
  return PREFERRED_MIME_TYPES.find((type) => recorder.isTypeSupported(type)) ?? "";
}

/** SHA-256 of bytes as lowercase hex, with Web Crypto. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type TrackCapture = {
  trackNumber: number;
  source: RecordingCaptureSource;
  label: string;
  stream: MediaStream;
  /** Ends a capture that stopping its tracks alone doesn't (the desktop app's). */
  release?: () => void;
  /** Opens its source again after it went away. */
  reopen?: () => Promise<ReopenedSource>;
  /** Its device went away; see the snapshot's `lost`. */
  lost?: RecorderTrackLoss;
  /** When the silence watch first saw it recording (performance.now()), until it is heard. */
  listeningSince?: number;
  /** It has delivered sound since it opened. */
  heard?: boolean;
  /** See the snapshot's `silent`. */
  silent?: true;
  /** Settles once the recorder stopped when its device went away has saved its last chunk. */
  stopped?: Promise<void>;
  /** When its recorder last handed over audio, or started (performance.now()). */
  lastDataAt?: number;
  /** A chunk couldn't be saved: later ones are dropped, so the track has no gap. */
  unsaved?: true;
  /** What feeds the level meter and the live transcript from `stream`. */
  taps?: MediaStreamAudioSourceNode[];
  recorder: MediaRecorder;
  analyser: AnalyserNode | null;
  nextChunk: number;
  chunkStartedAt: number;
  writes: Promise<void>;
  /** The live transcript of this track, while `liveTranscript` is on. */
  live?: LiveTranscriber;
  pcm?: AudioWorkletNode;
};

/**
 * An audio worklet that hands the main thread a tenth of a second of 16-bit
 * mono PCM at a time, for the live transcript.
 */
const LIVE_PCM_WORKLET = `
class OpenGeniLivePcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = Math.round(sampleRate / 10);
    this.buffer = new Int16Array(this.size);
    this.filled = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const length = channels[0].length;
    for (let index = 0; index < length; index++) {
      let sample = 0;
      for (const channel of channels) sample += channel[index];
      sample = Math.max(-1, Math.min(1, sample / channels.length));
      this.buffer[this.filled++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      if (this.filled === this.size) {
        this.port.postMessage(this.buffer, [this.buffer.buffer]);
        this.buffer = new Int16Array(this.size);
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor("opengeni-live-pcm", OpenGeniLivePcm);
`;

function liveTransport(client: RecordingTransport): LiveTranscriptTransport | null {
  return client.createRecordingLiveSession && client.appendRecordingLiveSegments
    ? (client as LiveTranscriptTransport)
    : null;
}

/**
 * Record the microphone and, optionally, shared tab or system audio in the
 * browser, each as its own track, saving every few seconds locally and
 * uploading in the background.
 */
export function createBrowserRecorder(options: RecorderOptions): Recorder {
  let snapshot: RecorderSnapshot = {
    state: "idle",
    recordingId: null,
    elapsedMilliseconds: 0,
    tracks: [],
    upload: null,
    error: null,
  };
  const emit = (patch: Partial<RecorderSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    options.onChange?.(snapshot);
  };
  const uploader =
    options.uploader ??
    new RecordingUploader({
      client: options.client,
      store: options.store ?? createIndexedDbRecordingChunkStore(),
    });
  let unsubscribe: (() => void) | null = null;
  // Until someone names it, a name the server found replaces the guess shown.
  let titleIsGuess = !options.title || options.titleSource === "app";
  const watchUploads = () => {
    unsubscribe ??= uploader.subscribe((status) => {
      if (status.recordingId !== snapshot.recordingId) return;
      emit({
        upload: status,
        ...(status.serverTitle && titleIsGuess ? { title: status.serverTitle } : {}),
        ...(status.failed
          ? {
              error: {
                code: "upload_failed" as const,
                message: status.failed.message,
              },
            }
          : {}),
      });
    });
  };
  const captures: TrackCapture[] = [];
  let audioContext: AudioContext | null = null;
  let lock: { release: () => void } | null = null;
  let wakeLock: { release(): Promise<void> } | null = null;
  let startedAt = 0;
  let pausedAt: number | null = null;
  let pausedTotal = 0;
  let ticker: ReturnType<typeof setInterval> | null = null;
  const timeslice = options.timesliceMilliseconds ?? DEFAULT_TIMESLICE_MILLISECONDS;
  // Without a timeslice the last chunk is the whole recording, which takes longer.
  const stopWait =
    timeslice > 0 ? RECORDER_STOP_WAIT_MILLISECONDS : RECORDER_STOP_WAIT_WHOLE_MILLISECONDS;
  /** Goes up with every start and discard, so a start that was discarded meanwhile gives up. */
  let attempt = 0;
  // Set while, and after, a recording this device couldn't save ends by itself.
  let selfEnding: Promise<"saved" | "slow" | "discarded"> | null = null;
  const elapsed = () => Math.max(0, (pausedAt ?? performance.now()) - startedAt - pausedTotal);
  const onHidden = () => {
    if (globalThis.document?.visibilityState === "hidden") {
      for (const capture of captures) {
        if (capture.recorder.state === "recording") capture.recorder.requestData();
      }
    }
  };

  const fail = (code: RecorderErrorCode, message: string, reason?: DesktopSystemAudioErrorCode) => {
    emit({
      state: "failed",
      error: { code, message, ...(reason ? { reason } : {}) },
    });
  };

  const liveSnapshot = () =>
    captures.flatMap((capture) => (capture.live ? [capture.live.snapshot] : []));

  /** Tap each track's audio for the live transcript. Recording never waits on it. */
  const startLive = async (recordingId: string) => {
    const transport = liveTransport(options.client);
    if (!options.liveTranscript || !transport) return;
    for (const capture of captures) {
      capture.live = createLiveTranscriber({
        client: transport,
        workspaceId: options.workspaceId,
        recordingId,
        trackNumber: capture.trackNumber,
        ...(options.liveWebSocket ? { WebSocket: options.liveWebSocket } : {}),
        mediaTrack: capture.stream.getAudioTracks()[0] ?? null,
        onChange: () => emit({ live: liveSnapshot() }),
      });
    }
    emit({ live: liveSnapshot() });
    const context = audioContext;
    if (!context?.audioWorklet || typeof AudioWorkletNode === "undefined") {
      for (const capture of captures) capture.live?.abort();
      emit({ live: null });
      return;
    }
    const url = URL.createObjectURL(new Blob([LIVE_PCM_WORKLET], { type: "text/javascript" }));
    try {
      await context.audioWorklet.addModule(url);
    } catch {
      for (const capture of captures) capture.live?.abort();
      emit({ live: null });
      return;
    } finally {
      URL.revokeObjectURL(url);
    }
    if (context !== audioContext) return;
    if (context.state === "suspended") void context.resume().catch(() => undefined);
    for (const capture of captures) {
      const live = capture.live;
      if (!live) continue;
      const node = new AudioWorkletNode(context, "opengeni-live-pcm");
      // Where this track's live audio sits in the recording, counted in the
      // audio's own samples like the recording itself. The wall clock drifts
      // from the audio clock, and messages arrive late when the page is busy,
      // so it would make continuous audio look like a pause.
      let clock: number | null = null;
      node.port.onmessage = (event: MessageEvent<Int16Array>) => {
        // Paused audio is not recorded, so it is not transcribed either.
        if (snapshot.state !== "recording") return;
        const samples = event.data;
        const duration = (samples.length / context.sampleRate) * 1_000;
        clock ??= Math.max(0, elapsed() - duration);
        live.push(samples, context.sampleRate, clock);
        clock += duration;
      };
      // A node nobody listens to may not run; its output is silence.
      node.connect(context.destination);
      capture.pcm = node;
      tapStream(capture);
    }
  };

  const stopLiveTaps = () => {
    for (const capture of captures) {
      if (!capture.pcm) continue;
      capture.pcm.port.onmessage = null;
      capture.pcm.disconnect();
      delete capture.pcm;
    }
  };

  const cleanupMedia = () => {
    stopLiveTaps();
    for (const capture of captures) {
      for (const track of capture.stream.getTracks()) track.stop();
      capture.release?.();
    }
    void audioContext?.close().catch(() => undefined);
    audioContext = null;
    if (ticker) clearInterval(ticker);
    ticker = null;
    globalThis.document?.removeEventListener("visibilitychange", onHidden);
    void wakeLock?.release().catch(() => undefined);
    wakeLock = null;
  };

  const openStreams = async (): Promise<
    Array<Omit<TrackCapture, "recorder" | "analyser" | "nextChunk" | "chunkStartedAt" | "writes">>
  > => {
    const media = globalThis.navigator?.mediaDevices;
    if (!media?.getUserMedia)
      throw new RecorderCaptureError("unsupported", "This browser cannot record audio.");
    const opened: Array<
      Omit<TrackCapture, "recorder" | "analyser" | "nextChunk" | "chunkStartedAt" | "writes">
    > = [];
    const openMicrophone = async (constraints: MediaTrackConstraints): Promise<MediaStream> => {
      try {
        return await media.getUserMedia({ audio: constraints });
      } catch (error) {
        const name = (error as { name?: string }).name;
        throw new RecorderCaptureError(
          name === "NotAllowedError" || name === "SecurityError"
            ? "microphone_denied"
            : "microphone_unavailable",
          name === "NotAllowedError" || name === "SecurityError"
            ? "Microphone access was not allowed."
            : "No microphone could be opened.",
        );
      }
    };
    try {
      if (options.microphone !== false) {
        const constraints: MediaTrackConstraints =
          typeof options.microphone === "object"
            ? options.microphone
            : {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
              };
        const stream = await openMicrophone(constraints);
        opened.push({
          trackNumber: 0,
          source: "microphone",
          label: stream.getAudioTracks()[0]?.label || "Microphone",
          stream,
          // Asked without the device's id, so it is whichever microphone is current.
          reopen: async () => ({ stream: await openMicrophone(constraints) }),
        });
      }
      if (options.systemAudio && options.purpose !== "dictation") {
        const source =
          options.systemAudioSource ?? defaultSystemAudioSource() ?? displaySystemAudioSource();
        const shared = await source.open();
        opened.push({
          trackNumber: opened.length,
          source: "system",
          label: shared.label,
          stream: shared.stream,
          release: shared.stop,
          // Only on a click: the browser asks what to share again.
          reopen: async () => {
            const again = await source.open();
            return { stream: again.stream, label: again.label, release: again.stop };
          },
        });
      }
    } catch (error) {
      for (const item of opened) {
        for (const track of item.stream.getTracks()) track.stop();
        item.release?.();
      }
      throw error;
    }
    if (opened.length === 0) {
      throw new RecorderCaptureError("unsupported", "Choose at least one audio source to record.");
    }
    return opened;
  };

  /** The tracks as the snapshot shows them. */
  const trackList = (): RecorderSnapshot["tracks"] =>
    captures.map(({ trackNumber, source, label, lost, silent }) => ({
      trackNumber,
      source,
      label,
      ...(lost ? { lost } : {}),
      ...(silent && !lost ? { silent } : {}),
    }));

  /** Whether `recordingId` is still being recorded here. */
  const recording = (recordingId: string) =>
    snapshot.recordingId === recordingId &&
    (snapshot.state === "recording" || snapshot.state === "paused");

  /** How many more times this recording opens a microphone again that sends only digital silence. */
  let silentReopensLeft = SILENT_MICROPHONE_REOPENS;

  /**
   * A microphone that has sent nothing but digital silence since it opened
   * is opened again, once per recording, with its old input let go first so
   * the system sets the device up afresh: a Bluetooth headset whose
   * microphone link never came up usually works on the next try. If it is
   * still silent, the track says so (`silent`). Exact zeros never come from
   * a working microphone, even in a quiet room, so a pause in speech never
   * counts. Only judged while the audio graph runs: a suspended one reads
   * as silence whatever the microphone sends.
   */
  const watchMicrophones = (recordingId: string) => {
    const running = snapshot.state === "recording" && audioContext?.state === "running";
    const now = performance.now();
    for (const capture of captures) {
      if (capture.source !== "microphone" || capture.heard || capture.lost || !capture.analyser) {
        continue;
      }
      if (!running) {
        delete capture.listeningSince;
        continue;
      }
      capture.listeningSince ??= now;
      if (analyserLevel(capture.analyser) > SILENT_MICROPHONE_LEVEL) {
        capture.heard = true;
        if (capture.silent) {
          delete capture.silent;
          emit({ tracks: trackList() });
        }
        continue;
      }
      if (capture.silent || now - capture.listeningSince < SILENT_MICROPHONE_AFTER_MS) continue;
      if (capture.reopen && silentReopensLeft > 0) {
        silentReopensLeft -= 1;
        void lose(capture, recordingId, { letGo: true });
      } else {
        capture.silent = true;
        emit({ tracks: trackList() });
      }
    }
  };

  /** Feed the level meter and the live transcript, while it runs, from the capture's stream. */
  const tapStream = (capture: TrackCapture) => {
    for (const tap of capture.taps ?? []) tap.disconnect();
    capture.taps = [];
    if (!audioContext) return;
    for (const node of [capture.analyser, capture.pcm]) {
      if (!node) continue;
      const tap = audioContext.createMediaStreamSource(capture.stream);
      tap.connect(node);
      capture.taps.push(tap);
    }
  };

  /** Save the capture's chunks in order, and notice when its device goes away. */
  const record = (capture: TrackCapture, recordingId: string) => {
    const recorder = capture.recorder;
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) capture.lastDataAt = performance.now();
      const start = capture.chunkStartedAt;
      const end = elapsed();
      capture.chunkStartedAt = end;
      // Chain writes so chunks of a track are stored in order.
      capture.writes = capture.writes
        .then(async () => {
          if (!capture.unsaved) await saveChunk(capture, event.data, recordingId, start, end);
        })
        .catch((error: unknown) => {
          capture.unsaved = true;
          saveFailed(recordingId, errorMessage(error));
        });
    };
    // A recorder that fails stops for good while its device may still be
    // there: the track is lost like one whose device went away.
    recorder.addEventListener("error", () => {
      if (capture.recorder !== recorder) return;
      void lose(capture, recordingId, { letGo: capture.source === "microphone" });
    });
    for (const track of capture.stream.getAudioTracks()) {
      track.addEventListener("ended", () => void lose(capture, recordingId), { once: true });
    }
    capture.lastDataAt = performance.now();
    recorder.start(timeslice);
  };

  /**
   * A microphone recorder that hands over no audio for
   * {@link STALLED_RECORDER_TIMESLICES} timeslices (of at least the default
   * 5 seconds) has stopped capturing
   * although nothing said so (no `ended`, no `error`). It is let go and opened
   * again like a microphone that went away, and records on in the same track.
   */
  const watchRecorders = (recordingId: string) => {
    // Without a timeslice a recorder hands over audio only when it stops.
    if (snapshot.state !== "recording" || !(timeslice > 0)) return;
    const now = performance.now();
    // Short timeslices still get the default grace: a stall is long silence
    // from the recorder, not one late chunk.
    const stalledAfter =
      Math.max(timeslice, DEFAULT_TIMESLICE_MILLISECONDS) * STALLED_RECORDER_TIMESLICES;
    for (const capture of captures) {
      if (
        capture.source === "microphone" &&
        capture.reopen &&
        !capture.lost &&
        capture.recorder.state === "recording" &&
        capture.lastDataAt !== undefined &&
        now - capture.lastDataAt > stalledAfter
      ) {
        void lose(capture, recordingId, { letGo: true });
      }
    }
  };

  /**
   * The device behind a track went away: the microphone was unplugged or
   * turned off, or the person stopped sharing tab or screen audio. The other
   * tracks record on, and so does the meeting. The microphone is opened again
   * as soon as there is one and records on in the same track: its new
   * recorder's chunks start a new run, which the server places on the
   * recording's timeline where it began. Shared audio can't come back
   * without the person, so that track stays stopped until `reconnect`.
   * `letGo` stops its input too, for a source that is still there but sends
   * nothing, so it is set up afresh when opened again.
   */
  const lose = async (capture: TrackCapture, recordingId: string, { letGo = false } = {}) => {
    if (capture.lost || !recording(recordingId)) return;
    const waits = capture.source === "microphone" && Boolean(capture.reopen);
    capture.lost = waits ? "reconnecting" : "stopped";
    emit({ tracks: trackList() });
    const recorder = capture.recorder;
    if (recorder.state !== "inactive") {
      capture.stopped = stopRecorder(recorder, stopWait);
      await capture.stopped;
    }
    if (letGo) {
      // The live transcript holds a copy of the input too; the device is
      // only free once that copy stops as well.
      capture.live?.replaceTrack(null);
      for (const tap of capture.taps ?? []) tap.disconnect();
      capture.taps = [];
      for (const track of capture.stream.getTracks()) track.stop();
      capture.release?.();
      delete capture.release;
    }
    if (waits && recording(recordingId)) await waitForMicrophone(capture, recordingId);
  };

  /** Open the microphone again, trying whenever devices change and every few seconds. */
  const waitForMicrophone = async (capture: TrackCapture, recordingId: string) => {
    let wait = MICROPHONE_RETRY_FIRST_MILLISECONDS;
    while (recording(recordingId) && capture.reopen && capture.lost === "reconnecting") {
      let source: ReopenedSource | null = null;
      try {
        source = await capture.reopen();
      } catch (error) {
        // Refused, the browser would only refuse again (or ask the person
        // again and again): the track stays stopped.
        if (error instanceof RecorderCaptureError && error.code === "microphone_denied") {
          capture.lost = "stopped";
          if (recording(recordingId)) emit({ tracks: trackList() });
          return;
        }
      }
      if (source) {
        if (!recording(recordingId) || capture.lost !== "reconnecting") {
          closeSource(source);
          return;
        }
        recordOn(capture, source, recordingId);
        return;
      }
      await deviceChangeOr(wait);
      wait = Math.min(wait * 2, MICROPHONE_RETRY_MAX_MILLISECONDS);
    }
  };

  /** Record the track on from its reopened source, with a recorder of its own. */
  const recordOn = (capture: TrackCapture, source: ReopenedSource, recordingId: string) => {
    const { stream } = source;
    const mimeType = capture.recorder.mimeType;
    for (const track of capture.stream.getTracks()) track.stop();
    capture.release?.();
    capture.stream = stream;
    if (source.release) capture.release = source.release;
    else delete capture.release;
    capture.label = source.label || stream.getAudioTracks()[0]?.label || capture.label;
    capture.recorder = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: 32_000,
    });
    tapStream(capture);
    capture.live?.replaceTrack(stream.getAudioTracks()[0] ?? null);
    capture.chunkStartedAt = elapsed();
    delete capture.lost;
    // A new input is watched afresh.
    delete capture.listeningSince;
    delete capture.heard;
    delete capture.silent;
    record(capture, recordingId);
    if (snapshot.state === "paused") capture.recorder.pause();
    emit({ tracks: trackList() });
  };

  const saveChunk = async (
    capture: TrackCapture,
    data: Blob,
    recordingId: string,
    start: number,
    end: number,
  ) => {
    if (data.size === 0) return;
    const chunkNumber = capture.nextChunk++;
    const bytes = new Uint8Array(await data.arrayBuffer());
    await uploader.addChunk({
      recordingId,
      trackNumber: capture.trackNumber,
      chunkNumber,
      bytes,
      sha256: await sha256Hex(bytes),
      startMilliseconds: start,
      durationMilliseconds: Math.max(0, end - start),
    });
  };

  /**
   * End the capture: its last chunks are handed over, the microphone is let go
   * and what was captured is saved. "slow" when saving takes too long: it goes
   * on by itself, and the recording is finished once it is done. "discarded"
   * when the recording was thrown away meanwhile, so whatever is open now
   * belongs to a later one.
   */
  const endCapture = async (
    recordingId: string,
    stoppedAtMs: number,
  ): Promise<{ result: "saved" | "slow" | "discarded"; liveClosed: Promise<unknown> }> => {
    const ended = attempt;
    const ending = [...captures];
    const endedAt = new Date();
    await Promise.all(
      ending.map((capture) =>
        // A recorder its lost device stopped may still be handing over its last chunk.
        capture.recorder.state === "inactive"
          ? capture.stopped
          : stopRecorder(capture.recorder, stopWait),
      ),
    );
    if (ended !== attempt) return { result: "discarded", liveClosed: Promise.resolve() };
    // The live transcript finishes its last words while the upload completes.
    stopLiveTaps();
    const liveClosed = Promise.all(ending.map((capture) => capture.live?.close())).catch(
      () => undefined,
    );
    cleanupMedia();
    // Held until everything is saved, so no other tab finishes the recording short.
    const held = lock;
    lock = null;
    const saved = Promise.all(ending.map((capture) => capture.writes)).then(() => held?.release());
    if (await settledWithin(saved, STORAGE_WAIT_MILLISECONDS)) {
      return { result: ended === attempt ? "saved" : "discarded", liveClosed };
    }
    void saved
      .then(() => uploader.finish(recordingId, { endedAt, stoppedAtMs }))
      .catch(() => undefined);
    return { result: ended === attempt ? "slow" : "discarded", liveClosed };
  };

  // A save that fails while its recording is being discarded changes nothing.
  let discardedId: string | null = null;
  /**
   * This device couldn't save a chunk. Going on would record nothing more, so
   * the microphone is let go, what was saved is uploaded, and the recorder
   * shows why it ended.
   */
  const saveFailed = (recordingId: string, message: string) => {
    if (snapshot.recordingId !== recordingId || discardedId === recordingId) return;
    const error = { code: "capture_failed" as const, message };
    // Being stopped already: that goes on with what was saved.
    if (snapshot.state === "stopping") emit({ error });
    if (!recording(recordingId)) return;
    const stoppedAtMs = performance.now();
    let ended!: (result: "saved" | "slow" | "discarded") => void;
    selfEnding = new Promise((done) => (ended = done));
    emit({ state: "stopping", elapsedMilliseconds: elapsed(), error });
    void endCapture(recordingId, stoppedAtMs).then(({ result }) => {
      if (result === "saved") {
        void uploader.finish(recordingId, { stoppedAtMs }).catch(() => undefined);
      }
      if (result !== "discarded") emit({ state: "failed", error });
      ended(result);
    });
  };

  const emitIdle = () =>
    emit({
      state: "idle",
      recordingId: null,
      elapsedMilliseconds: 0,
      tracks: [],
      upload: null,
      live: null,
    });

  return {
    get snapshot() {
      return snapshot;
    },

    async start() {
      if (
        snapshot.state !== "idle" &&
        snapshot.state !== "failed" &&
        snapshot.state !== "stopped"
      ) {
        return;
      }
      const mimeType = preferredRecordingMimeType();
      if (mimeType === null) {
        fail("unsupported", "This browser cannot record audio.");
        return;
      }
      emit({
        state: "starting",
        // Discarding while this one starts must not reach the previous recording.
        recordingId: null,
        tracks: [],
        error: null,
        upload: null,
        elapsedMilliseconds: 0,
        live: null,
      });
      const started = ++attempt;
      selfEnding = null;
      let streams: Awaited<ReturnType<typeof openStreams>>;
      try {
        streams = await openStreams();
      } catch (error) {
        if (started !== attempt) return;
        if (error instanceof RecorderCaptureError) fail(error.code, error.message, error.reason);
        else fail("capture_failed", errorMessage(error));
        return;
      }
      if (started !== attempt) {
        for (const item of streams) closeSource(item);
        return;
      }
      const recordingId = crypto.randomUUID();
      captures.length = 0;
      let begun: Promise<void> = Promise.resolve();
      /** Nothing was recorded, so nothing is kept, also when it is stored late. */
      const discardUnrecorded = () =>
        void begun
          .catch(() => undefined)
          .then(() => uploader.discard(recordingId))
          .catch(() => undefined);
      try {
        const AudioContextClass =
          (globalThis as { AudioContext?: typeof AudioContext }).AudioContext ??
          (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        audioContext = AudioContextClass ? new AudioContextClass() : null;
        for (const item of streams) {
          const recorder = new MediaRecorder(item.stream, {
            ...(mimeType ? { mimeType } : {}),
            audioBitsPerSecond: 32_000,
          });
          let analyser: AnalyserNode | null = null;
          if (audioContext) {
            analyser = audioContext.createAnalyser();
            analyser.fftSize = 512;
          }
          const capture: TrackCapture = {
            ...item,
            recorder,
            analyser,
            nextChunk: 0,
            chunkStartedAt: 0,
            writes: Promise.resolve(),
          };
          tapStream(capture);
          captures.push(capture);
        }
        const recordedType = captures[0]!.recorder.mimeType || mimeType || "audio/webm";
        watchUploads();
        emit({ recordingId, title: options.title ?? null });
        begun = uploader.begin({
          workspaceId: options.workspaceId,
          ...(options.ownerId ? { ownerId: options.ownerId } : {}),
          recordingId,
          create: {
            recordingId,
            ...(options.purpose ? { purpose: options.purpose } : {}),
            ...(options.title ? { title: options.title } : {}),
            ...(options.title && options.titleSource ? { titleSource: options.titleSource } : {}),
            ...(options.visibility ? { visibility: options.visibility } : {}),
            startedAt: new Date().toISOString(),
            ...(options.externalRef ? { externalRef: options.externalRef } : {}),
            ...(options.metadata ? { metadata: options.metadata } : {}),
            ...(options.calendarEvent ? { calendarEvent: options.calendarEvent } : {}),
            ...(options.callApp ? { callApp: options.callApp } : {}),
            ...(options.transcription ? { transcription: options.transcription } : {}),
            ...ownerNameField(options.ownerName, captures),
            tracks: captures.map((capture) => ({
              trackNumber: capture.trackNumber,
              source: capture.source,
              mimeType: capture.recorder.mimeType || recordedType,
            })),
          },
        });
        const stored = await settledWithin(begun, STORAGE_WAIT_MILLISECONDS);
        // Discarded meanwhile, which closed its media: it must not record.
        if (started !== attempt) {
          discardUnrecorded();
          return;
        }
        if (!stored) throw new Error(STORAGE_SLOW_MESSAGE);
        lock = holdRecordingLock(recordingId);
        startedAt = performance.now();
        pausedAt = null;
        pausedTotal = 0;
        silentReopensLeft = SILENT_MICROPHONE_REOPENS;
        for (const capture of captures) record(capture, recordingId);
      } catch (error) {
        // Discarded meanwhile: that already closed what was open.
        if (started !== attempt) {
          discardUnrecorded();
          return;
        }
        for (const capture of captures) {
          capture.recorder.ondataavailable = null;
          if (capture.recorder.state !== "inactive") capture.recorder.stop();
        }
        cleanupMedia();
        // Those that got no recorder yet are closed here.
        for (const item of streams.slice(captures.length)) closeSource(item);
        captures.length = 0;
        lock?.release();
        lock = null;
        discardUnrecorded();
        emit({ recordingId: null });
        fail("capture_failed", errorMessage(error));
        return;
      }
      globalThis.document?.addEventListener("visibilitychange", onHidden);
      if (options.keepAwake !== false) {
        const wake = (
          globalThis.navigator as {
            wakeLock?: {
              request(type: "screen"): Promise<{ release(): Promise<void> }>;
            };
          }
        ).wakeLock;
        void wake
          ?.request("screen")
          .then((sentinel) => {
            wakeLock = sentinel;
          })
          .catch(() => undefined);
      }
      ticker = setInterval(() => {
        watchMicrophones(recordingId);
        watchRecorders(recordingId);
        emit({ elapsedMilliseconds: elapsed() });
      }, 250);
      emit({ state: "recording", recordingId, tracks: trackList() });
      void startLive(recordingId).catch(() => undefined);
    },

    pause() {
      if (snapshot.state !== "recording") return;
      for (const capture of captures)
        if (capture.recorder.state === "recording") capture.recorder.pause();
      for (const capture of captures) capture.live?.setPaused(true);
      pausedAt = performance.now();
      emit({
        state: "paused",
        pauseReason: "person",
        elapsedMilliseconds: elapsed(),
      });
    },

    resume() {
      if (snapshot.state !== "paused") return;
      if (pausedAt !== null) pausedTotal += performance.now() - pausedAt;
      pausedAt = null;
      for (const capture of captures)
        if (capture.recorder.state === "paused") capture.recorder.resume();
      for (const capture of captures) capture.live?.setPaused(false);
      // Silence and stalls are timed afresh from here: a pause is neither.
      const now = performance.now();
      for (const capture of captures) {
        delete capture.listeningSince;
        capture.lastDataAt = now;
      }
      emit({ state: "recording", pauseReason: null });
    },

    async reconnect(trackNumber) {
      const recordingId = snapshot.recordingId;
      const capture = captures.find((item) => item.trackNumber === trackNumber);
      if (!recordingId || !capture?.lost || !capture.reopen || !recording(recordingId)) return;
      // A dropped recorder hands over its last chunk before a new one starts.
      await capture.stopped;
      const source = await capture.reopen();
      if (!recording(recordingId) || !capture.lost) {
        closeSource(source);
        return;
      }
      recordOn(capture, source, recordingId);
    },

    async stop(stopOptions = {}) {
      const recordingId = snapshot.recordingId;
      if (
        recordingId &&
        selfEnding &&
        (snapshot.state === "stopping" || snapshot.state === "failed")
      ) {
        // It ends by itself; the caller still gets what was saved.
        const stopped = attempt;
        const result = await selfEnding;
        if (stopped !== attempt) return null;
        return result === "saved"
          ? await uploader.finish(recordingId, stopOptions)
          : snapshot.upload;
      }
      if (!recordingId || (snapshot.state !== "recording" && snapshot.state !== "paused")) {
        return snapshot.upload;
      }
      const stopped = attempt;
      const stoppedAtMs = performance.now();
      emit({ state: "stopping", elapsedMilliseconds: elapsed() });
      const { result, liveClosed } = await endCapture(recordingId, stoppedAtMs);
      if (result === "discarded") return null;
      if (result === "slow") {
        fail("capture_failed", STORAGE_SLOW_MESSAGE);
        return snapshot.upload;
      }
      let status: Awaited<ReturnType<typeof uploader.finish>>;
      try {
        status = await uploader.finish(recordingId, {
          ...stopOptions,
          endedAt: new Date(),
          stoppedAtMs,
        });
      } catch (error) {
        // What was recorded stays stored here either way. A caller that only
        // stopped waiting leaves the upload running.
        if (stopped === attempt) {
          if (stopOptions.signal?.aborted) emit({ state: "stopped" });
          else fail("upload_failed", errorMessage(error));
        }
        throw error;
      }
      await liveClosed;
      if (stopped !== attempt) return status;
      emit({
        state: status.failed ? "failed" : "stopped",
        upload: status,
        ...(status.failed
          ? {
              error: {
                code: "upload_failed" as const,
                message: status.failed.message,
              },
            }
          : {}),
      });
      return status;
    },

    async discard() {
      const { recordingId, state } = snapshot;
      const discarded = ++attempt;
      discardedId = recordingId;
      selfEnding = null;
      for (const capture of captures) {
        capture.recorder.ondataavailable = null;
        if (capture.recorder.state !== "inactive") capture.recorder.stop();
        capture.live?.abort();
      }
      cleanupMedia();
      lock?.release();
      lock = null;
      try {
        if (recordingId) await uploader.discard(recordingId);
      } catch (error) {
        // Nothing records any more, so the recorder must not stay busy.
        if (discarded === attempt) {
          if (state === "starting") emitIdle();
          else if (state !== "failed") emit({ state: "stopped" });
        }
        throw error;
      }
      // A recording started meanwhile goes on.
      if (discarded === attempt) emitIdle();
    },

    async rename(title: string) {
      const recordingId = snapshot.recordingId;
      if (!recordingId) throw new Error("Nothing is being recorded to rename.");
      await uploader.rename(options.workspaceId, recordingId, title);
      titleIsGuess = false;
      if (snapshot.recordingId === recordingId) emit({ title });
    },

    inputStream(trackNumber: number) {
      if (snapshot.state !== "recording" && snapshot.state !== "paused") return null;
      return captures.find((capture) => capture.trackNumber === trackNumber)?.stream ?? null;
    },

    levels() {
      const levels: Record<number, number> = {};
      for (const capture of captures) {
        if (!capture.analyser) continue;
        levels[capture.trackNumber] = analyserLevel(capture.analyser);
      }
      return levels;
    },
  };
}

/** An analyser's level now: RMS mapped onto a perceptual-ish 0..1 scale (x 4). */
function analyserLevel(analyser: AnalyserNode): number {
  const samples = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.min(1, Math.sqrt(sum / samples.length) * 4);
}

/** How soon a microphone that went away is looked for again, doubling up to the most. */
const MICROPHONE_RETRY_FIRST_MILLISECONDS = 500;

const MICROPHONE_RETRY_MAX_MILLISECONDS = 8_000;

/** How often a recorder cuts a chunk unless told otherwise. */
const DEFAULT_TIMESLICE_MILLISECONDS = 5_000;

/** A microphone recorder that hands over no audio for this many timeslices has stalled. */
const STALLED_RECORDER_TIMESLICES = 6;

/** How long a recorder that is let go may take to report that it stopped. */
const RECORDER_STOP_WAIT_MILLISECONDS = 5_000;

/** The same for a recorder that hands over the whole recording only when it stops. */
const RECORDER_STOP_WAIT_WHOLE_MILLISECONDS = 30_000;

/** How long this device's storage may take before the recorder stops waiting on it. */
const STORAGE_WAIT_MILLISECONDS = 15_000;

const STORAGE_SLOW_MESSAGE = "This device's storage is not responding.";

/** Wait for `work`: false when it takes longer than `milliseconds`. Rejects when it does. */
async function settledWithin(work: Promise<unknown>, milliseconds: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((done) => {
    timer = setTimeout(() => done(false), milliseconds);
  });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stop a recorder and wait for its last chunk, which it hands over before it
 * reports stopped. A stalled one may never report it: after `wait` it is given
 * up on, and anything it hands over later is dropped rather than saved out of
 * order.
 */
function stopRecorder(recorder: MediaRecorder, wait: number): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(() => {
      recorder.ondataavailable = null;
      done();
    }, wait);
    recorder.addEventListener(
      "stop",
      () => {
        clearTimeout(timer);
        done();
      },
      { once: true },
    );
    try {
      recorder.stop();
    } catch {
      // Already stopped by its failure; the bound settles it.
    }
  });
}

/** Wait until the devices change (one was plugged in) or `milliseconds` pass. */
function deviceChangeOr(milliseconds: number): Promise<void> {
  const media = globalThis.navigator?.mediaDevices;
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      media?.removeEventListener?.("devicechange", finish);
      done();
    };
    const timer = setTimeout(finish, milliseconds);
    media?.addEventListener?.("devicechange", finish);
  });
}

/** A track's source opened again: its stream, and how to end a capture stopping it doesn't. */
type ReopenedSource = { stream: MediaStream; label?: string; release?: () => void };

function closeSource(source: ReopenedSource): void {
  for (const track of source.stream.getTracks()) track.stop();
  source.release?.();
}

/** The browser's capture: MediaRecorder, IndexedDB and cross-tab capture locks. */
export function browserRecorderPlatform(): RecorderPlatform {
  const browser = typeof window !== "undefined";
  const systemAudio = browser ? defaultSystemAudioSource() : null;
  return {
    supported: browser && preferredRecordingMimeType() !== null,
    systemAudioSupported: systemAudio !== null,
    systemAudioKind: systemAudio?.kind ?? null,
    createRecorder: createBrowserRecorder,
    createStore: () => createIndexedDbRecordingChunkStore(),
    isCaptureActive: recordingLockHeld,
  };
}
