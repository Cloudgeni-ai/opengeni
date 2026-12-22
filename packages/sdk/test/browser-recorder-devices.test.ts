import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  createBrowserRecorder,
  type RecorderSnapshot,
  type SystemAudioSource,
  type RecordingChunk,
  type RecordingTransport,
  type RecordingUploader,
  type RecordingUploadStatus,
} from "../src/recordings";

// A microphone track that can go away the way an unplugged one does.
class FakeTrack extends EventTarget {
  stopped = false;
  enabled = true;
  copies: FakeTrack[] = [];
  constructor(readonly label: string) {
    super();
  }
  /** A copy, as the live transcript sends over WebRTC. */
  clone() {
    const copy = new FakeTrack(this.label);
    this.copies.push(copy);
    return copy;
  }
  stop() {
    this.stopped = true;
  }
  /** The device went away: the browser ends the track (stop() itself never fires this). */
  unplug() {
    this.dispatchEvent(new Event("ended"));
  }
}

function fakeStream(track: FakeTrack): MediaStream {
  return {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
}

class FakeMediaRecorder extends EventTarget {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported(type: string) {
    return type.startsWith("audio/webm");
  }
  state: "inactive" | "recording" | "paused" = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  constructor(
    readonly stream: MediaStream,
    options?: { mimeType?: string },
  ) {
    super();
    this.mimeType = options?.mimeType ?? "audio/webm";
    FakeMediaRecorder.instances.push(this);
  }
  start() {
    this.state = "recording";
  }
  pause() {
    this.state = "paused";
  }
  resume() {
    this.state = "recording";
  }
  requestData() {}
  /** Cut a chunk, as the timeslice does. */
  slice(bytes = 4) {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)], { type: this.mimeType }) });
  }
  stop() {
    this.state = "inactive";
    // A real recorder hands over its last chunk, then reports stopped, a little later.
    setTimeout(() => {
      this.slice();
      this.dispatchEvent(new Event("stop"));
    }, 5);
  }
}

/** An uploader that keeps what the recorder hands it. */
function fakeUploader() {
  const chunks: RecordingChunk[] = [];
  let finished = false;
  const status = (recordingId: string): RecordingUploadStatus =>
    ({ recordingId, failed: null }) as unknown as RecordingUploadStatus;
  const uploader = {
    subscribe: () => () => undefined,
    begin: async () => undefined,
    addChunk: async (chunk: RecordingChunk) => {
      if (finished) throw new Error("a chunk arrived after the upload finished");
      chunks.push(chunk);
    },
    finish: async (recordingId: string) => {
      finished = true;
      return status(recordingId);
    },
    discard: async () => undefined,
  } as unknown as RecordingUploader;
  return { uploader, chunks };
}

let opened: FakeTrack[] = [];
/** What the next getUserMedia calls do: open a microphone, find none, or be refused. */
let microphone: Array<"ok" | "none" | "denied"> = [];
const devices = new EventTarget();
let originalRecorder: PropertyDescriptor | undefined;
let originalDevices: PropertyDescriptor | undefined;

beforeEach(() => {
  originalRecorder = Object.getOwnPropertyDescriptor(globalThis, "MediaRecorder");
  originalDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  opened = [];
  microphone = [];
  FakeMediaRecorder.instances = [];
  Object.assign(devices, {
    getUserMedia: async () => {
      const next = microphone.shift() ?? "ok";
      if (next === "denied") throw new DOMException("Permission denied", "NotAllowedError");
      if (next === "none") throw new DOMException("Requested device not found", "NotFoundError");
      const track = new FakeTrack(`Microphone ${opened.length + 1}`);
      opened.push(track);
      return fakeStream(track);
    },
  });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: devices });
  Object.defineProperty(globalThis, "MediaRecorder", {
    configurable: true,
    value: FakeMediaRecorder,
  });
});

afterEach(() => {
  restoreGlobal("MediaRecorder", originalRecorder);
  if (originalDevices) Object.defineProperty(navigator, "mediaDevices", originalDevices);
  else Reflect.deleteProperty(navigator, "mediaDevices");
});

const tick = (milliseconds = 20) => new Promise((done) => setTimeout(done, milliseconds));

