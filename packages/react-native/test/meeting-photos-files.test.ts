/**
 * The photos a phone keeps on disk, on real files: expo-file-system is
 * replaced with the few calls the storage makes, as iOS answers them.
 */
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import {
  createMemoryRecordingChunkStore,
  RecordingUploader,
  type RecordingTransport,
} from "@opengeni/sdk/recordings";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  createFileRecordingChunkStore,
  type RecordingFileSystem,
} from "../src/recordings/file-store";

const root = mkdtempSync(join(tmpdir(), "opengeni-photos-"));
/** The app's own folder, which iOS gives a new name on every update. */
let container = "";
let updates = 0;
/** Files that exist but can't be read now, by name. */
const locked = new Set<string>();
let closing = false;
/** Whether files answer as in Expo SDK 58, where `write` finishes later. */
let sdk58 = false;

const pathOf = (part: string | { uri: string }) =>
  (typeof part === "string" ? part : part.uri).replace(/^file:\/\//u, "");
class Entry {
  readonly path: string;
  constructor(...parts: (string | { uri: string })[]) {
    this.path = join(...parts.map(pathOf));
  }
  get uri() {
    return `file://${this.path}`;
  }
  get name() {
    return basename(this.path);
  }
  get exists() {
    return existsSync(this.path);
  }
  delete() {
    rmSync(this.path, { recursive: true });
  }
}
class File extends Entry {
  get modificationTime() {
    return statSync(this.path).mtimeMs;
  }
  private content() {
    if (locked.has(this.name)) throw new Error("can't be read now");
    return readFileSync(this.path);
  }
  textSync() {
    return this.content().toString();
  }
  async bytes() {
    return new Uint8Array(this.content());
  }
  create() {
    writeFileSync(this.path, "", { flag: "wx" });
  }
  write(text: string): void | Promise<void> {
    if (sdk58) return Bun.sleep(1).then(() => writeFileSync(this.path, text));
    this.writeNow(text);
  }
  get writeSync() {
    return sdk58 ? this.writeNow : undefined;
  }
  private writeNow(text: string) {
    if (closing) {
      // The app is closed halfway through writing.
      writeFileSync(this.path, text.slice(0, 10));
      throw new Error("closed");
    }
    writeFileSync(this.path, text);
  }
  moveSync(to: File, options?: { overwrite?: boolean }) {
    if (to.exists && !options?.overwrite) throw new Error("already exists");
    renameSync(this.path, to.path);
  }
  async copy(to: File) {
    copyFileSync(this.path, to.path);
  }
}
class Directory extends Entry {
  create() {
    mkdirSync(this.path, { recursive: true });
  }
  list() {
    return readdirSync(this.path)
      .map((name) => join(this.path, name))
      .map((path) => (statSync(path).isDirectory() ? new Directory(path) : new File(path)));
  }
}

mock.module("expo-file-system", () => ({
  Directory,
  File,
  Paths: {
    get document() {
      return new Directory(container, "Documents");
    },
  },
}));
mock.module("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digest: (algorithm: string, bytes: Uint8Array<ArrayBuffer>) =>
    crypto.subtle.digest(algorithm, bytes),
}));
mock.module("expo-image-picker", () => ({}));
mock.module("expo/fetch", () => ({
  fetch: async (url: string) => {
    uploads.push(url);
    return new Response(null, { status: storageAnswers.shift() ?? 200 });
  },
}));
const uploads: string[] = [];
/** What file storage answers to the next uploads; 200 after that. */
const storageAnswers: number[] = [];

let launches = 0;
/** The app opening: the module starts without anything in memory. */
async function openApp() {
  launches += 1;
  return (await import(
    `../src/meetings/meeting-photos.ts?launch=${launches}`
  )) as typeof import("../src/meetings/meeting-photos");
}
async function launch() {
  return (await openApp()).meetingPhotoQueue("account");
}

/** An app update on iOS: the same documents, in a folder with another name. */
function updateApp() {
  updates += 1;
  const next = join(root, `container-${updates}`);
  if (container) renameSync(container, next);
  else mkdirSync(join(next, "Documents"), { recursive: true });
  container = next;
}

const kept = () =>
  readdirSync(join(container, "Documents", "opengeni-meeting-images", "account")).sort();

