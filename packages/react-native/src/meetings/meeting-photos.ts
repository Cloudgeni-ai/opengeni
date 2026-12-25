/**
 * Photos from the phone's camera during a meeting: taken with the system
 * camera, saved in the app's documents (per account, like unsent audio) and
 * added to the meeting at the moment the button was pressed.
 */
import {
  RECORDING_IMAGE_MAX_BYTES,
  RECORDING_IMAGE_MIME_TYPES,
  type RecordingImageMimeType,
} from "@opengeni/contracts/recordings";
import { recordingImagesChanged, type RecordingsClientLike } from "@opengeni/react/recordings";
import { addRecordingImage, type RecordingChunkStore } from "@opengeni/sdk/recordings";
import * as Crypto from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { fetch as expoFetch } from "expo/fetch";
import { writeFileNow } from "../write-file";
import {
  createMeetingPhotoQueue,
  MeetingNotCreatedError,
  type MeetingPhotoQueue,
  type MeetingPhotoSend,
  type MeetingPhotoStorage,
  type PendingMeetingPhoto,
} from "./meeting-photo-queue";

function photosDirectory(scope?: string): Directory {
  const base = new Directory(Paths.document, "opengeni-meeting-images");
  return scope ? new Directory(base, scope.replace(/[^A-Za-z0-9._-]/gu, "_")) : base;
}

function extension(mimeType: RecordingImageMimeType): string {
  return mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
}

/** A picture whose details can't be read: it can be shown and removed, but not sent. */
function photoWithoutDetails(file: File, imageId: string, type: string): PendingMeetingPhoto {
  return {
    imageId,
    workspaceId: "",
    recordingId: "",
    positionMilliseconds: 0,
    capturedAt: new Date(file.modificationTime ?? Date.now()).toISOString(),
    mimeType: type === "png" ? "image/png" : type === "webp" ? "image/webp" : "image/jpeg",
    width: null,
    height: null,
    uri: file.uri,
    failed: true,
    unreadable: true,
  };
}

const PICTURE = /^(.+)\.(jpg|png|webp)$/u;

/** A photo's saved details, or null when they are damaged. */
function savedDetails(text: string, imageId: string, type: string): PendingMeetingPhoto | null {
  const saved = JSON.parse(text) as Partial<PendingMeetingPhoto> | null;
  return saved?.imageId === imageId &&
    typeof saved.workspaceId === "string" &&
    typeof saved.recordingId === "string" &&
    typeof saved.capturedAt === "string" &&
    typeof saved.positionMilliseconds === "number" &&
    typeof saved.mimeType === "string" &&
    extension(saved.mimeType) === type
    ? (saved as PendingMeetingPhoto)
    : null;
}

function expoPhotoStorage(directory: Directory): MeetingPhotoStorage {
  const details = (imageId: string) => new File(directory, `${imageId}.json`);
  const picture = (photo: Pick<PendingMeetingPhoto, "imageId" | "mimeType">) =>
    new File(directory, `${photo.imageId}.${extension(photo.mimeType)}`);
  return {
    list: () => {
      if (!directory.exists) return [];
      const files = directory.list().filter((entry) => entry instanceof File);
      const photos = new Map<string, PendingMeetingPhoto>();
      for (const file of files) {
        const [, imageId, type] = PICTURE.exec(file.name) ?? [];
        if (!imageId || !type) continue;
        let photo: PendingMeetingPhoto | null = null;
        try {
          photo = savedDetails(details(imageId).textSync(), imageId, type);
        } catch {
          // Damaged or missing, or readable again later.
        }
        // Its address is the file found now, not the saved one: updating the
        // app moves its documents to a new folder on iOS.
        if (photo) photos.set(imageId, { ...photo, uri: file.uri });
        else if (!photos.has(imageId))
          photos.set(imageId, photoWithoutDetails(file, imageId, type));
      }
      for (const file of files) {
        if (!file.name.endsWith(".json") || photos.has(file.name.slice(0, -".json".length))) {
          continue;
        }
        try {
          // Details whose picture is gone.
          JSON.parse(file.textSync());
          file.delete();
        } catch {
          // It may be readable the next time the app opens, so it stays.
        }
      }
      return [...photos.values()];
    },
    save: async (photo, from) => {
      if (!directory.exists) directory.create({ intermediates: true });
      const kept = picture(photo);
      if (kept.exists) kept.delete();
      await new File(from).copy(kept);
      const saved = { ...photo, uri: kept.uri };
      // Closing the app halfway must not leave details that can't be read.
      const temporary = new File(directory, `${photo.imageId}.json.tmp`);
      if (temporary.exists) temporary.delete();
      temporary.create();
      writeFileNow(temporary, JSON.stringify(saved));
      temporary.moveSync(details(photo.imageId), { overwrite: true });
      return saved;
    },
    read: async (photo) => {
      const saved = new File(photo.uri);
      return saved.exists ? await saved.bytes() : null;
    },
    remove: (photo) => {
      const temporary = new File(directory, `${photo.imageId}.json.tmp`);
      for (const file of [new File(photo.uri), details(photo.imageId), temporary]) {
        if (file.exists) file.delete();
      }
    },
  };
}