async function recordMeeting(
  options: {
    systemAudio?: SystemAudioSource;
    client?: RecordingTransport;
    timesliceMilliseconds?: number;
  } = {},
) {
  const { uploader, chunks } = fakeUploader();
  const snapshots: RecorderSnapshot[] = [];
  const recorder = createBrowserRecorder({
    client: options.client ?? ({} as RecordingTransport),
    workspaceId: "workspace",
    uploader,
    keepAwake: false,
    ...(options.timesliceMilliseconds !== undefined
      ? { timesliceMilliseconds: options.timesliceMilliseconds }
      : {}),
    ...(options.client ? { liveTranscript: true } : {}),
    ...(options.systemAudio ? { systemAudio: true, systemAudioSource: options.systemAudio } : {}),
    onChange: (snapshot) => snapshots.push(snapshot),
  });
  await recorder.start();
  expect(recorder.snapshot.state).toBe("recording");
  return { recorder, chunks, snapshots };
}

/**
 * Puts back a global a test replaced, so later test files in the same process
 * can still assign their own.
 */
function restoreGlobal(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else Reflect.deleteProperty(globalThis, name);
}

describe("a microphone that goes away mid-recording", () => {
  test("is opened again and records on in the same track, as a new run", async () => {
    const { recorder, chunks, snapshots } = await recordMeeting();
    const first = FakeMediaRecorder.instances[0]!;
    first.slice();
    await tick();

    microphone.push("none");
    opened[0]!.unplug();
    await tick();
    expect(recorder.snapshot.tracks[0]?.lost).toBe("reconnecting");
    expect(snapshots.some((snapshot) => snapshot.tracks[0]?.lost === "reconnecting")).toBe(true);
    expect(recorder.snapshot.state).toBe("recording");

    // A microphone is plugged in again.
    devices.dispatchEvent(new Event("devicechange"));
    await tick();
    expect(recorder.snapshot.tracks[0]?.lost).toBeUndefined();
    expect(recorder.snapshot.tracks[0]?.label).toBe("Microphone 2");
    expect(opened[0]!.stopped).toBe(true);
    const second = FakeMediaRecorder.instances[1]!;
    expect(second.state).toBe("recording");
    expect(second.mimeType).toBe(first.mimeType);
    second.slice();
    await tick();

    await recorder.stop();
    // Numbering carries on through the gap, every chunk on track 0.
    expect(chunks.map((chunk) => [chunk.trackNumber, chunk.chunkNumber])).toEqual([
      [0, 0],
      [0, 1],
      [0, 2],
      [0, 3],
    ]);
    // The new run starts where the microphone came back, not at the old run's end.
    const resumedAt = chunks[2]!.startMilliseconds;
    expect(resumedAt).toBeGreaterThanOrEqual(
      chunks[1]!.startMilliseconds + chunks[1]!.durationMilliseconds,
    );
  });

  test("stays stopped when the browser refuses it, and the meeting still finishes", async () => {
    const { recorder, chunks } = await recordMeeting();
    microphone.push("denied");
    opened[0]!.unplug();
    await tick();
    devices.dispatchEvent(new Event("devicechange"));
    await tick();
    expect(recorder.snapshot.tracks[0]?.lost).toBe("stopped");
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    const status = await recorder.stop();
    expect(status).not.toBeNull();
    expect(recorder.snapshot.state).toBe("stopped");
    expect(chunks).toHaveLength(1);
  });

  test("stopping while it is away keeps its last chunk and opens nothing more", async () => {
    const { recorder, chunks } = await recordMeeting();
    microphone.push("none", "none", "none");
    opened[0]!.unplug();
    // Stop before the dropped recorder has handed over its last chunk.
    await recorder.stop();
    expect(chunks).toHaveLength(1);
    const tries = opened.length;
    devices.dispatchEvent(new Event("devicechange"));
    await tick(50);
    expect(opened.length).toBe(tries);
    expect(FakeMediaRecorder.instances).toHaveLength(1);
  });

  test("comes back paused when the recording is paused", async () => {
    const { recorder } = await recordMeeting();
    microphone.push("none");
    opened[0]!.unplug();
    await tick();
    recorder.pause();
    devices.dispatchEvent(new Event("devicechange"));
    await tick();
    expect(FakeMediaRecorder.instances[1]?.state).toBe("paused");
    recorder.resume();
    expect(FakeMediaRecorder.instances[1]?.state).toBe("recording");
    await recorder.stop();
  });

  test("refused, it is opened again when the person asks", async () => {
    const { recorder, chunks } = await recordMeeting();
    microphone.push("denied");
    opened[0]!.unplug();
    await tick();
    expect(recorder.snapshot.tracks[0]?.lost).toBe("stopped");
    await recorder.reconnect!(0);
    expect(recorder.snapshot.tracks[0]?.lost).toBeUndefined();
    FakeMediaRecorder.instances[1]!.slice();
    await recorder.stop();
    expect(chunks.map((chunk) => chunk.chunkNumber)).toEqual([0, 1, 2]);
  });
});

