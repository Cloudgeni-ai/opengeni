import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createBrowserRecorder,
  type RecordingChunk,
  type RecordingTransport,
  type RecordingUploader,
  type RecordingUploadStatus,
} from "../src/recordings";

// What the recorder does when the browser or this device's storage lets it down.

class FakeTrack extends EventTarget {
  stopped = false;
  label = "Microphone";
  stop() {
    this.stopped = true;
  }
}

class FakeMediaRecorder extends EventTarget {
  static instances: FakeMediaRecorder[] = [];
  static failure: "construct" | "start" | null = null;
  static isTypeSupported(type: string) {
    return type.startsWith("audio/webm");
  }
  state: "inactive" | "recording" | "paused" = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  /** What stopping does: report it, never report it, or throw. */
  stopping: "reports" | "silent" | "throws" = "reports";
  constructor(readonly stream: MediaStream) {
    super();
    if (FakeMediaRecorder.failure === "construct") throw new Error("Not supported here");
    FakeMediaRecorder.instances.push(this);
  }
  start() {
    if (FakeMediaRecorder.failure === "start") throw new Error("Could not start");
    this.state = "recording";
  }
  requestData() {}
  slice() {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(4)]) });
  }
  stop() {
    if (this.stopping === "throws") throw new Error("Already stopped");
    this.state = "inactive";
    if (this.stopping === "silent") return;
    setTimeout(() => {
      this.slice();
      this.dispatchEvent(new Event("stop"));
    }, 5);
  }
}

function fakeUploader(overrides: Record<string, unknown> = {}) {
  const chunks: RecordingChunk[] = [];
  const discarded: string[] = [];
  const begun: string[] = [];
  const uploader = {
    subscribe: () => () => undefined,
    begin: async ({ recordingId }: { recordingId: string }) => void begun.push(recordingId),
    addChunk: async (chunk: RecordingChunk) => void chunks.push(chunk),
    finish: async (recordingId: string) =>
      ({ recordingId, failed: null }) as unknown as RecordingUploadStatus,
    discard: async (recordingId: string) => void discarded.push(recordingId),
    ...overrides,
  } as unknown as RecordingUploader;
  return { uploader, chunks, discarded, begun };
}

let opened: FakeTrack[] = [];
/** Holds the microphone prompt open until called. */
let answerPrompt: (() => void) | null = null;
let holdPrompt = false;
const replaced = new Map<object, Map<string, PropertyDescriptor | undefined>>();

function replace(owner: object, name: string, value: unknown) {
  const names = replaced.get(owner) ?? new Map<string, PropertyDescriptor | undefined>();
  if (!names.has(name)) names.set(name, Object.getOwnPropertyDescriptor(owner, name));
  replaced.set(owner, names);
  Object.defineProperty(owner, name, { configurable: true, writable: true, value });
}

beforeEach(() => {
  opened = [];
  answerPrompt = null;
  holdPrompt = false;
  FakeMediaRecorder.instances = [];
  FakeMediaRecorder.failure = null;
  replace(navigator, "mediaDevices", {
    getUserMedia: async () => {
      if (holdPrompt) await new Promise<void>((done) => (answerPrompt = done));
      const track = new FakeTrack();
      opened.push(track);
      return { getAudioTracks: () => [track], getTracks: () => [track] };
    },
  });
  replace(globalThis, "MediaRecorder", FakeMediaRecorder);
});

afterEach(() => {
  for (const [owner, names] of replaced) {
    for (const [name, descriptor] of names) {
      if (descriptor) Object.defineProperty(owner, name, descriptor);
      else Reflect.deleteProperty(owner, name);
    }
  }
  replaced.clear();
});

const tick = (milliseconds = 20) => new Promise((done) => setTimeout(done, milliseconds));

function recorderWith(uploader: RecordingUploader) {
  return createBrowserRecorder({
    client: {} as RecordingTransport,
    workspaceId: "workspace",
    uploader,
    keepAwake: false,
  });
}

