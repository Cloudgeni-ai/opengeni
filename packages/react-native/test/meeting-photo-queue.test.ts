import { describe, expect, test } from "bun:test";
import {
  createMeetingPhotoQueue,
  meetingPhotoGivenUp,
  type MeetingPhotoStorage,
  type PendingMeetingPhoto,
} from "../src/meetings/meeting-photo-queue";

function photo(imageId: string, capturedAt: string): Omit<PendingMeetingPhoto, "uri"> {
  return {
    imageId,
    workspaceId: "ws",
    recordingId: "rec",
    positionMilliseconds: 1_000,
    capturedAt,
    mimeType: "image/jpeg",
    width: 4032,
    height: 3024,
  };
}

/** Storage in memory: what a phone keeps in its documents. */
function memoryStorage(saved: PendingMeetingPhoto[] = []) {
  const kept = new Map(saved.map((item) => [item.imageId, item]));
  const unreadable = new Set<string>();
  const missing = new Set<string>();
  const empty = new Set<string>();
  const storage: MeetingPhotoStorage = {
    list: () => [...kept.values()],
    save: async (item, from) => {
      const stored = { ...item, uri: `kept/${item.imageId}?from=${from}` };
      kept.set(item.imageId, stored);
      return stored;
    },
    read: async (item) => {
      if (unreadable.has(item.imageId)) throw new Error("can't be read now");
      if (missing.has(item.imageId)) return null;
      if (empty.has(item.imageId)) return new Uint8Array();
      return new Uint8Array([1]);
    },
    remove: (item) => void kept.delete(item.imageId),
  };
  return { storage, kept, unreadable, missing, empty };
}

function failure(status: number): Error & { status: number } {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

describe("meeting photo queue", () => {
  test("photos saved before a restart are waiting, oldest first, and leave once sent", async () => {
    const { storage, kept } = memoryStorage([
      { ...photo("b", "2026-12-08T09:02:00Z"), uri: "kept/b" },
      { ...photo("a", "2026-12-08T09:01:00Z"), uri: "kept/a" },
    ]);
    const queue = createMeetingPhotoQueue(storage);
    expect(queue.photos().map((item) => item.imageId)).toEqual(["a", "b"]);
    const sent: string[] = [];
    let changes = 0;
    queue.subscribe(() => void (changes += 1));
    expect(await queue.send(async (item) => void sent.push(item.imageId))).toBe(true);
    expect(sent).toEqual(["a", "b"]);
    expect(queue.photos()).toEqual([]);
    expect(kept.size).toBe(0);
    expect(changes).toBe(2);
  });

  test("a failure that may pass keeps the photo for a retry, which sends it with the same id", async () => {
    const { storage, kept } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("a", "2026-12-08T09:01:00Z"), "camera/a.jpg");
    await queue.add(photo("b", "2026-12-08T09:02:00Z"), "camera/b.jpg");
    const tries: string[] = [];
    expect(
      await queue.send(async (item) => {
        tries.push(item.imageId);
        throw failure(503);
      }),
    ).toBe(false);
    expect(tries).toEqual(["a"]);
    expect(kept.size).toBe(2);
    expect(await queue.send(async (item) => void tries.push(item.imageId))).toBe(true);
    expect(tries).toEqual(["a", "a", "b"]);
    expect(queue.photos()).toEqual([]);
  });

  test("a picture that can't be read now is kept for a retry, and the others are sent", async () => {
    const { storage, kept, unreadable } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("a", "2026-12-08T09:01:00Z"), "camera/a.jpg");
    await queue.add(photo("b", "2026-12-08T09:02:00Z"), "camera/b.jpg");
    unreadable.add("a");
    const sent: string[] = [];
    expect(await queue.send(async (item) => void sent.push(item.imageId))).toBe(false);
    expect(sent).toEqual(["b"]);
    expect([...kept.keys()]).toEqual(["a"]);
    unreadable.clear();
    expect(await queue.send(async (item) => void sent.push(item.imageId))).toBe(true);
    expect(sent).toEqual(["b", "a"]);
    expect(kept.size).toBe(0);
  });

  test("a full meeting keeps its photo, and other meetings' photos are sent", async () => {
    const { storage, kept } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("a", "2026-12-08T09:01:00Z"), "camera/a.jpg");
    await queue.add(
      { ...photo("b", "2026-12-08T09:02:00Z"), recordingId: "other" },
      "camera/b.jpg",
    );
    const sent: string[] = [];
    const send = async (item: PendingMeetingPhoto) => {
      if (item.imageId === "a") throw failure(409);
      sent.push(item.imageId);
    };
    expect(await queue.send(send)).toBe(false);
    expect(sent).toEqual(["b"]);
    expect([...kept.keys()]).toEqual(["a"]);
    expect(await queue.send(async (item) => void sent.push(item.imageId))).toBe(true);
    expect(sent).toEqual(["b", "a"]);
  });

  test("an empty picture is kept without holding up the others", async () => {
    const { storage, kept, empty } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("a", "2026-12-08T09:01:00Z"), "camera/a.jpg");
    await queue.add(photo("b", "2026-12-08T09:02:00Z"), "camera/b.jpg");
    empty.add("a");
    const sent: string[] = [];
    expect(await queue.send(async (item) => void sent.push(item.imageId))).toBe(false);
    expect(sent).toEqual(["b"]);
    expect([...kept.keys()]).toEqual(["a"]);
  });

  test("a meeting that is gone or refuses lets the photo go, and a missing picture is dropped", async () => {
    const { storage, kept, missing } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("gone", "2026-12-08T09:01:00Z"), "camera/1.jpg");
    await queue.add(photo("lost", "2026-12-08T09:02:00Z"), "camera/2.jpg");
    missing.add("lost");
    const sent: string[] = [];
    expect(
      await queue.send(async (item) => {
        sent.push(item.imageId);
        throw failure(404);
      }),
    ).toBe(true);
    expect(sent).toEqual(["gone"]);
    expect(kept.size).toBe(0);
    expect([400, 403, 404, 410, 422].every((status) => meetingPhotoGivenUp(failure(status)))).toBe(
      true,
    );
    expect(meetingPhotoGivenUp(failure(500))).toBe(false);
    expect(meetingPhotoGivenUp(new TypeError("Network request failed"))).toBe(false);
  });

  test("a photo taken while sending goes in the same pass, and a second send joins the first", async () => {
    const { storage } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("a", "2026-12-08T09:01:00Z"), "camera/a.jpg");
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = queue.send(async (item) => {
      if (item.imageId === "a") await gate;
      sent.push(item.imageId);
    });
    const joined = queue.send(async () => {
      throw new Error("a second pass must not run");
    });
    expect(joined).toBe(first);
    await queue.add(photo("b", "2026-12-08T09:02:00Z"), "camera/b.jpg");
    expect(queue.photos().map((item) => item.imageId)).toEqual(["a", "b"]);
    release();
    expect(await first).toBe(true);
    expect(sent).toEqual(["a", "b"]);
  });
});