describe("shared audio that ends mid-recording", () => {
  test("stays stopped until the person shares again, then records on in its track", async () => {
    const shares: Array<{ track: FakeTrack; released: boolean }> = [];
    const systemAudio: SystemAudioSource = {
      kind: "display",
      async open() {
        const share = { track: new FakeTrack(`Tab ${shares.length + 1}`), released: false };
        shares.push(share);
        return {
          stream: fakeStream(share.track),
          label: share.track.label,
          stop: () => {
            share.released = true;
          },
        };
      },
    };
    const { recorder, chunks } = await recordMeeting({ systemAudio });
    expect(recorder.snapshot.tracks.map((track) => track.source)).toEqual(["microphone", "system"]);
    shares[0]!.track.unplug();
    await tick();
    // It never asks by itself: sharing needs the person.
    expect(recorder.snapshot.tracks[1]?.lost).toBe("stopped");
    expect(shares).toHaveLength(1);
    expect(recorder.snapshot.tracks[0]?.lost).toBeUndefined();

    await recorder.reconnect!(1);
    expect(shares).toHaveLength(2);
    expect(shares[0]!.released).toBe(true);
    expect(recorder.snapshot.tracks[1]).toMatchObject({ source: "system", label: "Tab 2" });
    expect(recorder.snapshot.tracks[1]?.lost).toBeUndefined();
    FakeMediaRecorder.instances[2]!.slice();
    await recorder.stop();
    expect(shares[1]!.released).toBe(true);
    const tabChunks = chunks.filter((chunk) => chunk.trackNumber === 1);
    expect(tabChunks.map((chunk) => chunk.chunkNumber)).toEqual([0, 1, 2]);
  });
});

