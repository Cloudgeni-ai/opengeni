/**
 * The photos a phone keeps on disk, on real files: expo-file-system is
 * replaced with the few calls the storage makes, as iOS answers them.
 */
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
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

const root = mkdtempSync(join(tmpdir(), "opengeni-photos-"));
/** The app's own folder, which iOS gives a new name on every update. */
let container = "";
let updates = 0;
/** Files that exist but can't be read now, by name. */
const locked = new Set<string>();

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
  write(text: string) {
    writeFileSync(this.path, text);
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
mock.module("expo-crypto", () => ({}));
mock.module("expo-image-picker", () => ({}));
mock.module("expo/fetch", () => ({ fetch: globalThis.fetch }));

let launches = 0;
/** The app opening: the module starts without anything in memory. */
async function launch() {
  launches += 1;
  const app = (await import(
    `../src/meetings/meeting-photos.ts?launch=${launches}`
  )) as typeof import("../src/meetings/meeting-photos");
  return app.meetingPhotoQueue("account");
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
      capturedAt: `2026-12-08T09:00:00Z${imageId}`,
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

test("files that can't be read for a moment are kept", async () => {
  savedPhoto("a", "picture a");
  locked.add("a.json");
  expect((await launch()).photos()).toEqual([]);
  locked.clear();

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
