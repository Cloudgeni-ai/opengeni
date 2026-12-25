/**
 * Photos taken during a meeting, kept on the phone until the meeting has
 * them. A photo is saved before anything is sent, so one taken offline, or
 * just before the app is closed, is added the next time the account is
 * active. Each keeps its own image id, so sending it again after a failure
 * never adds it twice.
 *
 * Storage is passed in (the app's documents on a phone), which keeps this
 * part free of native modules.
 */
import type { RecordingImageMimeType } from "@opengeni/contracts";

export type PendingMeetingPhoto = {
  imageId: string;
  workspaceId: string;
  recordingId: string;
  /** Where it belongs, in milliseconds of recorded time. */
  positionMilliseconds: number;
  capturedAt: string;
  mimeType: RecordingImageMimeType;
  width: number | null;
  height: number | null;
  /** The saved picture on the phone, to show it until the meeting has it. */
  uri: string;
  /**
   * The server refused it, so it isn't sent again until someone asks. Not
   * saved: opening the app again tries it once more.
   */
  failed?: boolean;
  /**
   * Its details can't be read, so which meeting it belongs to isn't known and
   * it can't be sent. Always `failed` too; it can only be removed.
   */
  unreadable?: boolean;
};

export type MeetingPhotoStorage = {
  /** Every photo still waiting, as saved, and any whose details can't be read. */
  list: () => PendingMeetingPhoto[];
  /** Keep the picture at `from` with its details; returns where it is now. */
  save: (photo: Omit<PendingMeetingPhoto, "uri">, from: string) => Promise<PendingMeetingPhoto>;
  /** The picture, or null when it is gone from the phone; throws when it can't be read now. */
  read: (photo: PendingMeetingPhoto) => Promise<Uint8Array | null>;
  remove: (photo: PendingMeetingPhoto) => void;
};

export type MeetingPhotoSend = (photo: PendingMeetingPhoto, bytes: Uint8Array) => Promise<void>;

export type MeetingPhotoQueue = {
  photos: () => readonly PendingMeetingPhoto[];
  subscribe: (listener: () => void) => () => void;
  add: (photo: Omit<PendingMeetingPhoto, "uri">, from: string) => Promise<PendingMeetingPhoto>;
  /**
   * Send every waiting photo, oldest first, one at a time, leaving out the
   * failed ones. Resolves true when none is left that could still be sent;
   * false when one waits for a retry. A call while one is running joins it.
   */
  send: (send: MeetingPhotoSend) => Promise<boolean>;
  /** Let a failed photo be sent again, unless its details can't be read. */
  retry: (imageId: string) => void;
  /** Delete a photo from the phone because the person asked to. */
  remove: (imageId: string) => void;
};

/**
 * The photo's meeting exists only on the phone so far (it was recorded
 * offline, say). The photo waits until the server has the meeting.
 */
export class MeetingNotCreatedError extends Error {
  constructor() {
    super("The server doesn't have this photo's meeting yet.");
    this.name = "MeetingNotCreatedError";
  }
}

/**
 * Whether the server clearly refused a photo: its meeting is gone or full, or
 * this account may not add to it. The photo then shows as failed and stays on
 * the phone; anything else (no network, a server error, storage refusing an
 * upload link that ran out) is tried again.
 */
export function meetingPhotoRefused(error: unknown): boolean {
  // The SDK's error for an answer from file storage, not from the server.
  if ((error as { name?: unknown } | null)?.name === "StorageUploadError") return false;
  const status = statusOf(error) ?? 0;
  if (status === 409) {
    const details = (error as { details?: { code?: unknown } | null }).details;
    return details?.code === "too_many_images";
  }
  return [400, 403, 404, 410, 413, 422].includes(status);
}

/** Whether a failure is about this photo only, so the others can still be sent. */
function onlyThisPhoto(error: unknown): boolean {
  if (error instanceof MeetingNotCreatedError) return true;
  const status = statusOf(error) ?? 0;
  return status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status);
}