describe("a recording that can't start", () => {
  test("says so and lets the microphone go when this device can't store it", async () => {
    let full = true;
    const { uploader } = fakeUploader({
      begin: async () => {
        if (full) throw new Error("The storage is full");
      },
    });
    const recorder = recorderWith(uploader);
    await recorder.start().catch(() => undefined);
    expect(recorder.snapshot).toMatchObject({
      state: "failed",
      recordingId: null,
      error: { code: "capture_failed", message: "The storage is full" },
    });
    expect(opened[0]!.stopped).toBe(true);
    // It can be tried again.
    full = false;
    await recorder.start();
    expect(recorder.snapshot.state).toBe("recording");
    await recorder.stop();
  });

  for (const failure of ["construct", "start"] as const) {
    test(`says so and lets the microphone go when the browser's recorder fails to ${failure}`, async () => {
      FakeMediaRecorder.failure = failure;
      const { uploader, begun, discarded } = fakeUploader();
      const recorder = recorderWith(uploader);
      await recorder.start().catch(() => undefined);
      expect(recorder.snapshot.state).toBe("failed");
      expect(recorder.snapshot.error?.code).toBe("capture_failed");
      expect(opened[0]!.stopped).toBe(true);
      await tick();
      // Nothing was recorded, so no empty recording is left behind.
      expect(begun.filter((id) => !discarded.includes(id))).toEqual([]);
    });
  }
});

describe("discarding while it starts", () => {
  test("lets the microphone go once the prompt is answered", async () => {
    holdPrompt = true;
    const { uploader, begun } = fakeUploader();
    const recorder = recorderWith(uploader);
    const starting = recorder.start();
    await tick();
    await recorder.discard();
    answerPrompt!();
    await starting;
    expect(recorder.snapshot.state).toBe("idle");
    expect(opened[0]!.stopped).toBe(true);
    expect(begun).toEqual([]);
  });

  test("does not go on to record when storing it was slow", async () => {
    let stored!: () => void;
    const slow = new Promise<void>((done) => (stored = done));
    const { uploader, discarded } = fakeUploader({ begin: () => slow });
    const recorder = recorderWith(uploader);
    const starting = recorder.start();
    await tick();
    const recordingId = recorder.snapshot.recordingId!;
    await recorder.discard();
    stored();
    await starting;
    expect(recorder.snapshot.state).toBe("idle");
    expect(FakeMediaRecorder.instances[0]!.state).toBe("inactive");
    expect(new Set(discarded)).toEqual(new Set([recordingId]));
  });

  test("leaves a recording started after it alone", async () => {
    holdPrompt = true;
    const { uploader } = fakeUploader();
    const recorder = recorderWith(uploader);
    const first = recorder.start();
    await tick();
    const answerFirst = answerPrompt!;
    await recorder.discard();
    holdPrompt = false;
    await recorder.start();
    answerFirst();
    await first;
    expect(recorder.snapshot.state).toBe("recording");
    // The second recording's microphone opened first; the late one is let go.
    expect(opened.map((track) => track.stopped)).toEqual([false, true]);
    await recorder.stop();
  });
});