const queues = new Map<string, MeetingPhotoQueue>();

/** The photos an account has waiting to be added to their meetings. */
export function meetingPhotoQueue(scope?: string): MeetingPhotoQueue {
  const key = scope ?? "";
  let queue = queues.get(key);
  if (!queue) {
    queue = createMeetingPhotoQueue(expoPhotoStorage(photosDirectory(scope)));
    queues.set(key, queue);
  }
  return queue;
}

/**
 * How many photos an account still has only on this phone: waiting, refused by
 * the server, or with details that can't be read now.
 */
export function unsentMeetingPhotos(scope?: string): number {
  const directory = photosDirectory(scope);
  if (!directory.exists) return 0;
  return directory.list().filter((entry) => entry instanceof File && PICTURE.test(entry.name))
    .length;
}

/** Delete the photos an account that signed out still had waiting. */
export function forgetMeetingPhotos(scope?: string): void {
  queues.delete(scope ?? "");
  const directory = photosDirectory(scope);
  if (directory.exists) directory.delete();
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes as never);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Send a photo with this client, then show it in every open view of its
 * meeting. `recordings` holds the meetings still being uploaded: until the
 * server has one, it would answer that a photo's meeting doesn't exist.
 */
export function meetingPhotoSender(
  client: RecordingsClientLike,
  recordings: () => Pick<RecordingChunkStore, "getRecording">,
): MeetingPhotoSend | null {
  const { createRecordingImage, completeRecordingImage } = client;
  if (!createRecordingImage || !completeRecordingImage) return null;
  const images = {
    createRecordingImage: createRecordingImage.bind(client),
    completeRecordingImage: completeRecordingImage.bind(client),
  };
  const waitsForMeeting = async (recordingId: string): Promise<boolean> => {
    try {
      return (await recordings().getRecording(recordingId))?.created === false;
    } catch {
      // The phone can't tell right now, so the photo is kept.
      return true;
    }
  };
  return async (photo, bytes) => {
    if (await waitsForMeeting(photo.recordingId)) throw new MeetingNotCreatedError();
    await addRecordingImage({
      client: images,
      workspaceId: photo.workspaceId,
      recordingId: photo.recordingId,
      image: bytes,
      mimeType: photo.mimeType,
      positionMilliseconds: photo.positionMilliseconds,
      source: "camera",
      imageId: photo.imageId,
      capturedAt: new Date(photo.capturedAt),
      ...(photo.width ? { width: photo.width } : {}),
      ...(photo.height ? { height: photo.height } : {}),
      fetchImpl: expoFetch as unknown as typeof fetch,
      sha256: sha256Hex,
    });
    await recordingImagesChanged(photo.recordingId).catch(() => undefined);
  };
}

export type MeetingPhotoResult =
  | { kind: "added"; photo: PendingMeetingPhoto }
  | { kind: "cancelled" }
  /** Camera access is off; `settings` when only Settings can turn it on again. */
  | { kind: "camera_denied"; settings: boolean }
  | { kind: "too_large" }
  | { kind: "failed" };

/**
 * Take a photo with the system camera and keep it for the meeting at
 * `positionMilliseconds` (read when the button was pressed, so the time the
 * camera was open doesn't move it). Recording goes on meanwhile.
 */
export async function takeMeetingPhoto(options: {
  scope?: string;
  workspaceId: string;
  recordingId: string;
  positionMilliseconds: number;
}): Promise<MeetingPhotoResult> {
  try {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) return { kind: "camera_denied", settings: !permission.canAskAgain };
    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ["images"],
      quality: 0.8,
      exif: false,
    });
    const asset = result.canceled ? null : result.assets[0];
    if (!asset) return { kind: "cancelled" };
    const mimeType = (RECORDING_IMAGE_MIME_TYPES as readonly string[]).includes(
      asset.mimeType ?? "",
    )
      ? (asset.mimeType as RecordingImageMimeType)
      : "image/jpeg";
    const size = asset.fileSize ?? new File(asset.uri).size;
    if (size > RECORDING_IMAGE_MAX_BYTES) return { kind: "too_large" };
    const photo = await meetingPhotoQueue(options.scope).add(
      {
        imageId: Crypto.randomUUID(),
        workspaceId: options.workspaceId,
        recordingId: options.recordingId,
        positionMilliseconds: Math.max(0, Math.round(options.positionMilliseconds)),
        capturedAt: new Date().toISOString(),
        mimeType,
        width: asset.width || null,
        height: asset.height || null,
      },
      asset.uri,
    );
    try {
      new File(asset.uri).delete();
    } catch {
      // The camera's own copy; the system clears it with the cache.
    }
    return { kind: "added", photo };
  } catch {
    return { kind: "failed" };
  }
}