describe("a microphone that sends only digital silence", () => {
  /** What the fake audio graph hears from every microphone: 0 is digital silence. */
  let heard = 0;
  let contextState: "running" | "suspended" = "running";
  let clock = 0;
  let nowSpy: ReturnType<typeof spyOn> | null = null;
  const originalAudioContext = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");

  class FakeAudioContext {
    sampleRate = 16_000;
    destination = {};
    audioWorklet = { addModule: async () => undefined };
    get state() {
      return contextState;
    }
    createAnalyser() {
      return {
        fftSize: 512,
        getFloatTimeDomainData(samples: Float32Array) {
          samples.fill(heard);
        },
      };
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    resume() {
      return Promise.resolve();
    }
    close() {
      return Promise.resolve();
    }
  }

  beforeEach(() => {
    heard = 0;
    contextState = "running";
    clock = 0;
    const real = performance.now.bind(performance);
    nowSpy = spyOn(performance, "now").mockImplementation(() => real() + clock);
    Object.defineProperty(globalThis, "AudioContext", {
      configurable: true,
      value: FakeAudioContext,
    });
  });

  afterEach(() => {
    nowSpy?.mockRestore();
    restoreGlobal("AudioContext", originalAudioContext);
  });

  /** Let time pass for the recorder's watch, which looks four times a second. */
  async function pass(milliseconds: number) {
    clock += milliseconds;
    await tick(320);
  }

  test("is opened again once, then marked silent until it sends sound", async () => {
    const { recorder, snapshots } = await recordMeeting();
    // The watch starts timing at its first look.
    await pass(0);
    await pass(1_000);
    expect(opened).toHaveLength(1);

    await pass(2_000);
    // Opened again from scratch: the old input is let go first.
    expect(opened).toHaveLength(2);
    expect(opened[0]!.stopped).toBe(true);
    expect(recorder.snapshot.tracks[0]?.lost).toBeUndefined();
    expect(recorder.snapshot.tracks[0]?.silent).toBeUndefined();

    // The new input is timed from the watch's first look at it.
    await pass(0);
    await pass(3_000);
    expect(opened).toHaveLength(2);
    expect(recorder.snapshot.tracks[0]?.silent).toBe(true);
    expect(snapshots.some((snapshot) => snapshot.tracks[0]?.silent)).toBe(true);

    heard = 0.01;
    await pass(300);
    expect(recorder.snapshot.tracks[0]?.silent).toBeUndefined();
    await recorder.stop();
  });

  test("never counts a working microphone as silent, even in a long pause", async () => {
    heard = 0.01;
    const { recorder } = await recordMeeting();
    await pass(300);
    heard = 0;
    await pass(10_000);
    await pass(10_000);
    expect(opened).toHaveLength(1);
    expect(recorder.snapshot.tracks[0]?.silent).toBeUndefined();
    await recorder.stop();
  });

  test("isn't judged while the audio graph is suspended", async () => {
    contextState = "suspended";
    const { recorder } = await recordMeeting();
    await pass(10_000);
    expect(opened).toHaveLength(1);
    expect(recorder.snapshot.tracks[0]?.silent).toBeUndefined();
    // Once it runs, silence is timed from then.
    contextState = "running";
    await pass(1_000);
    expect(opened).toHaveLength(1);
    await recorder.stop();
  });

  test("isn't judged while paused, and is timed afresh after resuming", async () => {
    const { recorder } = await recordMeeting();
    await pass(0);
    await pass(1_000);
    recorder.pause();
    await pass(10_000);
    recorder.resume();
    await pass(1_000);
    expect(opened).toHaveLength(1);
    await pass(2_000);
    expect(opened).toHaveLength(2);
    await recorder.stop();
  });

  test("with a live transcript over WebRTC, the copy is let go and the new input sent", async () => {
    class FakeWorkletNode {
      static instances: FakeWorkletNode[] = [];
      port: { onmessage: ((event: { data: Int16Array }) => void) | null } = { onmessage: null };
      constructor() {
        FakeWorkletNode.instances.push(this);
      }
      connect() {}
      disconnect() {}
    }
    const peers: Array<{ tracks: FakeTrack[]; replaced: Array<FakeTrack | null> }> = [];
    class FakePeer {
      connectionState = "new";
      onconnectionstatechange = null;
      readonly seen = { tracks: [] as FakeTrack[], replaced: [] as Array<FakeTrack | null> };
      constructor() {
        peers.push(this.seen);
      }
      addTrack(track: FakeTrack) {
        this.seen.tracks.push(track);
        return {
          replaceTrack: async (next: FakeTrack | null) => {
            this.seen.replaced.push(next);
          },
        };
      }
      createDataChannel() {
        return { readyState: "connecting", send() {}, close() {} };
      }
      async createOffer() {
        return { type: "offer", sdp: "offer" };
      }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    }
    const realFetch = globalThis.fetch;
    const originalWorkletNode = Object.getOwnPropertyDescriptor(globalThis, "AudioWorkletNode");
    const originalPeerConnection = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
    Object.defineProperty(globalThis, "AudioWorkletNode", {
      configurable: true,
      value: FakeWorkletNode,
    });
    Object.defineProperty(globalThis, "RTCPeerConnection", { configurable: true, value: FakePeer });
    globalThis.fetch = (async () =>
      new Response("answer", { status: 201 })) as unknown as typeof fetch;
    /** Copies of earlier inputs still running when the microphone is opened again. */
    const runningAtReopen: number[] = [];
    const open = (devices as unknown as { getUserMedia: () => Promise<MediaStream> }).getUserMedia;
    Object.assign(devices, {
      getUserMedia: () => {
        runningAtReopen.push(
          opened.flatMap((track) => track.copies).filter((copy) => !copy.stopped).length,
        );
        return open();
      },
    });
    try {
      const client = {
        createRecordingLiveSession: async () => ({
          providerId: "azure-openai",
          model: "gpt-4o-transcribe",
          protocol: "openai.realtime",
          url: "wss://ai.example/realtime",
          token: "ek_test",
          webrtcUrl: "https://ai.example/realtime/calls",
          audio: { encoding: "pcm_s16le", sampleRate: 24_000 },
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        appendRecordingLiveSegments: async () => ({}),
      } as unknown as RecordingTransport;
      const { recorder } = await recordMeeting({ client });
      await tick();
      // The worklet hands over audio, which starts the live session.
      FakeWorkletNode.instances[0]!.port.onmessage?.({ data: new Int16Array(1_600) });
      await tick();
      expect(peers).toHaveLength(1);
      expect(peers[0]!.tracks).toEqual([opened[0]!.copies[0]!]);

      await pass(0);
      await pass(3_000);
      expect(opened).toHaveLength(2);
      // Nothing held the old input when it was opened again.
      expect(runningAtReopen.at(-1)).toBe(0);
      // The same session now sends a copy of the new input.
      expect(peers).toHaveLength(1);
      expect(peers[0]!.replaced).toEqual([null, opened[1]!.copies[0]!]);
      expect(opened[1]!.copies[0]!.stopped).toBe(false);
      await recorder.stop();
    } finally {
      globalThis.fetch = realFetch;
      Object.assign(devices, { getUserMedia: open });
      restoreGlobal("AudioWorkletNode", originalWorkletNode);
      restoreGlobal("RTCPeerConnection", originalPeerConnection);
    }
  });
});

describe("a microphone recorder that stops handing over audio", () => {
  let clock = 0;
  let nowSpy: ReturnType<typeof spyOn> | null = null;

  beforeEach(() => {
    clock = 0;
    const real = performance.now.bind(performance);
    nowSpy = spyOn(performance, "now").mockImplementation(() => real() + clock);
  });

  afterEach(() => {
    nowSpy?.mockRestore();
  });

  /** Let time pass for the recorder's watch, which looks four times a second. */
  async function pass(milliseconds: number) {
    clock += milliseconds;
    await tick(320);
  }

  test("is opened again after six timeslices without audio, in the same track", async () => {
    const { recorder, chunks } = await recordMeeting();
    FakeMediaRecorder.instances[0]!.slice();
    await pass(29_000);
    expect(opened).toHaveLength(1);

    await pass(2_000);
    // Let go first, so the device is set up afresh.
    expect(opened).toHaveLength(2);
    expect(opened[0]!.stopped).toBe(true);
    expect(FakeMediaRecorder.instances).toHaveLength(2);
    expect(recorder.snapshot.tracks[0]?.lost).toBeUndefined();
    expect(recorder.snapshot.state).toBe("recording");

    FakeMediaRecorder.instances[1]!.slice();
    await recorder.stop();
    expect(chunks.map((chunk) => [chunk.trackNumber, chunk.chunkNumber])).toEqual([
      [0, 0],
      [0, 1],
      [0, 2],
      [0, 3],
    ]);
  });

  test("is left alone while it hands over audio, and while paused", async () => {
    const { recorder } = await recordMeeting();
    const first = FakeMediaRecorder.instances[0]!;
    await pass(25_000);
    first.slice();
    await pass(25_000);
    first.slice();
    recorder.pause();
    await pass(60_000);
    // Timed afresh after resuming.
    recorder.resume();
    await pass(25_000);
    expect(opened).toHaveLength(1);
    await pass(10_000);
    expect(opened).toHaveLength(2);
    await recorder.stop();
  });

  test("short or zero timeslices still get the default grace", async () => {
    for (const timesliceMilliseconds of [10, 0]) {
      const { recorder } = await recordMeeting({ timesliceMilliseconds });
      const before = opened.length;
      const current = FakeMediaRecorder.instances.at(-1)!;
      for (let step = 0; step < 4; step += 1) {
        current.slice();
        await pass(1_000);
      }
      expect(opened.length).toBe(before);
      // Without a timeslice nothing is handed over until Stop, which is no stall.
      if (timesliceMilliseconds === 0) {
        await pass(60_000);
        expect(opened.length).toBe(before);
      }
      await recorder.stop();
    }
  });

  test("that fails is opened again", async () => {
    const { recorder } = await recordMeeting();
    const first = FakeMediaRecorder.instances[0]!;
    first.state = "inactive";
    first.dispatchEvent(new Event("error"));
    await tick();
    expect(opened).toHaveLength(2);
    expect(opened[0]!.stopped).toBe(true);
    expect(FakeMediaRecorder.instances[1]!.state).toBe("recording");
    expect(recorder.snapshot.tracks[0]?.lost).toBeUndefined();
    // An error from the replaced recorder changes nothing.
    first.dispatchEvent(new Event("error"));
    await tick();
    expect(opened).toHaveLength(2);
    await recorder.stop();
  });

  test("that never reports stopped is given up on, and Stop still finishes", async () => {
    const { recorder, chunks } = await recordMeeting();
    const first = FakeMediaRecorder.instances[0]!;
    first.slice();
    // A stuck recorder: stop() makes it inactive, but it neither hands over
    // audio nor reports stopped.
    first.stop = () => {
      first.state = "inactive";
    };
    microphone.push("none", "none", "none", "none");
    await pass(31_000);
    expect(recorder.snapshot.tracks[0]?.lost).toBe("reconnecting");
    // Stop waits for it only up to the bound.
    const status = await recorder.stop();
    expect(status).not.toBeNull();
    expect(recorder.snapshot.state).toBe("stopped");
    // Audio it hands over after being given up on is not saved.
    first.slice();
    await tick();
    expect(chunks).toHaveLength(1);
  }, 20_000);
});
