import { describe, expect, jest, test } from "bun:test";
import {
  createMeetingPhotoQueue,
  keepSendingMeetingPhotos,
  meetingPhotoRefused,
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

  test("a conflict that may pass keeps its photo, and other meetings' photos are sent", async () => {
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

  test("an empty picture shows as failed without holding up the others", async () => {
    const { storage, kept, empty } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("a", "2026-12-08T09:01:00Z"), "camera/a.jpg");
    await queue.add(photo("b", "2026-12-08T09:02:00Z"), "camera/b.jpg");
    empty.add("a");
    const sent: string[] = [];
    expect(await queue.send(async (item) => void sent.push(item.imageId))).toBe(true);
    expect(sent).toEqual(["b"]);
    expect([...kept.keys()]).toEqual(["a"]);
    expect(queue.photos()[0]?.failed).toBe(true);
  });

  test("a refused photo shows as failed and is sent again only when asked", async () => {
    const { storage, kept } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("a", "2026-12-08T09:01:00Z"), "camera/a.jpg");
    await queue.add(photo("b", "2026-12-08T09:02:00Z"), "camera/b.jpg");
    const before = queue.photos();
    const tries: string[] = [];
    let refuse = true;
    const send = async (item: PendingMeetingPhoto) => {
      tries.push(item.imageId);
      if (item.imageId === "a" && refuse) throw failure(404);
    };
    // Nothing is left to retry by itself, and nothing was deleted.
    expect(await queue.send(send)).toBe(true);
    expect(tries).toEqual(["a", "b"]);
    expect([...kept.keys()]).toEqual(["a"]);
    expect(queue.photos().map((item) => [item.imageId, item.failed])).toEqual([["a", true]]);
    expect(queue.photos()).not.toBe(before);
    expect(await queue.send(send)).toBe(true);
    expect(tries).toEqual(["a", "b"]);

    refuse = false;
    queue.retry("a");
    expect(queue.photos()[0]?.failed).toBe(false);
    expect(await queue.send(send)).toBe(true);
    expect(tries).toEqual(["a", "b", "a"]);
    expect(kept.size).toBe(0);
  });

  test("a failed photo asked for again during a pass goes in that pass", async () => {
    const { storage, kept } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("a", "2026-12-08T09:01:00Z"), "camera/a.jpg");
    await queue.add(photo("b", "2026-12-08T09:02:00Z"), "camera/b.jpg");
    const tries: string[] = [];
    await queue.send(async (item) => {
      tries.push(item.imageId);
      if (tries.length === 1) throw failure(403);
      if (item.imageId === "b") queue.retry("a");
    });
    expect(tries).toEqual(["a", "b", "a"]);
    expect(kept.size).toBe(0);
  });

  test("the person can remove a photo; one that can't be deleted stays listed", async () => {
    const { storage, kept } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("a", "2026-12-08T09:01:00Z"), "camera/a.jpg");
    const remove = storage.remove;
    storage.remove = () => {
      throw new Error("locked");
    };
    queue.remove("a");
    expect(queue.photos()).toHaveLength(1);
    storage.remove = remove;
    queue.remove("a");
    expect(queue.photos()).toEqual([]);
    expect(kept.size).toBe(0);
  });

  test("a picture missing from the phone is dropped", async () => {
    const { storage, kept, missing } = memoryStorage();
    const queue = createMeetingPhotoQueue(storage);
    await queue.add(photo("lost", "2026-12-08T09:02:00Z"), "camera/2.jpg");
    missing.add("lost");
    expect(await queue.send(async () => undefined)).toBe(true);
    expect(kept.size).toBe(0);
  });

  test("only a clear refusal by the server counts as failed", () => {
    for (const status of [400, 403, 404, 410, 413, 422]) {
      expect([status, meetingPhotoRefused(failure(status))]).toEqual([status, true]);
    }
    for (const status of [401, 408, 409, 425, 429, 500, 502, 503, 504]) {
      expect([status, meetingPhotoRefused(failure(status))]).toEqual([status, false]);
    }
    const conflict = (code: string) => Object.assign(failure(409), { details: { code } });
    expect(meetingPhotoRefused(conflict("too_many_images"))).toBe(true);
    expect(meetingPhotoRefused(conflict("image_not_uploaded"))).toBe(false);
    expect(meetingPhotoRefused(new TypeError("Network request failed"))).toBe(false);
    expect(meetingPhotoRefused(Object.assign(failure(403), { name: "StorageUploadError" }))).toBe(
      false,
    );
  });

  test("retries come less and less often until something changes", async () => {
    jest.useFakeTimers();
    try {
      const { storage } = memoryStorage();
      const queue = createMeetingPhotoQueue(storage);
      await queue.add(photo("a", "2026-12-08T09:01:00Z"), "camera/a.jpg");
      let tries = 0;
      const settle = async () => {
        for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      };
      const stop = keepSendingMeetingPhotos(queue, async () => {
        tries += 1;
        throw new TypeError("Network request failed");
      });
      await settle();
      expect(tries).toBe(1);
      const waits: number[] = [];
      const wait = async () => {
        const before = tries;
        let seconds = 0;
        while (seconds < 1_000) {
          jest.advanceTimersByTime(10_000);
          seconds += 10;
          await settle();
          if (tries !== before) break;
        }
        waits.push(seconds);
      };
      for (let round = 0; round < 5; round += 1) await wait();
      expect(waits).toEqual([30, 60, 120, 240, 240]);

      // A new photo is tried at once, and the waits start over.
      await queue.add(photo("b", "2026-12-08T09:02:00Z"), "camera/b.jpg");
      await settle();
      expect(tries).toBe(7);
      waits.length = 0;
      await wait();
      expect(waits).toEqual([30]);

      stop();
      const last = tries;
      jest.advanceTimersByTime(1_000_000);
      await settle();
      expect(tries).toBe(last);
    } finally {
      jest.useRealTimers();
    }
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

  test("photos whose details can be read again are sent in one pass, one at a time", async () => {
    const saved = ["a", "b"].map((id) => ({
      ...photo(id, "2026-12-08T09:01:00Z"),
      uri: `kept/${id}`,
    }));
    const { storage } = memoryStorage(saved);
    let damaged = true;
    const list = storage.list;
    storage.list = () =>
      list().map((item) => (damaged ? { ...item, failed: true, unreadable: true } : item));
    const queue = createMeetingPhotoQueue(storage);
    let sending = 0;
    let most = 0;
    const sent: string[] = [];
    const send = async (item: PendingMeetingPhoto) => {
      most = Math.max(most, (sending += 1));
      await Bun.sleep(5);
      sending -= 1;
      sent.push(item.imageId);
    };
    const stop = keepSendingMeetingPhotos(queue, send);
    await queue.send(send);
    damaged = false;
    await queue.send(send);
    await Bun.sleep(30);
    stop();
    expect(sent).toEqual(["a", "b"]);
    expect(most).toBe(1);
  });
});
