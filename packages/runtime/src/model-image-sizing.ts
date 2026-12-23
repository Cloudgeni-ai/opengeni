import { createHash } from "node:crypto";
import sharp from "sharp";
import { withImageMemory } from "./image-memory";

export type SizedImage = {
  data: string;
  mediaType: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
};

export type ModelImageSizerOptions = {
  /**
   * Re-encode a resized JPEG as JPEG at this quality instead of starting with
   * lossless PNG. Photos then stay small without a PNG encode per image.
   */
  jpegQuality?: number;
};

/**
 * The raster format the bytes actually are, among the four passive formats
 * providers accept. Null for anything else (SVG, HEIC, truncated data, ...).
 * Declared types are often wrong (a JPEG sent as `image/png` by a chat app or
 * an MCP server), so the bytes decide; a type claim never admits a decoder.
 */
export function sniffModelImageType(bytes: Uint8Array): string | null {
  const signature = Buffer.from(bytes.subarray(0, 12));
  if (signature.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return "image/png";
  if (signature[0] === 255 && signature[1] === 216 && signature[2] === 255) return "image/jpeg";
  if (signature.toString("ascii", 0, 4) === "RIFF" && signature.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  if (["GIF87a", "GIF89a"].includes(signature.toString("ascii", 0, 6))) return "image/gif";
  return null;
}

/**
 * One bounded, process-wide cache serves every sizer. Each turn attempt builds
 * new model objects, so a cache owned by one sizer would start empty and decode
 * and re-encode every image in the history again before the attempt's first
 * request: seconds for a few phone photos, paid again on every attempt.
 * Sizing is deterministic for the same bytes and settings, so a hit is exactly
 * what a fresh computation would return and the request stays byte-identical.
 *
 * Most images already fit, and their result is the caller's own text. The cache
 * remembers only that they fit: a copy of the text would fill it with images
 * that need no work and push out the ones that do.
 */
const SIZED_IMAGE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const SIZED_IMAGE_CACHE_MAX_ENTRIES = 512;
/** `data` is null when the image fits as it is. */
type RememberedImage = SizedImage | (Omit<SizedImage, "data"> & { data: null });
const sizedImages = new Map<string, RememberedImage>();
/** A computation in progress: concurrent requests for one image share it. */
const sizingImages = new Map<string, Promise<SizedImage>>();
let sizedImageBytes = 0;

function rememberSizedImage(key: string, image: RememberedImage) {
  const size = image.data?.length ?? 0;
  if (size > SIZED_IMAGE_CACHE_MAX_BYTES || sizedImages.has(key)) return;
  while (
    sizedImages.size &&
    (sizedImageBytes + size > SIZED_IMAGE_CACHE_MAX_BYTES ||
      sizedImages.size >= SIZED_IMAGE_CACHE_MAX_ENTRIES)
  ) {
    const oldest = sizedImages.keys().next().value!;
    sizedImageBytes -= sizedImages.get(oldest)!.data?.length ?? 0;
    sizedImages.delete(oldest);
  }
  sizedImages.set(key, image);
  sizedImageBytes += size;
}

/** Image count never changes an image's projection. */
export function createModelImageSizer(
  maxDimension: number,
  maxEncodedBytes = 10 * 1024 * 1024,
  options: ModelImageSizerOptions = {},
) {
  if (!Number.isSafeInteger(maxDimension) || maxDimension < 1) {
    throw new RangeError("Model image dimension must be a positive integer.");
  }
  if (!Number.isSafeInteger(maxEncodedBytes) || maxEncodedBytes < 1) {
    throw new RangeError("Model image byte limit must be a positive integer.");
  }
  const jpegQuality = options.jpegQuality;
  if (
    jpegQuality !== undefined &&
    (!Number.isSafeInteger(jpegQuality) || jpegQuality < 1 || jpegQuality > 100)
  ) {
    throw new RangeError("Model image JPEG quality must be an integer from 1 to 100.");
  }
  const settings = `${maxDimension}:${maxEncodedBytes}:${jpegQuality ?? ""}`;
  const size = async (data: string): Promise<SizedImage> => {
    try {
      if (data.length > Math.ceil((64 * 1024 * 1024) / 3) * 4) throw new Error();
      const bytes = Buffer.from(data, "base64");
      // Never admit other Sharp decoders (particularly SVG) through an image
      // MIME claim. Only the provider's four passive raster formats may enter,
      // and the result is labelled with the format the bytes really are.
      const actualType = sniffModelImageType(bytes);
      if (!actualType) throw new Error();
      const decoder = sharp(bytes, { limitInputPixels: 64_000_000, failOn: "error" });
      const metadata = await decoder.metadata();
      if (!metadata.width || !metadata.height) throw new Error();
      let result: SizedImage = {
        data,
        mediaType: actualType,
        originalWidth: metadata.width,
        originalHeight: metadata.height,
        width: metadata.width,
        height: metadata.height,
      };
      if (
        metadata.width > maxDimension ||
        metadata.height > maxDimension ||
        data.length > maxEncodedBytes
      ) {
        const oriented = (metadata.orientation ?? 1) >= 5;
        const pipeline = decoder.autoOrient().resize({
          width: maxDimension,
          height: maxDimension,
          fit: "inside",
          withoutEnlargement: true,
        });
        // Never expand image payloads: that can break a previously valid request
        // at its total byte limit. This budget depends only on the image itself.
        const encodedBudget = Math.min(maxEncodedBytes, data.length);
        const asJpeg = jpegQuality !== undefined && actualType === "image/jpeg";
        let resized = asJpeg
          ? await pipeline
              .clone()
              .jpeg({ quality: jpegQuality })
              .toBuffer({ resolveWithObject: true })
          : await pipeline.clone().png().toBuffer({ resolveWithObject: true });
        let outputType = asJpeg ? "image/jpeg" : "image/png";
        for (const quality of [90, 65, 45]) {
          if (Math.ceil(resized.data.length / 3) * 4 <= encodedBudget) break;
          resized = await pipeline.clone().webp({ quality }).toBuffer({ resolveWithObject: true });
          outputType = "image/webp";
        }
        // Prefer a smaller, readable rendition to progressively destroying
        // high-frequency detail at the lowest codec quality.
        // Reduce dimensions deterministically instead of admitting a larger
        // payload or failing merely because compression could not fit it.
        let dimension = Math.min(maxDimension, Math.max(metadata.width, metadata.height));
        while (Math.ceil(resized.data.length / 3) * 4 > encodedBudget && dimension > 1) {
          dimension = Math.max(1, Math.floor(dimension * 0.75));
          resized = await decoder
            .clone()
            .autoOrient()
            .resize({
              width: dimension,
              height: dimension,
              fit: "inside",
              withoutEnlargement: true,
            })
            .webp({ quality: 75 })
            .toBuffer({ resolveWithObject: true });
          outputType = "image/webp";
        }
        if (Math.ceil(resized.data.length / 3) * 4 > encodedBudget) throw new Error();
        result = {
          ...result,
          data: resized.data.toString("base64"),
          mediaType: outputType,
          originalWidth: oriented ? metadata.height : metadata.width,
          originalHeight: oriented ? metadata.width : metadata.height,
          width: resized.info.width,
          height: resized.info.height,
        };
      }
      return result;
    } catch {
      throw new Error("Model image could not be decoded within the image sizing limit.");
    }
  };
  return async (data: string, mediaType: string): Promise<SizedImage> => {
    const key = createHash("sha256")
      .update(settings)
      .update("\0")
      .update(mediaType)
      .update("\0")
      .update(data)
      .digest("hex");
    const prior = sizedImages.get(key);
    if (prior) {
      // Most recently used last, so the images a long chat keeps sending stay.
      sizedImages.delete(key);
      sizedImages.set(key, prior);
      return prior.data === null ? { ...prior, data } : prior;
    }
    const pending = sizingImages.get(key);
    if (pending) return await pending;
    const sizing = withImageMemory(() => size(data))
      .then((image) => {
        rememberSizedImage(key, image.data === data ? { ...image, data: null } : image);
        return image;
      })
      .finally(() => sizingImages.delete(key));
    sizingImages.set(key, sizing);
    return await sizing;
  };
}