beforeEach(() => {
  container = "";
  locked.clear();
  closing = false;
  sdk58 = false;
  uploads.length = 0;
  storageAnswers.length = 0;
  updateApp();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A photo as the released app saves it, with the address it had then. */
function savedPhoto(imageId: string, content: string, mimeType = "image/jpeg") {
  const directory = join(container, "Documents", "opengeni-meeting-images", "account");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${imageId}.${mimeType === "image/png" ? "png" : "jpg"}`);
  writeFileSync(path, content);
  writeFileSync(
    join(directory, `${imageId}.json`),
    JSON.stringify({
      imageId,
      workspaceId: "ws",
      recordingId: "rec",
      positionMilliseconds: 1_000,
      capturedAt: new Date(1_765_184_400_000 + imageId.charCodeAt(0)).toISOString(),
      mimeType,
      width: null,
      height: null,
      uri: `file://${path}`,
    }),
  );
}

test("photos waiting when the app is updated are sent afterwards, each once", async () => {
  savedPhoto("a", "picture a");
  savedPhoto("b", "picture b", "image/png");
  updateApp();
  const queue = await launch();
  expect(queue.photos().map((photo) => photo.imageId)).toEqual(["a", "b"]);
  for (const photo of queue.photos()) expect(existsSync(pathOf(photo))).toBe(true);

  const sent: string[] = [];
  const send = async (photo: { imageId: string }, bytes: Uint8Array) => {
    sent.push(`${photo.imageId}: ${new TextDecoder().decode(bytes)}`);
  };
  expect(await queue.send(send)).toBe(true);
  expect(sent).toEqual(["a: picture a", "b: picture b"]);
  expect(kept()).toEqual([]);

  // Neither another pass nor the next start sends them again.
  expect(await queue.send(send)).toBe(true);
  updateApp();
  expect(await (await launch()).send(send)).toBe(true);
  expect(sent).toHaveLength(2);
});

test("a photo survives several updates before it can be sent", async () => {
  const camera = join(container, "camera.jpg");
  writeFileSync(camera, "picture");
  await (
    await launch()
  ).add(
    {
      imageId: "a",
      workspaceId: "ws",
      recordingId: "rec",
      positionMilliseconds: 0,
      capturedAt: "2026-12-08T09:00:00Z",
      mimeType: "image/jpeg",
      width: null,
      height: null,
    },
    `file://${camera}`,
  );
  for (let update = 0; update < 2; update += 1) {
    updateApp();
    const queue = await launch();
    const offline = queue.send(async () => {
      throw new TypeError("Network request failed");
    });
    expect(await offline).toBe(false);
  }
  expect((await launch()).photos().map((photo) => photo.imageId)).toEqual(["a"]);
  expect(kept()).toEqual(["a.jpg", "a.json"]);
});

test("a photo's details are complete once it is kept, also where writing takes a while", async () => {
  sdk58 = true;
  savedPhoto("a", "picture a");
  const camera = join(container, "camera.jpg");
  writeFileSync(camera, "picture a");
  const queue = await launch();
  const { uri: _uri, ...photo } = queue.photos()[0]!;
  await queue.add(photo, `file://${camera}`);
  expect((await launch()).photos().map((each) => each.imageId)).toEqual(["a"]);
  await Bun.sleep(5);
  expect(kept()).toEqual(["a.jpg", "a.json"]);
});

test("files that can't be read for a moment are kept", async () => {
  savedPhoto("a", "picture a");
  locked.add("a.json");
  const early = await launch();
  expect(early.photos()).toMatchObject([{ imageId: "a", failed: true, unreadable: true }]);
  const none = async () => {
    throw new Error("not sent without its details");
  };
  expect(await early.send(none)).toBe(true);
  expect(kept()).toEqual(["a.jpg", "a.json"]);
  // Its details can be read again: it is sent without opening the app anew.
  locked.clear();
  const late: unknown[] = [];
  expect(await early.send(async (photo) => void late.push(photo.recordingId))).toBe(true);
  expect(late).toEqual(["rec"]);
  expect(kept()).toEqual([]);
  savedPhoto("a", "picture a");

  locked.add("a.jpg");
  const queue = await launch();
  const sent: string[] = [];
  const send = async (photo: { imageId: string }) => void sent.push(photo.imageId);
  expect(await queue.send(send)).toBe(false);
  expect(kept()).toEqual(["a.jpg", "a.json"]);
  locked.clear();
  expect(await queue.send(send)).toBe(true);
  expect(sent).toEqual(["a"]);
});

test("details whose picture is gone are cleaned up", async () => {
  savedPhoto("a", "picture a");
  rmSync(join(container, "Documents", "opengeni-meeting-images", "account", "a.jpg"));
  expect((await launch()).photos()).toEqual([]);
  expect(kept()).toEqual([]);
});

const folder = () => join(container, "Documents", "opengeni-meeting-images", "account");

