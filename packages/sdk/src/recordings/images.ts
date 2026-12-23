import type {
  RecordingImage,
  RecordingImageContext,
  RecordingImageMimeType,
  RecordingImageSource,
} from "@opengeni/contracts";
import { OpenGeniApiError } from "../errors";
import type { OpenGeniRecordingsClient } from "./client";
import { StorageUploadError } from "./uploader";
import { sha256Hex } from "@opengeni/contracts/values";

export type AddRecordingImageOptions = {
  client: Pick<OpenGeniRecordingsClient, "createRecordingImage" | "completeRecordingImage">;
  workspaceId: string;
  recordingId: string;
  /** A JPEG, PNG or WebP image, as a blob or its bytes. */
  image: Blob | Uint8Array;
  /** Its type; the blob's own type by default. Required for bytes. */
  mimeType?: RecordingImageMimeType;
  /** Where it belongs, in milliseconds of recorded time (paused time doesn't count). */
  positionMilliseconds: number;
  source: RecordingImageSource;
  /** A new id by default. Keep it to retry the same image after a failure. */
  imageId?: string;
  capturedAt?: Date;
  width?: number;
  height?: number;
  /** The window a screenshot shows: app, title, text and address. */
  context?: RecordingImageContext;
  fetchImpl?: typeof fetch;
  /**
   * Lowercase hex SHA-256 of the bytes. Web Crypto's by default; pass one
   * where it is missing, such as React Native's Hermes.
   */
  sha256?: (bytes: Uint8Array) => Promise<string>;
  signal?: AbortSignal;
};

/**
 * Add an image to a meeting: reserve it, PUT its bytes straight to storage
 * and confirm. When the server can't read the bytes back yet, it confirms
 * again a little later, uploading them once more before the last try.
 * Safe to call again with the same `imageId` after a failure.
 */
export async function addRecordingImage(
  options: AddRecordingImageOptions,
): Promise<RecordingImage> {
  const { image } = options;
  const mimeType = (options.mimeType ??
    (image instanceof Uint8Array ? "" : image.type)) as RecordingImageMimeType;
  if (!mimeType) throw new TypeError("addRecordingImage needs the image's type.");
  const bytes = image instanceof Uint8Array ? image : new Uint8Array(await image.arrayBuffer());
  if (bytes.byteLength === 0) throw new TypeError("addRecordingImage needs an image.");
  const imageId = options.imageId ?? crypto.randomUUID();
  const reserved = await options.client.createRecordingImage(
    options.workspaceId,
    options.recordingId,
    {
      imageId,
      positionMilliseconds: Math.max(0, Math.round(options.positionMilliseconds)),
      capturedAt: (options.capturedAt ?? new Date()).toISOString(),
      source: options.source,
      mimeType,
      byteLength: bytes.byteLength,
      sha256: await (options.sha256 ?? sha256Hex)(bytes),
      ...(options.width ? { width: Math.round(options.width) } : {}),
      ...(options.height ? { height: Math.round(options.height) } : {}),
      ...(options.context ? { context: options.context } : {}),
    },
  );
  const uploadUrl = reserved.upload.uploaded ? null : reserved.upload.url;
  const put = async (url: string): Promise<void> => {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "PUT",
      headers: reserved.upload.headers,
      body: bytes as unknown as BodyInit,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      throw new StorageUploadError(
        `Storage refused an image upload (HTTP ${response.status}).`,
        response.status,
      );
    }
  };
  if (uploadUrl) await put(uploadUrl);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await options.client.completeRecordingImage(
        options.workspaceId,
        options.recordingId,
        imageId,
      );
    } catch (error) {
      const wait = IMAGE_CONFIRM_RETRY_MILLISECONDS[attempt];
      if (wait === undefined || !imageNotStoredYet(error)) throw error;
      await waitFor(wait, options.signal);
      // The last try sends the bytes again, in case the first upload was lost.
      if (uploadUrl && attempt === IMAGE_CONFIRM_RETRY_MILLISECONDS.length - 1) {
        await put(uploadUrl);
      }
    }
  }
}

/** Waits before confirming an image again after the server could not read it yet. */
const IMAGE_CONFIRM_RETRY_MILLISECONDS = [500, 1_500] as const;

function imageNotStoredYet(error: unknown): boolean {
  return (
    error instanceof OpenGeniApiError &&
    error.status === 409 &&
    error.retryable &&
    error.details?.code === "image_not_uploaded"
  );
}

async function waitFor(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, milliseconds);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      resolve();
    }
    function aborted(): void {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", aborted, { once: true });
  });
}
