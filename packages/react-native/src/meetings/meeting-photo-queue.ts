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
};

export type MeetingPhotoStorage = {
  /** Every photo still waiting, as saved. */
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
   * Send every waiting photo, oldest first, one at a time. Resolves true when
   * none is left that could still be sent; false when one waits for a retry.
   * A call while one is running joins it.
   */
  send: (send: MeetingPhotoSend) => Promise<boolean>;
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
 * Whether a failed send can't succeed later: the server answered that the
 * meeting is gone, or that this account may not add to it. The photo is then
 * let go; anything else (no network, a server error, storage refusing an
 * upload link that ran out) is tried again.
 */
export function meetingPhotoGivenUp(error: unknown): boolean {
  // The SDK's error for an answer from file storage, not from the server.
  if ((error as { name?: unknown } | null)?.name === "StorageUploadError") return false;
  return [400, 403, 404, 410, 422].includes(statusOf(error) ?? 0);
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
  // One pass sends each photo once, including any taken while it runs.
  const drain = async (send: MeetingPhotoSend): Promise<boolean> => {
    const tried = new Set<string>();
    let waiting = false;
    for (;;) {
      const photo = photos.find((candidate) => !tried.has(candidate.imageId));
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
        waiting = true;
        continue;
      }
      // Without a picture there is nothing to send.
      if (bytes) {
        try {
          await send(photo, bytes);
        } catch (error) {
          if (!meetingPhotoGivenUp(error)) {
            if (!onlyThisPhoto(error)) return false;
            waiting = true;
            continue;
          }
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
      running ??= drain(send).finally(() => {
        running = null;
      });
      return running;
    },
  };
}

function sorted(photos: readonly PendingMeetingPhoto[]): readonly PendingMeetingPhoto[] {
  return [...photos].sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
}