describe("a recording that can't stop cleanly", () => {
  test("finishes when the browser's recorder never reports that it stopped", async () => {
    const { uploader } = fakeUploader();
    const recorder = recorderWith(uploader);
    await recorder.start();
    FakeMediaRecorder.instances[0]!.stopping = "silent";
    const status = await recorder.stop();
    expect(status).not.toBeNull();
    expect(recorder.snapshot.state).toBe("stopped");
    expect(opened[0]!.stopped).toBe(true);
  }, 9_000);

  test("finishes when the browser's recorder refuses to stop", async () => {
    const { uploader } = fakeUploader();
    const recorder = recorderWith(uploader);
    await recorder.start();
    FakeMediaRecorder.instances[0]!.stopping = "throws";
    await recorder.stop().catch(() => undefined);
    expect(recorder.snapshot.state).toBe("stopped");
    expect(opened[0]!.stopped).toBe(true);
  }, 9_000);

  test("says so when finishing the upload fails, and keeps the recording", async () => {
    const { uploader, discarded } = fakeUploader({
      finish: async () => {
        throw new Error("This device's storage failed");
      },
    });
    const recorder = recorderWith(uploader);
    await recorder.start();
    await expect(recorder.stop()).rejects.toThrow("This device's storage failed");
    expect(recorder.snapshot).toMatchObject({
      state: "failed",
      error: { code: "upload_failed", message: "This device's storage failed" },
    });
    expect(discarded).toEqual([]);
  });

  test("is stopped, not failed, when the caller stops waiting for the upload", async () => {
    const { uploader } = fakeUploader({
      finish: (_id: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_done, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
    });
    const recorder = recorderWith(uploader);
    await recorder.start();
    const waiting = new AbortController();
    const stopping = recorder.stop({ signal: waiting.signal });
    await tick(40);
    waiting.abort();
    await expect(stopping).rejects.toThrow();
    expect(recorder.snapshot.state).toBe("stopped");
    expect(recorder.snapshot.error).toBeNull();
  });
});

/** Waits of five seconds and more pass at once. */
function shortenWaits() {
  const real = globalThis.setTimeout;
  replace(globalThis, "setTimeout", ((work: () => void, milliseconds?: number) =>
    real(work, (milliseconds ?? 0) >= 5_000 ? 30 : milliseconds)) as typeof setTimeout);
}

describe("a recording this device can't save", () => {
  test("ends, lets the microphone go and uploads what was saved", async () => {
    let full = false;
    const saved: RecordingChunk[] = [];
    const finished: string[] = [];
    const { uploader, discarded } = fakeUploader({
      addChunk: async (chunk: RecordingChunk) => {
        if (full) throw new Error("The storage is full");
        saved.push(chunk);
      },
      finish: async (recordingId: string) => {
        finished.push(recordingId);
        return { recordingId, failed: null } as unknown as RecordingUploadStatus;
      },
    });
    const recorder = recorderWith(uploader);
    await recorder.start();
    const recordingId = recorder.snapshot.recordingId!;
    FakeMediaRecorder.instances[0]!.slice();
    await tick();
    full = true;
    FakeMediaRecorder.instances[0]!.slice();
    await tick(5);
    // There is room again before the last chunk: saving it would leave a gap.
    full = false;
    await tick(40);
    expect(recorder.snapshot).toMatchObject({
      state: "failed",
      recordingId,
      error: { code: "capture_failed", message: "The storage is full" },
    });
    expect(FakeMediaRecorder.instances[0]!.state).toBe("inactive");
    expect(opened[0]!.stopped).toBe(true);
    expect(saved.map((chunk) => chunk.chunkNumber)).toEqual([0]);
    expect(finished).toEqual([recordingId]);
    expect(discarded).toEqual([]);

    await recorder.start();
    expect(recorder.snapshot).toMatchObject({ state: "recording", error: null });
    await recorder.stop();
  });

  test("lets the microphone go when saving never ends, and finishes it if it does", async () => {
    shortenWaits();
    let saved!: () => void;
    const slow = new Promise<void>((done) => (saved = done));
    const finished: string[] = [];
    const { uploader, discarded } = fakeUploader({
      addChunk: () => slow,
      finish: async (recordingId: string) => {
        finished.push(recordingId);
        return { recordingId, failed: null } as unknown as RecordingUploadStatus;
      },
    });
    const recorder = recorderWith(uploader);
    await recorder.start();
    const recordingId = recorder.snapshot.recordingId!;
    await recorder.stop();
    expect(recorder.snapshot).toMatchObject({
      state: "failed",
      error: { code: "capture_failed" },
    });
    expect(opened[0]!.stopped).toBe(true);
    // Finished only with everything it captured.
    expect(finished).toEqual([]);
    saved();
    await tick();
    expect(finished).toEqual([recordingId]);
    expect(discarded).toEqual([]);
  });

  test("doesn't start when storing it never ends, and keeps nothing if it does", async () => {
    shortenWaits();
    let stored!: () => void;
    const slow = new Promise<void>((done) => (stored = done));
    const { uploader, discarded } = fakeUploader({ begin: () => slow });
    const recorder = recorderWith(uploader);
    await recorder.start();
    expect(recorder.snapshot).toMatchObject({
      state: "failed",
      recordingId: null,
      error: { code: "capture_failed" },
    });
    expect(opened[0]!.stopped).toBe(true);
    expect(discarded).toEqual([]);
    stored();
    await tick();
    expect(discarded).toHaveLength(1);
  });

  for (const when of ["while", "after"] as const) {
    test(`a stop ${when} it ends returns the upload of what was saved`, async () => {
      const { uploader } = fakeUploader({
        addChunk: async () => {
          throw new Error("The storage is full");
        },
      });
      const recorder = recorderWith(uploader);
      await recorder.start();
      const recordingId = recorder.snapshot.recordingId!;
      FakeMediaRecorder.instances[0]!.slice();
      await tick(when === "while" ? 1 : 40);
      expect(recorder.snapshot.state).toBe(when === "while" ? "stopping" : "failed");
      expect(await recorder.stop()).toMatchObject({ recordingId, failed: null });
      expect(recorder.snapshot).toMatchObject({
        state: "failed",
        error: { code: "capture_failed" },
      });
    });
  }
});

describe("a discard the server doesn't answer", () => {
  const offline = async () => {
    throw new TypeError("Failed to fetch");
  };

  test("while stopping says so and leaves the recorder ready for the next one", async () => {
    let uploaded!: () => void;
    const slow = new Promise<void>((done) => (uploaded = done));
    const { uploader } = fakeUploader({
      discard: offline,
      finish: async (recordingId: string) => {
        await slow;
        return { recordingId, failed: null } as unknown as RecordingUploadStatus;
      },
    });
    const recorder = recorderWith(uploader);
    await recorder.start();
    const stopping = recorder.stop();
    await tick(40);
    await expect(recorder.discard()).rejects.toThrow("Failed to fetch");
    uploaded();
    await stopping;
    expect(recorder.snapshot.state).toBe("stopped");
    await recorder.start();
    expect(recorder.snapshot.state).toBe("recording");
    await recorder.stop();
  });

  test("while starting leaves nothing recording", async () => {
    let stored!: () => void;
    const slow = new Promise<void>((done) => (stored = done));
    const { uploader } = fakeUploader({ begin: () => slow, discard: offline });
    const recorder = recorderWith(uploader);
    const starting = recorder.start();
    await tick();
    await expect(recorder.discard()).rejects.toThrow("Failed to fetch");
    stored();
    await starting;
    expect(recorder.snapshot).toMatchObject({ state: "idle", recordingId: null });
    expect(opened[0]!.stopped).toBe(true);
  });
});

describe("a recorder used again", () => {
  test("a slow discard leaves the next recording alone", async () => {
    let deleted!: () => void;
    const slow = new Promise<void>((done) => (deleted = done));
    const { uploader } = fakeUploader({ discard: () => slow });
    const recorder = recorderWith(uploader);
    await recorder.start();
    await recorder.stop();
    const discarding = recorder.discard();
    await recorder.start();
    const recordingId = recorder.snapshot.recordingId!;
    deleted();
    await discarding;
    expect(recorder.snapshot).toMatchObject({ state: "recording", recordingId });
    expect(await recorder.stop()).toMatchObject({ recordingId });
    expect(opened[1]!.stopped).toBe(true);
  });

  test("a save that fails while its recording is discarded changes nothing", async () => {
    let refuse!: () => void;
    const saving = new Promise<void>((_, reject) => {
      refuse = () => reject(new Error("The storage is full"));
    });
    let deleted!: () => void;
    const slow = new Promise<void>((done) => (deleted = done));
    const finished: string[] = [];
    const { uploader } = fakeUploader({
      addChunk: () => saving,
      discard: () => slow,
      finish: async (recordingId: string) => {
        finished.push(recordingId);
        return { recordingId, failed: null } as unknown as RecordingUploadStatus;
      },
    });
    const recorder = recorderWith(uploader);
    await recorder.start();
    FakeMediaRecorder.instances[0]!.slice();
    await tick();
    const discarding = recorder.discard();
    refuse();
    await tick(40);
    expect(recorder.snapshot.error).toBeNull();
    deleted();
    await discarding;
    expect(recorder.snapshot).toMatchObject({ state: "idle", error: null });
    expect(finished).toEqual([]);
    expect(opened[0]!.stopped).toBe(true);
  });

  test("an old stop leaves the next recording alone", async () => {
    shortenWaits();
    const { uploader } = fakeUploader();
    const recorder = recorderWith(uploader);
    await recorder.start();
    FakeMediaRecorder.instances[0]!.stopping = "silent";
    const stopping = recorder.stop();
    await recorder.discard();
    await recorder.start();
    const recordingId = recorder.snapshot.recordingId;
    expect(await stopping).toBeNull();
    expect(recorder.snapshot).toMatchObject({ state: "recording", recordingId });
    expect(opened.map((track) => track.stopped)).toEqual([true, false]);
    await recorder.stop();
  });

  test("an old stop still uploading leaves the next recording alone", async () => {
    let uploaded!: () => void;
    const slow = new Promise<void>((done) => (uploaded = done));
    const { uploader } = fakeUploader({
      finish: async (recordingId: string) => {
        await slow;
        return { recordingId, failed: null } as unknown as RecordingUploadStatus;
      },
    });
    const recorder = recorderWith(uploader);
    await recorder.start();
    const stopping = recorder.stop();
    await tick(40);
    await recorder.discard();
    await recorder.start();
    uploaded();
    await stopping;
    expect(recorder.snapshot.state).toBe("recording");
    await recorder.discard();
  });

  test("discarding while the next one starts keeps the previous recording", async () => {
    const { uploader, discarded } = fakeUploader();
    const recorder = recorderWith(uploader);
    await recorder.start();
    await recorder.stop();
    holdPrompt = true;
    const starting = recorder.start();
    await tick();
    await recorder.discard();
    answerPrompt!();
    await starting;
    expect(discarded).toEqual([]);
  });
});