for (const [damage, details] of [
  ["cut short", "{ half"],
  ["empty", "{}"],
  ["not an object", "null"],
  ["another photo's", JSON.stringify({ imageId: "z", mimeType: "image/jpeg" })],
  ["missing", null],
] as const) {
  test(`a photo whose details are ${damage} is listed, kept, and removed only when asked`, async () => {
    savedPhoto("a", "picture a");
    savedPhoto("b", "picture b", "image/png");
    if (details === null) rmSync(join(folder(), "a.json"));
    else writeFileSync(join(folder(), "a.json"), details);
    const queue = await launch();
    const listed = queue.photos().find((photo) => photo.imageId === "a")!;
    expect(listed).toMatchObject({ failed: true, unreadable: true, mimeType: "image/jpeg" });
    expect(existsSync(pathOf(listed))).toBe(true);
    expect(Number.isNaN(Date.parse(listed.capturedAt))).toBe(false);

    const sent: string[] = [];
    const send = async (photo: { imageId: string }) => void sent.push(photo.imageId);
    queue.retry("a");
    expect(await queue.send(send)).toBe(true);
    expect(sent).toEqual(["b"]);
    expect(kept()).toContain("a.jpg");

    queue.remove("a");
    expect(queue.photos()).toEqual([]);
    expect(kept()).toEqual([]);
  });
}

test("a photo being saved while others are sent is added once, with its details", async () => {
  savedPhoto("a", "picture a");
  writeFileSync(join(folder(), "a.json"), "{ half");
  const queue = await launch();
  // Its picture is there before its details.
  writeFileSync(join(folder(), "c.jpg"), "picture c");
  await queue.send(async () => undefined);
  expect(queue.photos().map((photo) => photo.imageId)).toEqual(["a"]);
});

test("a photo saved again while the app is closed keeps its earlier details", async () => {
  savedPhoto("a", "picture a");
  const camera = join(container, "camera.jpg");
  writeFileSync(camera, "picture a");
  const queue = await launch();
  const { uri: _uri, ...photo } = queue.photos()[0]!;
  closing = true;
  await queue.add(photo, `file://${camera}`).catch(() => undefined);
  closing = false;
  expect((await launch()).photos().map((each) => each.imageId)).toEqual(["a"]);
  await (await launch()).add(photo, `file://${camera}`);
  expect(kept()).toEqual(["a.jpg", "a.json"]);
});

/** A server that has only the meetings created on it, and answers 404 for the others. */
function serverWithoutMeeting() {
  const meetings = new Set<string>();
  const images: string[] = [];
  const needsMeeting = (recordingId: string) => {
    if (!meetings.has(recordingId)) {
      throw Object.assign(new Error("not found"), { status: 404, retryable: false });
    }
  };
  const client = {
    createRecording: async (_workspaceId: string, request: { recordingId: string }) => {
      meetings.add(request.recordingId);
      return { id: request.recordingId };
    },
    createRecordingImage: async (
      _workspaceId: string,
      recordingId: string,
      request: { imageId: string },
    ) => {
      needsMeeting(recordingId);
      return {
        upload: {
          uploaded: false,
          url: `https://storage.test/${request.imageId}`,
          method: "PUT",
          headers: {},
        },
      };
    },
    completeRecordingImage: async (_workspaceId: string, recordingId: string, imageId: string) => {
      needsMeeting(recordingId);
      images.push(imageId);
      return { id: imageId };
    },
  };
  return { client, meetings, images };
}

test("a photo of a meeting recorded offline waits until the server has the meeting", async () => {
  savedPhoto("a", "picture a");
  const { client, meetings, images } = serverWithoutMeeting();
  const store = createMemoryRecordingChunkStore();
  let online = false;
  const uploader = new RecordingUploader({
    client: {
      ...client,
      createRecording: async (workspaceId: string, request: { recordingId: string }) => {
        if (!online) throw new TypeError("Network request failed");
        return await client.createRecording(workspaceId, request);
      },
    } as unknown as RecordingTransport,
    store,
    sleep: async () => void (await Bun.sleep(1)),
    isCaptureActive: async () => true,
  });
  await uploader.begin({
    workspaceId: "ws",
    recordingId: "rec",
    create: {
      recordingId: "rec",
      tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/aac" }],
    },
  });

  const app = await openApp();
  const queue = app.meetingPhotoQueue("account");
  const send = app.meetingPhotoSender(client as never, () => store)!;
  // The photo's turn comes first after the update: the meeting isn't there yet.
  expect(await queue.send(send)).toBe(false);
  expect(kept()).toEqual(["a.jpg", "a.json"]);
  expect(images).toEqual([]);

  online = true;
  while (!(await store.getRecording("rec"))?.created) await Bun.sleep(1);
  expect(meetings.has("rec")).toBe(true);
  expect(await queue.send(send)).toBe(true);
  expect(images).toEqual(["a"]);
  expect(uploads).toEqual(["https://storage.test/a"]);
  expect(kept()).toEqual([]);
  uploader.dispose();
});

