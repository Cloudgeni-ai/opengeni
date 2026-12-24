import {
  COMPUTER_SCREENSHOT_MAX_BYTES,
  COMPUTER_SCREENSHOT_MAX_DIMENSION,
  COMPUTER_SCREENSHOT_MAX_PIXELS,
} from "@opengeni/contracts";
import { createHash } from "node:crypto";
import {
  PNG_ALLOWED_CRITICAL_CHUNKS,
  PNG_MAX_CHUNKS,
  PNG_SIGNATURE,
  ScreenshotValidationError,
  asciiChunkType,
  assertImageDimensions,
  canonicalMediaType,
  crc32,
  isCriticalChunk,
  isJpeg,
  isPng,
  isWebp,
  jpegDimensions,
  readUint32,
  validPngColorMode,
  webpDimensions,
} from "./image-formats";

export type ValidatedScreenshot = {
  bytes: Uint8Array;
  mediaType: "image/png";
  sizeBytes: number;
  sha256: string;
  width: number;
  height: number;
};

export type RetainableSessionImageMediaType = "image/png" | "image/jpeg" | "image/webp";

export type ValidatedSessionImage = {
  bytes: Uint8Array;
  mediaType: RetainableSessionImageMediaType;
  extension: "png" | "jpg" | "webp";
  sizeBytes: number;
  sha256: string;
  width: number;
  height: number;
};

/** Validate the complete canonical PNG and derive exact integrity metadata. */
export function validateComputerScreenshot(
  input: { bytes: Uint8Array; mediaType: string },
  limits: {
    maxBytes?: number;
    maxDimension?: number;
    maxPixels?: number;
  } = {},
): ValidatedScreenshot {
  const maxBytes = limits.maxBytes ?? COMPUTER_SCREENSHOT_MAX_BYTES;
  const maxDimension = limits.maxDimension ?? COMPUTER_SCREENSHOT_MAX_DIMENSION;
  const maxPixels = limits.maxPixels ?? COMPUTER_SCREENSHOT_MAX_PIXELS;
  if (input.mediaType !== "image/png") {
    throw new ScreenshotValidationError(
      "unsupported",
      "computer screenshot MIME must be image/png",
    );
  }
  if (input.bytes.byteLength === 0) {
    throw new ScreenshotValidationError("invalid_content", "computer screenshot is empty");
  }
  if (input.bytes.byteLength > maxBytes) {
    throw new ScreenshotValidationError(
      "oversized",
      `computer screenshot exceeds ${maxBytes} bytes`,
    );
  }
  if (input.bytes.byteLength < PNG_SIGNATURE.byteLength + 25) {
    throw new ScreenshotValidationError("invalid_content", "computer screenshot PNG is truncated");
  }
  for (let index = 0; index < PNG_SIGNATURE.byteLength; index += 1) {
    if (input.bytes[index] !== PNG_SIGNATURE[index]) {
      throw new ScreenshotValidationError(
        "invalid_content",
        "computer screenshot PNG signature is invalid",
      );
    }
  }

  let offset = PNG_SIGNATURE.byteLength;
  let chunks = 0;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let endedIdat = false;
  let sawIend = false;
  while (offset < input.bytes.byteLength) {
    chunks += 1;
    if (chunks > PNG_MAX_CHUNKS || offset + 12 > input.bytes.byteLength) {
      throw new ScreenshotValidationError(
        "invalid_content",
        "computer screenshot PNG chunk table is invalid",
      );
    }
    const length = readUint32(input.bytes, offset);
    const typeOffset = offset + 4;
    const dataOffset = typeOffset + 4;
    const dataEnd = dataOffset + length;
    const crcOffset = dataEnd;
    const nextOffset = crcOffset + 4;
    if (!Number.isSafeInteger(nextOffset) || nextOffset > input.bytes.byteLength) {
      throw new ScreenshotValidationError(
        "invalid_content",
        "computer screenshot PNG chunk is truncated",
      );
    }
    const type = asciiChunkType(input.bytes, typeOffset);
    const expectedCrc = readUint32(input.bytes, crcOffset);
    const actualCrc = crc32(input.bytes.subarray(typeOffset, dataEnd));
    if (expectedCrc !== actualCrc) {
      throw new ScreenshotValidationError(
        "invalid_content",
        `computer screenshot PNG ${type} CRC is invalid`,
      );
    }
    if (chunks === 1 && type !== "IHDR") {
      throw new ScreenshotValidationError(
        "invalid_content",
        "computer screenshot PNG must begin with IHDR",
      );
    }
    if (isCriticalChunk(type) && !PNG_ALLOWED_CRITICAL_CHUNKS.has(type)) {
      throw new ScreenshotValidationError(
        "invalid_content",
        `computer screenshot PNG has unsupported critical chunk ${type}`,
      );
    }

    if (type === "IHDR") {
      if (sawIhdr || length !== 13) {
        throw new ScreenshotValidationError(
          "invalid_content",
          "computer screenshot PNG IHDR is invalid",
        );
      }
      sawIhdr = true;
      width = readUint32(input.bytes, dataOffset);
      height = readUint32(input.bytes, dataOffset + 4);
      const bitDepth = input.bytes[dataOffset + 8];
      const colorType = input.bytes[dataOffset + 9];
      const compression = input.bytes[dataOffset + 10];
      const filter = input.bytes[dataOffset + 11];
      const interlace = input.bytes[dataOffset + 12];
      if (
        !validPngColorMode(bitDepth, colorType) ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        throw new ScreenshotValidationError(
          "invalid_content",
          "computer screenshot PNG IHDR fields are invalid",
        );
      }
      if (
        width <= 0 ||
        height <= 0 ||
        width > maxDimension ||
        height > maxDimension ||
        width * height > maxPixels
      ) {
        throw new ScreenshotValidationError(
          "oversized",
          "computer screenshot dimensions exceed policy",
        );
      }
    } else if (type === "IDAT") {
      if (!sawIhdr || sawIend || endedIdat || length === 0) {
        throw new ScreenshotValidationError(
          "invalid_content",
          "computer screenshot PNG IDAT ordering is invalid",
        );
      }
      sawIdat = true;
    } else if (sawIdat && type !== "IEND") {
      endedIdat = true;
    }

    if (type === "IEND") {
      if (!sawIhdr || !sawIdat || sawIend || length !== 0) {
        throw new ScreenshotValidationError(
          "invalid_content",
          "computer screenshot PNG IEND is invalid",
        );
      }
      sawIend = true;
      if (nextOffset !== input.bytes.byteLength) {
        throw new ScreenshotValidationError(
          "invalid_content",
          "computer screenshot PNG has trailing/polyglot bytes",
        );
      }
    }
    offset = nextOffset;
  }
  if (!sawIhdr || !sawIdat || !sawIend || offset !== input.bytes.byteLength) {
    throw new ScreenshotValidationError("invalid_content", "computer screenshot PNG is incomplete");
  }
  return {
    bytes: input.bytes,
    mediaType: "image/png",
    sizeBytes: input.bytes.byteLength,
    sha256: createHash("sha256").update(input.bytes).digest("hex"),
    width,
    height,
  };
}

