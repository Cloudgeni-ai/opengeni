// Turning a picture into what a meeting stores. Kept apart from the meeting
// image views so the desktop's screenshot path loads only this.
import { RECORDING_IMAGE_MAX_BYTES, type RecordingImageMimeType } from "@opengeni/contracts";

const KEPT_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/webp"];
/** Larger pictures are scaled down to this many pixels on their long side. */
const MAX_SIDE = 4096;

/**
 * An image as the meeting stores it: JPEG, PNG or WebP under the size limit,
 * with its size in pixels. Other formats a browser can show (HEIC on Safari,
 * GIF, BMP) and oversized pictures are drawn again as JPEG.
 */
export async function prepareMeetingImage(
  file: Blob,
): Promise<{ image: Blob; mimeType: RecordingImageMimeType; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = bitmap;
    if (
      KEPT_TYPES.includes(file.type) &&
      file.size <= RECORDING_IMAGE_MAX_BYTES &&
      Math.max(width, height) <= MAX_SIDE * 2
    ) {
      return { image: file, mimeType: file.type as RecordingImageMimeType, width, height };
    }
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser can't prepare the image.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const image = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.9),
    );
    if (!image) throw new Error("This browser can't prepare the image.");
    return { image, mimeType: "image/jpeg", width: canvas.width, height: canvas.height };
  } finally {
    bitmap.close();
  }
}