for (const status of [400, 403]) {
  test(`storage refusing an upload (${status}) keeps the photo and goes on with the rest`, async () => {
    savedPhoto("a", "picture a");
    savedPhoto("b", "picture b");
    const { client, meetings, images } = serverWithoutMeeting();
    meetings.add("rec");
    const app = await openApp();
    const queue = app.meetingPhotoQueue("account");
    const send = app.meetingPhotoSender(client as never, () => createMemoryRecordingChunkStore())!;
    storageAnswers.push(status);
    expect(await queue.send(send)).toBe(false);
    expect(images).toEqual(["b"]);
    expect(kept()).toEqual(["a.jpg", "a.json"]);
    expect(await queue.send(send)).toBe(true);
    expect(images).toEqual(["b", "a"]);
    expect(kept()).toEqual([]);
  });
}

test("a photo the server refuses stays on the phone, also after the app opens again", async () => {
  savedPhoto("a", "picture a");
  const { client, meetings, images } = serverWithoutMeeting();
  const recordings = () => createMemoryRecordingChunkStore();
  for (let opened = 0; opened < 2; opened += 1) {
    const app = await openApp();
    const queue = app.meetingPhotoQueue("account");
    // The meeting is gone: this phone has no recording of it either.
    expect(await queue.send(app.meetingPhotoSender(client as never, recordings)!)).toBe(true);
    expect(queue.photos().map((photo) => photo.failed)).toEqual([true]);
    expect(kept()).toEqual(["a.jpg", "a.json"]);
  }

  // Opening the app tries once more, which sends it when the meeting is there.
  meetings.add("rec");
  const app = await openApp();
  const queue = app.meetingPhotoQueue("account");
  expect(await queue.send(app.meetingPhotoSender(client as never, recordings)!)).toBe(true);
  expect(images).toEqual(["a"]);
  expect(kept()).toEqual([]);
});

test("a photo is kept when its recording's details are damaged or can't be read", async () => {
  savedPhoto("a", "picture a");
  const { client } = serverWithoutMeeting();
  const app = await openApp();
  const queue = app.meetingPhotoQueue("account");
  const unreadable = app.meetingPhotoSender(client as never, () => ({
    getRecording: async () => {
      throw new Error("can't be read now");
    },
  }))!;
  expect(await queue.send(unreadable)).toBe(false);
  expect(queue.photos()[0]?.failed).toBeFalsy();

  const damaged = createFileRecordingChunkStore({
    fs: { readText: async () => '{"recordingId":"rec","crea' } as unknown as RecordingFileSystem,
    root: "recordings",
    sha256: async () => "",
  });
  expect(await queue.send(app.meetingPhotoSender(client as never, () => damaged)!)).toBe(true);
  expect(queue.photos()[0]?.failed).toBe(true);
  expect(kept()).toEqual(["a.jpg", "a.json"]);
});

test("a photo is kept by a server that has no photos of meetings", async () => {
  savedPhoto("a", "picture a");
  const missing = async () => {
    throw Object.assign(new Error("Not Found"), { status: 404 });
  };
  const app = await openApp();
  const queue = app.meetingPhotoQueue("account");
  const client = { createRecordingImage: missing, completeRecordingImage: missing };
  const send = app.meetingPhotoSender(client as never, () => createMemoryRecordingChunkStore())!;
  expect(await queue.send(send)).toBe(true);
  expect(kept()).toEqual(["a.jpg", "a.json"]);
});

test("photos only on this phone are counted, also those whose details can't be read", async () => {
  const photos = await openApp();
  expect(photos.unsentMeetingPhotos("account")).toBe(0);
  savedPhoto("a", "picture a");
  savedPhoto("b", "picture b", "image/png");
  writeFileSync(
    join(container, "Documents", "opengeni-meeting-images", "account", "b.json"),
    "{ half",
  );
  expect(photos.unsentMeetingPhotos("account")).toBe(2);
  expect(photos.unsentMeetingPhotos("other")).toBe(0);
  photos.forgetMeetingPhotos("account");
  expect(photos.unsentMeetingPhotos("account")).toBe(0);
});