/** Validate a durable view_image/computer image from bytes, never from its claimed MIME alone. */
export function validateRetainableSessionImage(
  input: { bytes: Uint8Array; declaredMediaType?: string },
  limits: {
    maxBytes?: number;
    maxDimension?: number;
    maxPixels?: number;
  } = {},
): ValidatedSessionImage {
  const maxBytes = limits.maxBytes ?? COMPUTER_SCREENSHOT_MAX_BYTES;
  const maxDimension = limits.maxDimension ?? COMPUTER_SCREENSHOT_MAX_DIMENSION;
  const maxPixels = limits.maxPixels ?? COMPUTER_SCREENSHOT_MAX_PIXELS;
  if (input.bytes.byteLength === 0) {
    throw new ScreenshotValidationError("invalid_content", "session image is empty");
  }
  if (input.bytes.byteLength > maxBytes) {
    throw new ScreenshotValidationError("oversized", `session image exceeds ${maxBytes} bytes`);
  }

  let identity: Pick<ValidatedSessionImage, "mediaType" | "extension" | "width" | "height">;
  if (isPng(input.bytes)) {
    const png = validateComputerScreenshot(
      { bytes: input.bytes, mediaType: "image/png" },
      { maxBytes, maxDimension, maxPixels },
    );
    identity = {
      mediaType: "image/png",
      extension: "png",
      width: png.width,
      height: png.height,
    };
  } else if (isJpeg(input.bytes)) {
    identity = {
      mediaType: "image/jpeg",
      extension: "jpg",
      ...jpegDimensions(input.bytes),
    };
  } else if (isWebp(input.bytes)) {
    identity = {
      mediaType: "image/webp",
      extension: "webp",
      ...webpDimensions(input.bytes),
    };
  } else {
    throw new ScreenshotValidationError("unsupported", "session image format is unsupported");
  }
  assertImageDimensions(identity.width, identity.height, {
    maxDimension,
    maxPixels,
  });
  if (
    input.declaredMediaType &&
    canonicalMediaType(input.declaredMediaType) !== identity.mediaType
  ) {
    throw new ScreenshotValidationError(
      "invalid_content",
      "session image MIME does not match its bytes",
    );
  }
  return {
    bytes: input.bytes,
    ...identity,
    sizeBytes: input.bytes.byteLength,
    sha256: createHash("sha256").update(input.bytes).digest("hex"),
  };
}
