import { createHash } from "node:crypto";
import sharp, { type Sharp } from "sharp";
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

/**
 * Images of one request sized at the same time. Encoding runs outside the
 * event loop, so a first request with many page scans no longer waits for
 * them one after the other.
 */
const REQUEST_IMAGE_SIZING_CONCURRENCY = 4;

/** WebP qualities tried in this order; the first that fits its budget is sent. */
const WEBP_QUALITIES = [90, 65, 45] as const;
/**
 * When the lossless rendition is this many times over the budget, the highest
 * quality rarely fits a scan or a screenshot either: there it takes about a
 * quarter to a third of the lossless size. All qualities are then encoded at
 * once, so the request waits for one encode instead of three. Below it they
 * are encoded one after another, since the first one is usually the answer.
 *
 * Photos take far less room than their lossless size suggests, so for many of
 * them the lower qualities are encoded for nothing. A JPEG's own size doesn't
 * tell those from scans, which gain much more than such a photo loses.
 *
 * This decides only what is encoded early, never which rendition is sent.
 */
const ENCODE_TOGETHER_FROM = 4;

type RequestImages = {
  previous: ReadonlyMap<string, RememberedImage>;
  current: Map<string, RememberedImage>;
};

/** An image that fits is remembered without a copy of the caller's own text. */
function withoutCallersText(image: SizedImage, data: string): RememberedImage {
  return image.data === data ? { ...image, data: null } : image;
}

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

/** The WebP renditions of an oriented, resized image, in the order they are considered. */
async function* webpRenditions(pipeline: Sharp, together: boolean) {
  if (!together) {
    for (const quality of WEBP_QUALITIES)
      yield await pipeline.clone().webp({ quality }).toBuffer({ resolveWithObject: true });
    return;
  }
  // Encoding the finished pixels gives the same bytes as starting from the
  // source each time, with one decode and resize instead of three.
  const { data, info } = await pipeline.clone().raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const encodes = WEBP_QUALITIES.map((quality) =>
    sharp(data, { raw: { width, height, channels } })
      .webp({ quality })
      .toBuffer({ resolveWithObject: true }),
  );
  // An encode nobody waits for any more must not fail the process.
  for (const encode of encodes) encode.catch(() => undefined);
  for (const encode of encodes) yield await encode;
}

/** Image count never changes an image's projection. */
export function createModelImageSizer(
  maxDimension: number,
  maxEncodedBytes?: number,
  options?: ModelImageSizerOptions,
): (data: string, mediaType: string) => Promise<SizedImage> {
  const size = createHeldImageSizer(maxDimension, maxEncodedBytes, options);
  return (data, mediaType) => size(data, mediaType);
}

function createHeldImageSizer(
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
        const firstLength = Math.ceil(resized.data.length / 3) * 4;
        if (firstLength > encodedBudget) {
          const together = firstLength >= ENCODE_TOGETHER_FROM * encodedBudget;
          for await (const rendition of webpRenditions(pipeline, together)) {
            resized = rendition;
            outputType = "image/webp";
            if (Math.ceil(resized.data.length / 3) * 4 <= encodedBudget) break;
          }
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
  return async (data: string, mediaType: string, held?: RequestImages): Promise<SizedImage> => {
    const key = createHash("sha256")
      .update(settings)
      .update("\0")
      .update(mediaType)
      .update("\0")
      .update(data)
      .digest("hex");
    const prior = held?.previous.get(key) ?? sizedImages.get(key);
    if (prior) {
      // Most recently used last, so the images a long chat keeps sending stay.
      if (sizedImages.delete(key)) sizedImages.set(key, prior);
      held?.current.set(key, prior);
      return prior.data === null ? { ...prior, data } : prior;
    }
    let sizing = sizingImages.get(key);
    if (!sizing) {
      sizing = withImageMemory(() => size(data))
        .then((image) => {
          rememberSizedImage(key, withoutCallersText(image, data));
          return image;
        })
        .finally(() => sizingImages.delete(key));
      sizingImages.set(key, sizing);
    }
    const image = await sizing;
    held?.current.set(key, withoutCallersText(image, data));
    return image;
  };
}

/**
 * Sizes the images of one run's successive requests, which repeat nearly all
 * of them. It holds what the latest request sent until the next one replaces
 * it, so those images are never encoded again however many other chats fill
 * the process-wide cache. Without that, a few chats reading page scans push
 * each other's images out, and every request encodes all of its images anew.
 *
 * It holds at most the images of one request, and lives as long as the run.
 */
export function createRequestImageSizer(maxDimension: number, maxEncodedBytes?: number) {
  const size = createHeldImageSizer(maxDimension, maxEncodedBytes);
  let previous: RequestImages["previous"] = new Map();
  return async (
    images: ReadonlyArray<{ data: string; mediaType: string }>,
    signal?: AbortSignal,
  ): Promise<SizedImage[]> => {
    const held: RequestImages = { previous, current: new Map() };
    const sized = new Array<SizedImage>(images.length);
    let next = 0;
    const work = async () => {
      while (next < images.length) {
        const index = next++;
        try {
          signal?.throwIfAborted();
          sized[index] = await size(images[index]!.data, images[index]!.mediaType, held);
        } catch (error) {
          // The request fails as a whole; start no more of its images.
          next = images.length;
          throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: REQUEST_IMAGE_SIZING_CONCURRENCY }, work));
    previous = held.current;
    return sized;
  };
}