function statusOf(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

export function createMeetingPhotoQueue(storage: MeetingPhotoStorage): MeetingPhotoQueue {
  let photos: readonly PendingMeetingPhoto[] = sorted(storage.list());
  let running: Promise<boolean> | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: readonly PendingMeetingPhoto[]) => {
    photos = next;
    for (const listener of listeners) listener();
  };
  const setFailed = (imageId: string, failed: boolean) =>
    publish(photos.map((photo) => (photo.imageId === imageId ? { ...photo, failed } : photo)));
  /** Details that couldn't be read before may be readable by now. */
  const readAgain = () => {
    if (!photos.some((photo) => photo.unreadable)) return;
    let saved: PendingMeetingPhoto[];
    try {
      saved = storage.list();
    } catch {
      return;
    }
    const readable = new Map(
      saved.filter((photo) => !photo.unreadable).map((photo) => [photo.imageId, photo]),
    );
    if (!photos.some((photo) => photo.unreadable && readable.has(photo.imageId))) return;
    publish(
      sorted(photos.map((photo) => (photo.unreadable && readable.get(photo.imageId)) || photo)),
    );
  };
  let tried = new Set<string>();
  // One pass sends each photo once, including any taken while it runs.
  const drain = async (send: MeetingPhotoSend): Promise<boolean> => {
    tried = new Set();
    readAgain();
    let waiting = false;
    for (;;) {
      const photo = photos.find((candidate) => !candidate.failed && !tried.has(candidate.imageId));
      if (!photo) return !waiting;
      tried.add(photo.imageId);
      let bytes: Uint8Array | null;
      try {
        bytes = await storage.read(photo);
      } catch {
        // It is still on the phone: keep it for a retry and go on with the rest.
        waiting = true;
        continue;
      }
      if (bytes?.byteLength === 0) {
        setFailed(photo.imageId, true);
        continue;
      }
      // Without a picture there is nothing to send.
      if (bytes) {
        try {
          await send(photo, bytes);
        } catch (error) {
          if (meetingPhotoRefused(error)) {
            setFailed(photo.imageId, true);
            continue;
          }
          if (!onlyThisPhoto(error)) return false;
          waiting = true;
          continue;
        }
      }
      storage.remove(photo);
      publish(photos.filter((candidate) => candidate.imageId !== photo.imageId));
    }
  };
  return {
    photos: () => photos,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    add: async (photo, from) => {
      const saved = await storage.save(photo, from);
      publish(sorted([...photos.filter((p) => p.imageId !== saved.imageId), saved]));
      return saved;
    },
    send: (send) => {
      // Starts a moment later, so a listener the pass notifies finds it running.
      running ??= Promise.resolve()
        .then(() => drain(send))
        .finally(() => {
          running = null;
        });
      return running;
    },
    retry: (imageId) => {
      if (photos.some((photo) => photo.imageId === imageId && photo.unreadable)) return;
      tried.delete(imageId);
      setFailed(imageId, false);
    },
    remove: (imageId) => {
      const photo = photos.find((candidate) => candidate.imageId === imageId);
      if (!photo) return;
      try {
        storage.remove(photo);
      } catch {
        // It is still on the phone, so it stays listed.
        return;
      }
      publish(photos.filter((candidate) => candidate.imageId !== imageId));
    },
  };
}

const FIRST_RETRY_MILLISECONDS = 30_000;
const LAST_RETRY_MILLISECONDS = 240_000;

/**
 * Send the queue's photos now, whenever one is added or tried again, and
 * after a failure: 30 seconds later at first, then less and less often.
 * Returns the function that stops it.
 */
export function keepSendingMeetingPhotos(
  queue: MeetingPhotoQueue,
  send: MeetingPhotoSend,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = FIRST_RETRY_MILLISECONDS;
  const run = () => {
    clearTimeout(timer);
    timer = undefined;
    void queue
      .send(send)
      .catch(() => false)
      .then((done) => {
        if (done || stopped || timer) return;
        timer = setTimeout(run, delay);
        delay = Math.min(delay * 2, LAST_RETRY_MILLISECONDS);
      });
  };
  const count = () => queue.photos().filter((photo) => !photo.failed).length;
  run();
  let waiting = count();
  const unsubscribe = queue.subscribe(() => {
    const next = count();
    if (next !== waiting) delay = FIRST_RETRY_MILLISECONDS;
    if (next > waiting) run();
    waiting = next;
  });
  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribe();
  };
}

function sorted(photos: readonly PendingMeetingPhoto[]): readonly PendingMeetingPhoto[] {
  return [...photos].sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
}
