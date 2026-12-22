import {
  COMPUTER_SCREENSHOT_MAX_BYTES,
  COMPUTER_SCREENSHOT_MAX_DIMENSION,
  COMPUTER_SCREENSHOT_MAX_PIXELS,
  COMPUTER_SCREENSHOT_RETENTION_MS,
  MODEL_FILE_OMITTED_TEXT,
  PROMPT_CACHE_IDLE_GAP_MS,
  RECORDING_AUDIO_V2_FILENAMES,
  RECORDING_EXCERPT_MAX_BYTES,
  RECORDING_FRAMES_TOOL_NAME,
  RetainedArtifactMetadataSchema,
  retainedRecordingExcerptReferenceFromFile,
  retainedScreenshotReferenceFromFile,
  retainedSessionMediaKeptWithSession,
  retainedSessionMediaKindFromObjectKey,
  type RetainedArtifactMetadata,
  type RetainedArtifactReference,
  type RetainedOutputUnavailableReason,
  type RetainedSessionMediaKind,
} from "@opengeni/contracts";
import {
  RetainedScreenshotQuotaExceededError,
  getRetainedScreenshotArtifact,
  getRetainedScreenshotArtifactForToolCall,
  getSessionRetainedScreenshotArtifacts,
  getWithheldRetainedScreenshotArtifactIdForToolCall,
  isDatabasePersistenceFailure,
  isSessionEventPersistenceError,
  prepareRetainedScreenshotArtifact,
  recordRetainedScreenshotArtifactError,
  settleRetainedScreenshotArtifactReady,
  type Database,
  type RetainedScreenshotArtifact,
} from "@opengeni/db";
import {
  ObjectBodyIncompleteError,
  retryWhileMissing,
  type ObjectStorage,
} from "@opengeni/storage";
import { createHash } from "node:crypto";
import { requesterUnavailableReceiptText } from "./requester-unavailable-receipt";
import { retainedAttachmentReadError } from "./retained-image-unavailable";
import { errorMessage } from "@opengeni/contracts/values";

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const PNG_ALLOWED_CRITICAL_CHUNKS = new Set(["IHDR", "PLTE", "IDAT", "IEND"]);
const PNG_MAX_CHUNKS = 16_384;
const RETAINED_IMAGE_MARKER = "retained_artifact";
/**
 * Object reads for one history run concurrently, so one slow storage read
 * delays the history by its own latency instead of stalling every image
 * after it. Matches the model attachment projection's read concurrency.
 */
export const RETAINED_SCREENSHOT_READ_CONCURRENCY = 8;
/**
 * Pauses before reading a found image again after its body failed. A dropped
 * connection recovers within them; a replica that lost the image's data fails
 * every read, and the image is then treated as no longer retained.
 */
export const RETAINED_SCREENSHOT_INCOMPLETE_READ_RETRY_DELAYS_MS = [100, 400] as const;

export type TypedScreenshotToolOutput = {
  callId: string;
  toolOutputId: string;
  bytes: Uint8Array;
  mediaType: string;
};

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

export class ScreenshotValidationError extends Error {
  constructor(
    readonly reason: "invalid_content" | "oversized" | "unsupported",
    message: string,
  ) {
    super(message);
    this.name = "ScreenshotValidationError";
  }
}

export type RetainableSessionAudioMediaType = "audio/mpeg" | "audio/wav";

export type ValidatedSessionAudio = {
  bytes: Uint8Array;
  mediaType: RetainableSessionAudioMediaType;
  extension: "mp3" | "wav";
  sizeBytes: number;
  sha256: string;
};

/**
 * Validate a recording audio excerpt from its bytes: an MP3 stream (an ID3
 * tag or an MPEG audio frame header first) or a RIFF WAVE file.
 */
export function validateRetainableSessionAudio(input: {
  bytes: Uint8Array;
  declaredMediaType?: string;
}): ValidatedSessionAudio {
  const bytes = input.bytes;
  if (bytes.byteLength === 0) {
    throw new ScreenshotValidationError("invalid_content", "session audio is empty");
  }
  if (bytes.byteLength > RECORDING_EXCERPT_MAX_BYTES) {
    throw new ScreenshotValidationError(
      "oversized",
      `session audio exceeds ${RECORDING_EXCERPT_MAX_BYTES} bytes`,
    );
  }
  let identity: Pick<ValidatedSessionAudio, "mediaType" | "extension">;
  if (isMp3(bytes)) identity = { mediaType: "audio/mpeg", extension: "mp3" };
  else if (isWav(bytes)) identity = { mediaType: "audio/wav", extension: "wav" };
  else throw new ScreenshotValidationError("unsupported", "session audio format is unsupported");
  if (
    input.declaredMediaType &&
    canonicalMediaType(input.declaredMediaType) !== identity.mediaType
  ) {
    throw new ScreenshotValidationError(
      "invalid_content",
      "session audio MIME does not match its bytes",
    );
  }
  return {
    bytes,
    ...identity,
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function isMp3(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 3 && ascii(bytes, 0, 3) === "ID3") return true;
  return bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
}

function isWav(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE";
}

/** Read an intentional image directly at the tool execution boundary. */
export function typedScreenshotFromToolOutput(input: {
  callId: string;
  output: unknown;
}): TypedScreenshotToolOutput | null {
  const image = imageBytesFromSdkToolOutput(input.output);
  if (!image) return null;
  return {
    callId: input.callId,
    toolOutputId: input.callId,
    bytes: image.bytes,
    mediaType: image.mediaType,
  };
}

/**
 * Receipts for one tool result. A single receipt covers every inline image of
 * the result (the intentional screenshot tools). A list holds one entry per
 * inline image, in order; `null` keeps that image inline.
 */
export type RetainedImageReceipts =
  | RetainedArtifactMetadata
  | ReadonlyArray<RetainedArtifactMetadata | null>;

/**
 * Every inline image of a durable tool-result item, in the order compaction
 * visits them. An image that cannot be decoded for retention is `null`, so
 * receipts stay aligned with the images they replace.
 */
export function inlineImagesFromToolResultItem(
  item: Record<string, unknown>,
): Array<TypedScreenshotToolOutput | null> {
  const callId = historyCallId(item);
  if (!callId) return [];
  const result =
    item.output && typeof item.output === "object" && !Array.isArray(item.output)
      ? (item.output as Record<string, unknown>)
      : null;
  const entries = Array.isArray(item.output)
    ? item.output
    : result && Array.isArray(result.content)
      ? (result.content as unknown[])
      : [];
  const baseOutputId = typeof item.id === "string" && item.id.length > 0 ? item.id : callId;
  const images: Array<TypedScreenshotToolOutput | null> = [];
  for (const entry of entries) {
    if (!isInlineMediaContent(entry)) continue;
    if (!isInlineImageContent(entry)) {
      // Audio slots are retained only by the tool that made them; keep the
      // slot so receipts stay aligned.
      images.push(null);
      continue;
    }
    const record = entry as Record<string, unknown>;
    const decoded =
      record.type === "image"
        ? decodeInlineMcpImage(record.data, record.mimeType)
        : decodeInlineImageDataUrl(record.image);
    const index = images.length;
    images.push(
      decoded
        ? {
            callId,
            // The first image keeps the plain identity; later images of the
            // same result get their own deterministic artifact.
            toolOutputId: index === 0 ? baseOutputId : `${baseOutputId}:image:${index}`,
            bytes: decoded.bytes,
            mediaType: decoded.mediaType,
          }
        : null,
    );
  }
  return images;
}

/**
 * The timeline copy of a tool result whose images were retained: each retained
 * image becomes its receipt, so the app can load and show it. Images kept
 * inline are left for the ordinary media-preview normalization. Images are
 * matched by content hash, because the audit copy can hold images (for
 * example unsupported formats) that never reached the model history.
 */
export function retainedToolImagesEventOutput(
  output: unknown,
  receipts: ReadonlyArray<RetainedArtifactMetadata | null>,
): unknown {
  const bySha = new Map<string, RetainedArtifactMetadata>();
  for (const receipt of receipts) {
    if (receipt?.available) bySha.set(receipt.sha256, receipt);
  }
  if (bySha.size === 0) return output;
  const replace = (entries: unknown[]) =>
    entries.map((entry) => {
      const bytes = toolOutputImageEntryBytes(entry);
      if (!bytes) return entry;
      return bySha.get(createHash("sha256").update(bytes).digest("hex")) ?? entry;
    });
  if (Array.isArray(output)) return replace(output);
  if (output && typeof output === "object") {
    const record = output as Record<string, unknown>;
    if (Array.isArray(record.content)) return { ...record, content: replace(record.content) };
  }
  return output;
}

/** Bytes of an inline image or audio block in either the MCP or the SDK content shape. */
function toolOutputImageEntryBytes(entry: unknown): Uint8Array | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  if (record.type === "image")
    return decodeInlineMcpImage(record.data, record.mimeType)?.bytes ?? null;
  if (record.type === "audio") return decodeInlineMcpAudio(record.data, record.mimeType);
  if (record.type === "input_file") return decodeInlineAudioDataUrl(record.file)?.bytes ?? null;
  if (record.type !== "input_image") return null;
  return (
    imageBytesFromSdkImageSource(record.image ?? record.image_url ?? record.imageUrl)?.bytes ?? null
  );
}

/** Read the SDK's trusted typed image before event/history serialization. */
export function typedScreenshotFromSdkEvent(event: unknown): TypedScreenshotToolOutput | null {
  if (!event || typeof event !== "object") return null;
  const streamEvent = event as {
    type?: unknown;
    item?: {
      id?: unknown;
      type?: unknown;
      rawItem?: unknown;
      output?: unknown;
    };
  };
  if (streamEvent.type !== "run_item_stream_event") return null;
  const item = streamEvent.item;
  if (!item || item.type !== "tool_call_output_item") return null;
  const image = imageBytesFromSdkToolOutput(item.output);
  if (!image) return null;
  const raw =
    item.rawItem && typeof item.rawItem === "object" && !Array.isArray(item.rawItem)
      ? (item.rawItem as Record<string, unknown>)
      : {};
  // Live Agents SDK results can carry the call identity only on the run-item
  // wrapper; reconciled history later copies it into `rawItem`. Use the same
  // fallback as the canonical completed-call extractor so both paths agree.
  const callId = raw.callId ?? raw.call_id ?? item.id;
  if (typeof callId !== "string" || callId.length === 0) return null;
  const toolOutputId = raw.id ?? item.id ?? callId;
  if (typeof toolOutputId !== "string" || toolOutputId.length === 0) return null;
  return {
    callId,
    toolOutputId,
    bytes: image.bytes,
    mediaType: image.mediaType,
  };
}

/** Does this SDK result still contain inline bytes that persistence must replace? */
export function sdkEventContainsInlineImage(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const streamEvent = event as {
    type?: unknown;
    item?: { type?: unknown; output?: unknown };
  };
  return (
    streamEvent.type === "run_item_stream_event" &&
    streamEvent.item?.type === "tool_call_output_item" &&
    toolOutputContainsInlineImage(streamEvent.item.output)
  );
}

function imageBytesFromSdkToolOutput(
  output: unknown,
): { bytes: Uint8Array; mediaType: string } | null {
  if (typeof output === "string") return decodeInlineImageDataUrl(output);
  if (Array.isArray(output)) {
    for (const entry of output) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const decoded =
        record.type === "input_image"
          ? imageBytesFromSdkImageSource(record.image ?? record.image_url ?? record.imageUrl)
          : record.type === "image"
            ? decodeInlineMcpImage(record.data, record.mimeType)
            : null;
      if (decoded) return decoded;
    }
    return null;
  }
  if (!output || typeof output !== "object") return null;
  const outputRecord = output as Record<string, unknown>;
  if (Array.isArray(outputRecord.content)) {
    return imageBytesFromSdkToolOutput(outputRecord.content);
  }
  if (
    outputRecord.type !== "image" ||
    !outputRecord.image ||
    typeof outputRecord.image !== "object" ||
    Array.isArray(outputRecord.image)
  ) {
    return null;
  }
  return imageBytesFromSdkImageSource(outputRecord.image);
}

function imageBytesFromSdkImageSource(
  source: unknown,
): { bytes: Uint8Array; mediaType: string } | null {
  const direct = decodeInlineImageDataUrl(source);
  if (direct) return direct;
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const image = source as Record<string, unknown>;
  const fromUrl = decodeInlineImageDataUrl(image.url);
  if (fromUrl) return fromUrl;
  return image.data instanceof Uint8Array && typeof image.mediaType === "string"
    ? { bytes: image.data, mediaType: image.mediaType }
    : null;
}

function sdkImageSourceContainsInlineImage(source: unknown): boolean {
  if (typeof source === "string") return source.startsWith("data:image/");
  if (!source || typeof source !== "object" || Array.isArray(source)) return false;
  const image = source as Record<string, unknown>;
  return (
    (typeof image.url === "string" && image.url.startsWith("data:image/")) ||
    (image.data instanceof Uint8Array && typeof image.mediaType === "string")
  );
}

export function toolOutputContainsInlineImage(output: unknown): boolean {
  if (typeof output === "string") return output.startsWith("data:image/");
  if (Array.isArray(output)) {
    return output.some((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const record = entry as Record<string, unknown>;
      return (
        (record.type === "input_image" &&
          sdkImageSourceContainsInlineImage(record.image ?? record.image_url ?? record.imageUrl)) ||
        (record.type === "image" && isDeclaredInlineMcpImage(record))
      );
    });
  }
  if (!output || typeof output !== "object") return false;
  const record = output as Record<string, unknown>;
  if (Array.isArray(record.content)) return toolOutputContainsInlineImage(record.content);
  return (
    record.type === "image" &&
    (sdkImageSourceContainsInlineImage(record.image) || isDeclaredInlineMcpImage(record))
  );
}

/** Detect image-bearing MCP blocks even when decoding rejects oversized or malformed bytes. */
function isDeclaredInlineMcpImage(record: Record<string, unknown>): boolean {
  return (
    typeof record.data === "string" &&
    typeof record.mimeType === "string" &&
    record.mimeType.toLowerCase().startsWith("image/")
  );
}

function decodeInlineMcpImage(
  data: unknown,
  mimeType: unknown,
): { bytes: Uint8Array; mediaType: string } | null {
  if (
    typeof data !== "string" ||
    typeof mimeType !== "string" ||
    !["image/png", "image/jpeg", "image/webp"].includes(mimeType)
  ) {
    return null;
  }
  const maxEncodedLength = Math.ceil(COMPUTER_SCREENSHOT_MAX_BYTES / 3) * 4;
  if (
    data.length === 0 ||
    data.length > maxEncodedLength ||
    data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)
  ) {
    return null;
  }
  const bytes = new Uint8Array(Buffer.from(data, "base64"));
  return bytes.byteLength > 0 && bytes.byteLength <= COMPUTER_SCREENSHOT_MAX_BYTES
    ? { bytes, mediaType: mimeType }
    : null;
}

function decodeInlineImageDataUrl(value: unknown): { bytes: Uint8Array; mediaType: string } | null {
  if (typeof value !== "string") return null;
  const match = /^data:(image\/(?:png|jpeg|webp));base64,/u.exec(value);
  if (!match?.[1]) return null;
  const mediaType = match[1] as RetainableSessionImageMediaType;
  const encoded = value.slice(match[0].length);
  const maxEncodedLength = Math.ceil(COMPUTER_SCREENSHOT_MAX_BYTES / 3) * 4;
  if (
    encoded.length === 0 ||
    encoded.length > maxEncodedLength ||
    encoded.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
  ) {
    return null;
  }
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  const decodedLength = (encoded.length / 4) * 3 - padding;
  if (decodedLength <= 0 || decodedLength > COMPUTER_SCREENSHOT_MAX_BYTES) {
    return null;
  }
  const lastSextet = base64Sextet(encoded.charCodeAt(encoded.length - padding - 1));
  if (
    (padding === 2 && (lastSextet & 0x0f) !== 0) ||
    (padding === 1 && (lastSextet & 0x03) !== 0)
  ) {
    return null;
  }
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.byteLength !== decodedLength) return null;
  const bytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  return { bytes, mediaType };
}

const AUDIO_DATA_URL = /^data:(audio\/(?:mpeg|wav));base64,/u;

function decodeInlineMcpAudio(data: unknown, mimeType: unknown): Uint8Array | null {
  if (typeof data !== "string" || typeof mimeType !== "string") return null;
  if (!["audio/mpeg", "audio/wav"].includes(mimeType.toLowerCase())) return null;
  return decodeBoundedBase64(data, RECORDING_EXCERPT_MAX_BYTES);
}

/** An inline recording excerpt as the SDK carries it: `data:audio/...;base64,`. */
function decodeInlineAudioDataUrl(value: unknown): { bytes: Uint8Array; mediaType: string } | null {
  if (typeof value !== "string") return null;
  const match = AUDIO_DATA_URL.exec(value);
  if (!match?.[1]) return null;
  const bytes = decodeBoundedBase64(value.slice(match[0].length), RECORDING_EXCERPT_MAX_BYTES);
  return bytes ? { bytes, mediaType: match[1] } : null;
}

function decodeBoundedBase64(encoded: string, maxBytes: number): Uint8Array | null {
  if (
    encoded.length === 0 ||
    encoded.length > Math.ceil(maxBytes / 3) * 4 ||
    encoded.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)
  ) {
    return null;
  }
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.byteLength === 0 || decoded.byteLength > maxBytes) return null;
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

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

export function retainedScreenshotIdentity(input: {
  sessionId: string;
  turnId: string;
  attemptId: string;
  toolCallId: string;
  toolOutputId: string;
  kind?: RetainedSessionMediaKind | undefined;
}): { artifactId: string; settlementKey: string } {
  const settlementKey = createHash("sha256")
    .update(
      input.kind === "browser_screenshot"
        ? "opengeni:browser-screenshot:v1\0"
        : input.kind === "recording_audio"
          ? "opengeni:recording-audio:v1\0"
          : input.kind === "recording_frame"
            ? "opengeni:recording-frame:v1\0"
            : "opengeni:computer-screenshot:v1\0",
    )
    .update(input.sessionId)
    .update("\0")
    .update(input.turnId)
    .update("\0")
    .update(input.attemptId)
    .update("\0")
    .update(input.toolCallId)
    .update("\0")
    .update(input.toolOutputId)
    .digest("hex");
  const uuidBytes = new Uint8Array(Buffer.from(settlementKey.slice(0, 32), "hex"));
  uuidBytes[6] = (uuidBytes[6]! & 0x0f) | 0x80;
  uuidBytes[8] = (uuidBytes[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(uuidBytes).toString("hex");
  return {
    artifactId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    settlementKey,
  };
}

/** Deterministic fail-closed receipt installed before retention can perform I/O. */
export function unavailableRetainedSessionImage(input: {
  sessionId: string;
  turnId: string;
  attemptId: string;
  toolCallId: string;
  toolOutputId: string;
  reason: RetainedOutputUnavailableReason;
  kind?: RetainedSessionMediaKind | undefined;
}): RetainedArtifactMetadata {
  const identity = retainedScreenshotIdentity(input);
  return unavailable(identity.artifactId, input.reason);
}

export async function retainSessionScreenshot(input: {
  db: Database;
  objectStorage: ObjectStorage | null;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  output: TypedScreenshotToolOutput;
  /**
   * Screenshots are kept for a fixed time; recording excerpts
   * (`recording_audio`, `recording_frame`) are kept with their chat, or for
   * `retentionMs` when the workspace's audio retention sets one.
   */
  kind?: RetainedSessionMediaKind | undefined;
  now?: Date;
  retentionMs?: number;
  /** The workspace's retained-image limit; see `retainedImageWorkspaceQuotaBytes`. */
  workspaceQuotaBytes: number;
}): Promise<RetainedArtifactMetadata> {
  const identity = retainedScreenshotIdentity({
    sessionId: input.sessionId,
    turnId: input.turnId,
    attemptId: input.attemptId,
    toolCallId: input.output.callId,
    toolOutputId: input.output.toolOutputId,
    kind: input.kind,
  });
  let screenshot: (ValidatedSessionImage | ValidatedSessionAudio) & {
    width: number | null;
    height: number | null;
  };
  try {
    if (input.kind === "recording_audio") {
      screenshot = {
        ...validateRetainableSessionAudio({
          bytes: input.output.bytes,
          declaredMediaType: input.output.mediaType,
        }),
        width: null,
        height: null,
      };
    } else {
      screenshot = validateRetainableSessionImage({
        bytes: input.output.bytes,
        declaredMediaType: input.output.mediaType,
      });
      if (input.kind === "recording_frame" && screenshot.mediaType !== "image/jpeg") {
        throw new ScreenshotValidationError("unsupported", "recording frames are JPEG");
      }
    }
  } catch (error) {
    if (error instanceof ScreenshotValidationError) {
      return unavailable(identity.artifactId, error.reason);
    }
    throw error;
  }
  if (!input.objectStorage) return unavailable(identity.artifactId, "missing_storage");

  const now = input.now ?? new Date();
  // Recording excerpts stay until their chat is deleted (the session delete
  // detaches the row and the reaper removes its object), or until the
  // workspace's audio retention passes, which the reaper's expiry handles.
  const keptWithSession =
    input.kind !== undefined && retainedSessionMediaKeptWithSession(input.kind);
  const retentionExpiresAt = keptWithSession
    ? input.retentionMs === undefined
      ? null
      : new Date(now.getTime() + input.retentionMs)
    : new Date(now.getTime() + (input.retentionMs ?? COMPUTER_SCREENSHOT_RETENTION_MS));
  const objectName =
    input.kind === "browser_screenshot"
      ? "browser-screenshot"
      : input.kind === "recording_audio"
        ? "recording-audio"
        : input.kind === "recording_frame"
          ? "recording-frame"
          : "session-image";
  const objectKey = `workspaces/${input.workspaceId}/files/${identity.artifactId}/retained/${objectName}.${screenshot.extension}`;
  let prepared: RetainedScreenshotArtifact;
  try {
    prepared = (
      await prepareRetainedScreenshotArtifact(input.db, {
        artifactId: identity.artifactId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        attemptId: input.attemptId,
        settlementKey: identity.settlementKey,
        toolCallId: input.output.callId,
        toolOutputId: input.output.toolOutputId,
        mediaType: screenshot.mediaType,
        sizeBytes: screenshot.sizeBytes,
        sha256: screenshot.sha256,
        width: screenshot.width,
        height: screenshot.height,
        retentionExpiresAt,
        bucket: input.objectStorage.bucket,
        objectKey,
        ...(keptWithSession
          ? {
              filename: `${objectName}-${identity.artifactId}.${screenshot.extension}`,
              followsChatVisibility: true,
            }
          : {}),
        workspaceQuotaBytes: input.workspaceQuotaBytes,
      })
    ).artifact;
  } catch (error) {
    if (error instanceof RetainedScreenshotQuotaExceededError) {
      return unavailable(identity.artifactId, "quota_exceeded");
    }
    if (isSessionEventPersistenceError(error) || isDatabasePersistenceFailure(error)) {
      return unavailable(identity.artifactId, "pending");
    }
    throw error;
  }

  if (prepared.status === "ready") {
    return reference(prepared);
  }
  if (prepared.status !== "pending" && prepared.status !== "reconciling") {
    return unavailable(identity.artifactId, unavailableReasonForStatus(prepared.status));
  }

  try {
    await input.objectStorage.putObject({
      key: objectKey,
      contentType: screenshot.mediaType,
      body: screenshot.bytes,
      sha256: screenshot.sha256,
    });
  } catch (error) {
    await recordRetainedScreenshotArtifactError(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      artifactId: identity.artifactId,
      settlementKey: identity.settlementKey,
      error: errorMessage(error),
    }).catch(() => undefined);
    return unavailable(identity.artifactId, "storage_write_failed");
  }

  try {
    const settled = await settleRetainedScreenshotArtifactReady(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      artifactId: identity.artifactId,
      settlementKey: identity.settlementKey,
    });
    return reference(settled);
  } catch (error) {
    // PUT completed. If a concurrent cascade removed the deterministic intent,
    // compensate the now-unreferenced key. Otherwise leave the pending row for
    // exact retry/background reconciliation instead of deleting live truth.
    const stillReferenced = await getRetainedScreenshotArtifact(
      input.db,
      input.workspaceId,
      input.sessionId,
      identity.artifactId,
    ).catch(() => undefined);
    if (stillReferenced?.status === "ready") {
      return reference(stillReferenced);
    }
    if (
      stillReferenced === null ||
      stillReferenced?.status === "cleanup_queued" ||
      stillReferenced?.status === "cleanup_pending" ||
      stillReferenced?.status === "failed" ||
      stillReferenced?.status === "expired" ||
      stillReferenced?.status === "deleted"
    ) {
      await input.objectStorage.deleteObject(objectKey).catch(() => undefined);
    } else if (stillReferenced) {
      await recordRetainedScreenshotArtifactError(input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        artifactId: identity.artifactId,
        settlementKey: identity.settlementKey,
        error: errorMessage(error),
      }).catch(() => undefined);
    }
    return unavailable(identity.artifactId, "pending");
  }
}

/** Existing computer callers keep their stable entry point. */
export const retainComputerScreenshot = retainSessionScreenshot;

/** Replace only new screenshot bytes with a compact receipt before first persistence. */
export function compactRetainedScreenshotHistory(
  history: Array<Record<string, unknown>>,
  receiptsByCallId: ReadonlyMap<string, RetainedImageReceipts>,
): Array<Record<string, unknown>> {
  if (receiptsByCallId.size === 0) return history;
  return history.map((item) => {
    const callId = historyCallId(item);
    const receipt = callId ? receiptsByCallId.get(callId) : undefined;
    if (!receipt) return item;
    if (
      !isReceiptList(receipt) &&
      typeof item.output === "string" &&
      item.output.startsWith("data:image/")
    ) {
      return {
        ...item,
        output: { type: RETAINED_IMAGE_MARKER, artifact: receipt },
      };
    }
    if (
      item.output &&
      typeof item.output === "object" &&
      !Array.isArray(item.output) &&
      Array.isArray((item.output as Record<string, unknown>).content)
    ) {
      const result = item.output as Record<string, unknown>;
      const content = compactInlineImageContent(result.content as unknown[], receipt);
      return content.changed ? { ...item, output: { ...result, content: content.entries } } : item;
    }
    if (!Array.isArray(item.output)) return item;
    const output = compactInlineImageContent(item.output, receipt);
    return output.changed ? { ...item, output: output.entries } : item;
  });
}

function isReceiptList(
  receipts: RetainedImageReceipts,
): receipts is ReadonlyArray<RetainedArtifactMetadata | null> {
  return Array.isArray(receipts);
}

function compactInlineImageContent(
  entries: unknown[],
  receipts: RetainedImageReceipts,
): { entries: unknown[]; changed: boolean } {
  let changed = false;
  let slot = 0;
  const compacted = entries.map((entry) => {
    if (!isInlineMediaContent(entry)) return entry;
    const receipt = isReceiptList(receipts) ? receipts[slot] : receipts;
    slot += 1;
    if (!receipt) return entry;
    changed = true;
    const record = entry as Record<string, unknown>;
    if (isInlineAudioContent(record)) {
      // Audio rides as an input file; its bytes come back from the receipt.
      return {
        type: "input_file",
        file: { type: RETAINED_IMAGE_MARKER, artifact: receipt },
        ...(typeof record.filename === "string" ? { filename: record.filename } : {}),
      };
    }
    if (record.type === "image") {
      return {
        type: "input_image",
        image: { type: RETAINED_IMAGE_MARKER, artifact: receipt },
      };
    }
    return {
      ...record,
      image: { type: RETAINED_IMAGE_MARKER, artifact: receipt },
    };
  });
  return { entries: compacted, changed };
}

/** Collect durable screenshot receipts before their provider-only expansion. */
export function collectRetainedScreenshotReceipts(
  history: ReadonlyArray<Record<string, unknown>>,
  target: Map<string, RetainedImageReceipts> = new Map(),
): Map<string, RetainedImageReceipts> {
  for (const item of history) {
    const callId = historyCallId(item);
    if (!callId) continue;
    const direct = retainedReceiptFromDirectOutput(item.output);
    if (direct) {
      target.set(callId, direct);
      continue;
    }
    const outputEntries = Array.isArray(item.output)
      ? item.output
      : item.output &&
          typeof item.output === "object" &&
          !Array.isArray(item.output) &&
          Array.isArray((item.output as Record<string, unknown>).content)
        ? ((item.output as Record<string, unknown>).content as unknown[])
        : null;
    if (!outputEntries) continue;
    // One receipt per image slot: a retained marker or an image kept inline.
    const slots: Array<RetainedArtifactMetadata | null> = [];
    for (const entry of outputEntries) {
      const receipt = retainedReceiptFromImageContent(entry);
      if (receipt) slots.push(receipt);
      else if (isInlineMediaContent(entry)) slots.push(null);
    }
    const retained = slots.filter((slot): slot is RetainedArtifactMetadata => slot !== null);
    if (retained.length === 0) continue;
    // A result whose images all share one receipt (the screenshot tools) keeps
    // the single-receipt form; anything else is matched image by image.
    target.set(
      callId,
      retained.length === slots.length &&
        retained.every((receipt) => receipt.artifactId === retained[0]!.artifactId)
        ? retained[0]!
        : slots,
    );
  }
  return target;
}

/**
 * Compact every protocol-item copy inside an SDK RunState before persistence.
 * The traversal intentionally mirrors the repository's existing serialized
 * RunState sanitizers. A parse failure or no-op returns the original string.
 */
export function compactRetainedScreenshotRunState(
  serialized: string,
  receiptsByCallId: ReadonlyMap<string, RetainedImageReceipts>,
): string {
  if (receiptsByCallId.size === 0) return serialized;
  const parsed = parseSerializedRunState(serialized);
  if (!parsed) return serialized;
  let changed = false;
  visitSerializedRunStateItemArrays(parsed, (items) => {
    const compacted = compactRetainedScreenshotHistory(items, receiptsByCallId);
    if (compacted !== items && compacted.some((item, index) => item !== items[index])) {
      items.splice(0, items.length, ...compacted);
      changed = true;
    }
  });
  return changed ? JSON.stringify(parsed) : serialized;
}

export function collectRetainedScreenshotRunStateReceipts(
  serialized: string,
  target: Map<string, RetainedImageReceipts> = new Map(),
): Map<string, RetainedImageReceipts> {
  const parsed = parseSerializedRunState(serialized);
  if (!parsed) return target;
  visitSerializedRunStateItemArrays(parsed, (items) => {
    collectRetainedScreenshotReceipts(items, target);
  });
  return target;
}

/** Tool-result images a model history always keeps inline: the newest few. */
export const HISTORY_IMAGES_KEPT = 3;
/**
 * Older images are replaced in batches of this many, so the history prefix the
 * provider has cached changes once per batch rather than at every new image.
 * Each batch change makes the provider re-read everything after the first newly
 * omitted image once, so a larger batch spreads that cost over more images.
 */
export const HISTORY_IMAGE_OMISSION_BATCH = 5;
/**
 * Most older tool-result images a history keeps inline while turns follow each
 * other closely. Past it the omission catches up even though the cached prefix
 * is still warm, so a long run of quick turns cannot grow without bound.
 */
export const HISTORY_IMAGES_INLINE_MAX = 20;

/** How many of `total` tool-result images, oldest first, a history omits. */
export function historyImagesToOmit(
  total: number,
  kept: number = HISTORY_IMAGES_KEPT,
  batch: number = HISTORY_IMAGE_OMISSION_BATCH,
): number {
  const keep = Math.max(0, Math.floor(kept));
  const step = Math.max(1, Math.floor(batch));
  if (total <= keep) return 0;
  return Math.floor((total - keep) / step) * step;
}

const isOmittableHistoryItem = (item: Record<string, unknown>) =>
  item.type !== "computer_call_result" && item.type !== "computer_call_output";
const isDirectHistoryImage = (output: unknown) =>
  isRetainedImageMarker(output) || (typeof output === "string" && output.startsWith("data:image/"));
const isHistoryEntryImage = (entry: unknown) =>
  isRetainedImageMarker(historyEntryImage(entry)) || isInlineImageContent(entry);

/** Tool-result images in one history item that {@link omitOlderHistoryImages} can omit. */
export function countOmittableHistoryImages(item: Record<string, unknown>): number {
  if (!isOmittableHistoryItem(item)) return 0;
  if (isDirectHistoryImage(item.output)) return 1;
  let count = 0;
  for (const entry of historyOutputEntries(item) ?? []) if (isHistoryEntryImage(entry)) count += 1;
  return count;
}

export type HistoryImageRow = {
  turnId: string | null;
  createdAt?: Date | null;
  item: Record<string, unknown>;
};

/**
 * How many of the oldest tool-result images a turn's model history omits,
 * decided from the stored rows so every request of every later turn
 * reproduces the same answer.
 *
 * Omitting another batch rewrites the history from the first newly omitted
 * image, so the provider re-reads everything after it. Doing that at the
 * start of a turn that follows the previous one closely throws away a warm
 * cache, so the omission only grows at a turn that starts after the cache may
 * have expired (PROMPT_CACHE_IDLE_GAP_MS since the previous row), or once more
 * than HISTORY_IMAGES_INLINE_MAX images would stay inline. Rows without a
 * timestamp never start a cold turn. A message added to a running turn
 * (`add_or_send`) is stored under its own turn inside that turn's rows; it
 * starts no turn, so the running turn's later requests keep their prefix:
 * nothing after `activeTurnId`'s first row starts one, and later a turn
 * whose first row sits inside an earlier turn's rows starts none either.
 */
export function historyImagesToOmitForTurn(
  rows: readonly HistoryImageRow[],
  idleGapMs: number = PROMPT_CACHE_IDLE_GAP_MS,
  activeTurnId?: string | null,
): number {
  // A turn starts when its earliest row was written: rows stored later in the
  // turn may sit before its first message.
  const turnStart = new Map<string, number>();
  const lastIndex = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    if (row.turnId) lastIndex.set(row.turnId, index);
    const at = row.createdAt?.getTime();
    if (!row.turnId || at === undefined || !Number.isFinite(at)) continue;
    const known = turnStart.get(row.turnId);
    if (known === undefined || at < known) turnStart.set(row.turnId, at);
  }
  const seen = new Set<string>();
  let omit = 0;
  let images = 0;
  let lastAt: number | undefined;
  // The last row index of every turn seen so far: a new turn whose first row
  // sits before it is nested inside a turn that is still going.
  let openUntil = -1;
  const activeStart = activeTurnId ? rows.findIndex((row) => row.turnId === activeTurnId) : -1;
  for (const [index, row] of rows.entries()) {
    if (row.turnId && !seen.has(row.turnId)) {
      seen.add(row.turnId);
      if (index > openUntil && (activeStart === -1 || index <= activeStart)) {
        const start = turnStart.get(row.turnId);
        if (start !== undefined && lastAt !== undefined && start - lastAt >= idleGapMs) {
          omit = Math.max(omit, historyImagesToOmit(images));
        }
        if (images - omit > HISTORY_IMAGES_INLINE_MAX) omit = historyImagesToOmit(images);
      }
      openUntil = Math.max(openUntil, lastIndex.get(row.turnId) ?? index);
    }
    images += countOmittableHistoryImages(row.item);
    const at = row.createdAt?.getTime();
    if (at !== undefined && Number.isFinite(at) && (lastAt === undefined || at > lastAt)) {
      lastAt = at;
    }
  }
  return Math.min(omit, images);
}

/**
 * The model's copy of a history with older tool-result images replaced by a
 * short note saying how to see them again. `omit` is how many of the oldest
 * images go (see {@link historyImagesToOmitForTurn}), never leaving fewer than
 * `kept`; without it the history keeps between `kept` and `kept + batch - 1`
 * of its newest images and omits the rest in whole batches. Prepared once at
 * the start of each turn attempt, so every model call of a turn sees the same
 * prefix, and the omitted set only grows, which keeps the provider's prompt
 * cache valid between omission batches. Retained markers and inline images are
 * both counted; user attachments and native `computer_call_result`
 * screenshots are not touched (Opengeni's own browser and computer tool
 * screenshots are function results and are omitted like any other). Stored
 * history is never rewritten; omitted images are not read from storage.
 */
export function omitOlderHistoryImages(
  history: Array<Record<string, unknown>>,
  options: { omit?: number | undefined; kept?: number; batch?: number } = {},
): Array<Record<string, unknown>> {
  const kept = options.kept ?? HISTORY_IMAGES_KEPT;
  const isOmittable = isOmittableHistoryItem;
  const directImage = isDirectHistoryImage;
  const entryImage = isHistoryEntryImage;
  let total = 0;
  for (const item of history) total += countOmittableHistoryImages(item);
  let remaining =
    options.omit === undefined
      ? historyImagesToOmit(total, kept, options.batch ?? HISTORY_IMAGE_OMISSION_BATCH)
      : Math.min(Math.max(0, Math.floor(options.omit)), Math.max(0, total - Math.max(0, kept)));
  if (!(remaining > 0)) return history;
  const calls = new Map<string, { name: string; args: unknown }>();
  const parseArgs = (args: unknown) => {
    if (typeof args !== "string") return args;
    try {
      return JSON.parse(args) as unknown;
    } catch {
      return null;
    }
  };
  for (const item of history) {
    const callId = historyCallId(item);
    if (callId && item.type === "function_call" && typeof item.name === "string") {
      calls.set(callId, { name: item.name, args: parseArgs(item.arguments) });
    }
  }
  const note = (callId: string | null) =>
    omittedHistoryImageNote(callId ? calls.get(callId) : undefined);
  return history.map((item) => {
    if (remaining === 0 || !isOmittable(item)) return item;
    const callId = historyCallId(item);
    if (directImage(item.output)) {
      remaining -= 1;
      return { ...item, output: note(callId) };
    }
    const entries = historyOutputEntries(item);
    if (!entries) return item;
    let changed = false;
    // One note per result: the first omitted image becomes the note and any
    // further omitted image of the same result is dropped.
    const output = entries.flatMap((entry) => {
      if (remaining === 0 || !entryImage(entry)) return [entry];
      remaining -= 1;
      if (changed) return [];
      changed = true;
      return [{ type: "input_text", text: note(callId) }];
    });
    if (!changed) return item;
    return {
      ...item,
      output: Array.isArray(item.output)
        ? output
        : { ...(item.output as Record<string, unknown>), content: output },
    };
  });
}

const OMITTED_IMAGE_PREFIX = "[An earlier image was omitted from the conversation to save context.";
// Other tools may act (click, type, open) as well as capture, so the note
// never suggests repeating the call.
const OMITTED_IMAGE_NOTE = `${OMITTED_IMAGE_PREFIX} If you need the current state, take a fresh screenshot or observation instead of repeating an action.]`;

function omittedHistoryImageNote(call: { name: string; args: unknown } | undefined): string {
  if (!call) return OMITTED_IMAGE_NOTE;
  const path =
    call.args && typeof call.args === "object" && !Array.isArray(call.args)
      ? (call.args as Record<string, unknown>).path
      : undefined;
  const recordingArgs = recordingFramesCallArguments(call);
  if (recordingArgs !== null) {
    const args = JSON.stringify(recordingArgs);
    if (args.length <= 1024) {
      return `${OMITTED_IMAGE_PREFIX} To see these frames again, call ${RECORDING_FRAMES_TOOL_NAME} with ${args}.]`;
    }
  }
  if (
    call.name === "view_image" &&
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 1024
  ) {
    return `${OMITTED_IMAGE_PREFIX} To see it again, call view_image with path ${JSON.stringify(path)}; it shows the file as it is now.]`;
  }
  return OMITTED_IMAGE_NOTE;
}

/** The arguments of a `recording_frames` call, made directly or through `tool_invoke`. */
function recordingFramesCallArguments(call: { name: string; args: unknown }): unknown {
  if (call.name === RECORDING_FRAMES_TOOL_NAME) return call.args ?? null;
  if (call.name !== "tool_invoke") return null;
  const args = call.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  return record.name === RECORDING_FRAMES_TOOL_NAME ? (record.arguments ?? null) : null;
}

/**
 * Materialize canonical receipts to the exact SDK input_image data URL shape.
 * Missing/deleted/expired/corrupt bytes fail closed; no item is omitted,
 * reordered, rewritten in storage, or converted to text.
 */
export async function materializeRetainedScreenshotHistory(input: {
  db: Database;
  objectStorage: ObjectStorage | null;
  workspaceId: string;
  sessionId: string;
  history: Array<Record<string, unknown>>;
  now?: Date;
  /**
   * Whether this request's model and route take audio input. Without it a
   * retained audio excerpt projects as a short text receipt. `v2` keeps
   * the old projection for files from before subscription audio support.
   */
  audioInput?: boolean | "v2";
}): Promise<Array<Record<string, unknown>>> {
  return await materializeRetainedScreenshotHistoryWithCache(input, new Map());
}

/**
 * One retained image's stored bytes, or null when they are gone: missing after
 * the visibility wait, or found but never delivered intact on any read.
 */
async function readRetainedImageObject(
  storage: ObjectStorage,
  objectKey: string,
  artifactId: string,
): Promise<{ bytes: Uint8Array } | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await retryWhileMissing(async () => storage.getObjectBytes(objectKey));
    } catch (error) {
      if (!(error instanceof ObjectBodyIncompleteError)) {
        // Waits out an unreachable store; fails at once when storage refuses.
        throw retainedAttachmentReadError([artifactId], error);
      }
      const delayMs = RETAINED_SCREENSHOT_INCOMPLETE_READ_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) return null;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function materializeRetainedScreenshotHistoryWithCache(
  input: {
    db: Database;
    objectStorage: ObjectStorage | null;
    workspaceId: string;
    sessionId: string;
    history: Array<Record<string, unknown>>;
    now?: Date;
    audioInput?: boolean | "v2";
  },
  // A null entry records an image whose pixels this requester cannot receive:
  // file authority withholds it, or it is no longer retained.
  cache: Map<string, string | null>,
): Promise<Array<Record<string, unknown>>> {
  const now = input.now ?? new Date();
  // An image that is not retained (never stored, expired, deleted, missing or
  // invalid) projects as the same neutral receipt as a withheld image. The
  // turn that captured it already saw its pixels; failing every later turn of
  // the session because the bytes are gone would leave it permanently stuck.
  // That includes an object the store still lists but whose bytes never arrive
  // intact on repeated reads (its data was lost). Transient database or
  // storage errors still throw so the turn retries; a storage error throws as
  // a retained-attachment error (see retainedAttachmentReadError), so it is
  // not mistaken for the model provider failing.
  const unretained = (artifactId: string) => {
    cache.set(artifactId, null);
    return null;
  };
  type MarkerReceipt = RetainedArtifactMetadata | "unrecoverable" | null;
  const resolveReceiptForMarker = async (
    marker: unknown,
    callId: string | null,
  ): Promise<MarkerReceipt> => {
    if (!isRetainedImageMarker(marker)) return null;
    const receipt = retainedReceipt(marker.artifact);
    if (receipt) return receipt;
    // Older canonical history could truncate the artifact UUID and reason as
    // ordinary text. Recover only from this exact session and an unambiguous
    // tool call; otherwise project a neutral receipt without any image.
    if (!callId) return "unrecoverable";
    const artifact = await getRetainedScreenshotArtifactForToolCall(
      input.db,
      input.workspaceId,
      input.sessionId,
      callId,
    );
    if (artifact) return reference(artifact);
    // The exact screenshot may exist with its file withheld from this requester.
    // Carry only its id; dataUrlForReceipt re-applies the withheld lifecycle checks.
    const withheldId = await getWithheldRetainedScreenshotArtifactIdForToolCall(
      input.db,
      input.workspaceId,
      input.sessionId,
      callId,
    );
    if (!withheldId) return "unrecoverable";
    return unavailable(withheldId, "pending");
  };
  // The prefetch walk and the projection walk see the same marker objects;
  // resolve each once so legacy tool-call lookups are not repeated.
  const receiptsByMarker = new WeakMap<object, Promise<MarkerReceipt>>();
  const receiptForMarker = (marker: unknown, callId: string | null): Promise<MarkerReceipt> => {
    if (!isRetainedImageMarker(marker)) return Promise.resolve(null);
    let receipt = receiptsByMarker.get(marker);
    if (!receipt) {
      receipt = resolveReceiptForMarker(marker, callId);
      receiptsByMarker.set(marker, receipt);
    }
    return receipt;
  };
  /**
   * The retained row for an uncached image, or null after caching it as not
   * receivable. A row the caller already loaded for this session is reused.
   */
  const retainedArtifactForReceipt = async (
    receipt: RetainedArtifactMetadata,
    loaded?: RetainedScreenshotArtifact,
  ): Promise<RetainedScreenshotArtifact | null> => {
    if (!input.objectStorage) return unretained(receipt.artifactId);
    const artifact =
      loaded ??
      (await getRetainedScreenshotArtifact(
        input.db,
        input.workspaceId,
        input.sessionId,
        receipt.artifactId,
      ));
    // No readable row: never retained, already reaped, or, in a shared
    // session, another participant's private image whose file is hidden
    // from this requester. All become the same neutral receipt: no bytes,
    // no fetch hint, and no new access.
    if (!artifact) return unretained(receipt.artifactId);
    if (
      artifact.status !== "ready" ||
      (artifact.retentionExpiresAt !== null &&
        artifact.retentionExpiresAt.getTime() <= now.getTime())
    ) {
      return unretained(receipt.artifactId);
    }
    return artifact;
  };
  /** Read, verify and cache one retained image's pixels (or audio excerpt) as a data URL. */
  const dataUrlForArtifact = async (
    receipt: RetainedArtifactMetadata,
    artifact: RetainedScreenshotArtifact,
  ): Promise<string | null> => {
    const object = await readRetainedImageObject(
      input.objectStorage!,
      artifact.file.objectKey,
      receipt.artifactId,
    );
    if (!object) return unretained(receipt.artifactId);
    const bytes = object.bytes;
    let validated: {
      bytes: Uint8Array;
      mediaType: string;
      sizeBytes: number;
      sha256: string;
      width: number | null;
      height: number | null;
    };
    try {
      validated =
        retainedSessionMediaKindFromObjectKey(artifact.file.objectKey) === "recording_audio"
          ? {
              ...validateRetainableSessionAudio({ bytes, declaredMediaType: artifact.mediaType }),
              width: null,
              height: null,
            }
          : validateRetainableSessionImage({
              bytes,
              declaredMediaType: artifact.mediaType,
            });
    } catch (error) {
      if (error instanceof ScreenshotValidationError) {
        return unretained(receipt.artifactId);
      }
      throw error;
    }
    if (
      validated.sizeBytes !== artifact.sizeBytes ||
      validated.sha256 !== artifact.sha256 ||
      validated.width !== artifact.width ||
      validated.height !== artifact.height ||
      (receipt.available &&
        (receipt.sha256 !== artifact.sha256 || receipt.originalBytes !== artifact.sizeBytes))
    ) {
      return unretained(receipt.artifactId);
    }
    const dataUrl = `data:${validated.mediaType};base64,${Buffer.from(validated.bytes).toString("base64")}`;
    cache.set(receipt.artifactId, dataUrl);
    return dataUrl;
  };
  /** The image as a data URL, or null when this requester cannot receive its pixels. */
  const dataUrlForReceipt = async (receipt: RetainedArtifactMetadata): Promise<string | null> => {
    const cached = cache.get(receipt.artifactId);
    if (cached !== undefined) return cached;
    const artifact = await retainedArtifactForReceipt(receipt);
    return artifact ? await dataUrlForArtifact(receipt, artifact) : null;
  };
  const withheldReceiptText = (receipt: RetainedArtifactMetadata) =>
    requesterUnavailableReceiptText(`Image: retained artifactId=${receipt.artifactId}`, "image");
  const withheldAudioText = (receipt: RetainedArtifactMetadata) =>
    requesterUnavailableReceiptText(`Audio: retained artifactId=${receipt.artifactId}`, "audio");
  const unheardAudioText = (receipt: RetainedArtifactMetadata) =>
    `[Audio excerpt ${receipt.artifactId}: this model cannot take audio input here, so it is not included.]`;
  // A recording excerpt this chat once received whose bytes are gone: its
  // stored expiry passed, the reaper expired it under a shorter workspace
  // setting, the workspace's storage quota evicted it, its bytes failed their
  // integrity check, or it was deleted. The text names no reason, so it is
  // true in each case. Excerpts follow their chat's visibility, so a reader
  // of this history was never withheld one; losing it is final. Every request
  // from then on projects this same text, so the item changes once and never
  // comes back. The receipt is in this history already, so saying so reveals
  // nothing new.
  const expiredExcerptText = (receipt: RetainedArtifactMetadata): string | null => {
    if (!receipt.available) return null;
    if (receipt.kind !== "recording_audio" && receipt.kind !== "recording_frame") return null;
    const noun = receipt.kind === "recording_audio" ? "Audio excerpt" : "Frame";
    return `[${noun} ${receipt.artifactId} is no longer kept. If its recording is still kept, fetch that stretch from it again.]`;
  };
  const unrecoverableReceiptText = requesterUnavailableReceiptText("Image: retained", "image");
  const hearsAudio = (entry: unknown) => {
    if (input.audioInput !== "v2") return input.audioInput === true;
    const filename = (entry as Record<string, unknown>).filename;
    return (
      filename === RECORDING_AUDIO_V2_FILENAMES["audio/mpeg"] ||
      filename === RECORDING_AUDIO_V2_FILENAMES["audio/wav"]
    );
  };
  const materializeEntry = async (entry: unknown, callId: string | null): Promise<unknown> => {
    // An excerpt that couldn't be retained stayed inline. Before the
    // upgrade the file projection replaced it with this exact note.
    if (input.audioInput === "v2" && isInlineAudioFile(entry) && !hearsAudio(entry))
      return { type: "input_text", text: MODEL_FILE_OMITTED_TEXT };
    if (isRetainedAudioEntry(entry)) {
      const receipt = await receiptForMarker(historyEntryFile(entry), callId);
      if (!receipt) return entry;
      if (receipt === "unrecoverable") {
        return {
          type: "input_text",
          text: requesterUnavailableReceiptText("Audio: retained", "audio"),
        };
      }
      if (!hearsAudio(entry)) return { type: "input_text", text: unheardAudioText(receipt) };
      const dataUrl = await dataUrlForReceipt(receipt);
      if (dataUrl !== null) return { ...(entry as Record<string, unknown>), file: dataUrl };
      return {
        type: "input_text",
        text: expiredExcerptText(receipt) ?? withheldAudioText(receipt),
      };
    }
    const receipt = await receiptForMarker(historyEntryImage(entry), callId);
    if (!receipt) return entry;
    if (receipt === "unrecoverable") return { type: "input_text", text: unrecoverableReceiptText };
    const dataUrl = await dataUrlForReceipt(receipt);
    if (dataUrl !== null) return { ...(entry as Record<string, unknown>), image: dataUrl };
    return {
      type: "input_text",
      text: expiredExcerptText(receipt) ?? withheldReceiptText(receipt),
    };
  };

  // Prefetch every image this history needs. The first receipt for an
  // artifact decides its cache entry, exactly as projection would. This
  // session's rows load in one query; only images it did not find (a fork's
  // inherited ones, or reaped ones) take the per-image lookup, sequentially.
  // Object reads then run concurrently.
  const firstReceiptByArtifact = new Map<string, RetainedArtifactMetadata>();
  const noteReceipt = (receipt: MarkerReceipt) => {
    if (!receipt || receipt === "unrecoverable") return;
    if (cache.has(receipt.artifactId) || firstReceiptByArtifact.has(receipt.artifactId)) return;
    firstReceiptByArtifact.set(receipt.artifactId, receipt);
  };
  for (const item of input.history) {
    const callId = historyCallId(item);
    const directReceipt = await receiptForMarker(item.output, callId);
    if (directReceipt) {
      noteReceipt(directReceipt);
      continue;
    }
    for (const entry of historyOutputEntries(item) ?? []) {
      if (isRetainedAudioEntry(entry)) {
        if (hearsAudio(entry)) noteReceipt(await receiptForMarker(historyEntryFile(entry), callId));
        continue;
      }
      noteReceipt(await receiptForMarker(historyEntryImage(entry), callId));
    }
  }
  const sessionRows =
    input.objectStorage && firstReceiptByArtifact.size > 0
      ? await getSessionRetainedScreenshotArtifacts(input.db, input.workspaceId, input.sessionId, [
          ...firstReceiptByArtifact.keys(),
        ])
      : new Map<string, RetainedScreenshotArtifact>();
  const reads: Array<{ receipt: RetainedArtifactMetadata; artifact: RetainedScreenshotArtifact }> =
    [];
  for (const receipt of firstReceiptByArtifact.values()) {
    const artifact = await retainedArtifactForReceipt(receipt, sessionRows.get(receipt.artifactId));
    if (artifact) reads.push({ receipt, artifact });
  }
  await forEachConcurrently(reads, RETAINED_SCREENSHOT_READ_CONCURRENCY, async (read) => {
    await dataUrlForArtifact(read.receipt, read.artifact);
  });

  const materialized: Array<Record<string, unknown>> = [];
  for (const item of input.history) {
    const callId = historyCallId(item);
    const directReceipt = await receiptForMarker(item.output, callId);
    if (directReceipt === "unrecoverable") {
      materialized.push({ ...item, output: unrecoverableReceiptText });
      continue;
    }
    if (directReceipt) {
      const dataUrl = await dataUrlForReceipt(directReceipt);
      materialized.push({
        ...item,
        output: dataUrl ?? withheldReceiptText(directReceipt),
      });
      continue;
    }
    const resultOutput =
      item.output && typeof item.output === "object" && !Array.isArray(item.output)
        ? (item.output as Record<string, unknown>)
        : null;
    const outputEntries = historyOutputEntries(item);
    if (!outputEntries) {
      materialized.push(item);
      continue;
    }
    let changed = false;
    const output: unknown[] = [];
    for (const entry of outputEntries) {
      const next = await materializeEntry(entry, callId);
      changed ||= next !== entry;
      output.push(next);
    }
    materialized.push(
      changed
        ? {
            ...item,
            output: resultOutput ? { ...resultOutput, content: output } : output,
          }
        : item,
    );
  }
  return materialized;
}

function parseSerializedRunState(serialized: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(serialized);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function visitSerializedRunStateItemArrays(
  root: Record<string, unknown>,
  visitor: (items: Array<Record<string, unknown>>) => void,
): void {
  const originalInput = root.originalInput;
  if (Array.isArray(originalInput)) {
    visitor(originalInput as Array<Record<string, unknown>>);
  }
  if (Array.isArray(root.generatedItems)) {
    for (const wrapper of root.generatedItems) {
      if (!wrapper || typeof wrapper !== "object" || Array.isArray(wrapper)) continue;
      const record = wrapper as Record<string, unknown>;
      const rawItem = record.rawItem;
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const items = [rawItem as Record<string, unknown>];
      visitor(items);
      if (items[0] !== rawItem) record.rawItem = items[0];
    }
  }
  if (Array.isArray(root.modelResponses)) {
    for (const response of root.modelResponses) {
      if (!response || typeof response !== "object" || Array.isArray(response)) continue;
      const output = (response as Record<string, unknown>).output;
      if (Array.isArray(output)) visitor(output as Array<Record<string, unknown>>);
    }
  }
  const lastModelResponse = root.lastModelResponse;
  if (
    lastModelResponse &&
    typeof lastModelResponse === "object" &&
    !Array.isArray(lastModelResponse)
  ) {
    const output = (lastModelResponse as Record<string, unknown>).output;
    if (Array.isArray(output)) visitor(output as Array<Record<string, unknown>>);
  }
}

function reference(artifact: RetainedScreenshotArtifact): RetainedArtifactReference {
  if (!artifact.sessionId) {
    throw new Error(`Ready retained screenshot is detached: ${artifact.artifactId}`);
  }
  const kind = retainedSessionMediaKindFromObjectKey(artifact.file.objectKey);
  if (!kind) throw new Error(`Ready retained screenshot has unknown key: ${artifact.artifactId}`);
  if (kind === "recording_audio" || kind === "recording_frame") {
    const excerpt = retainedRecordingExcerptReferenceFromFile({
      ...artifact.file,
      sessionId: artifact.sessionId,
      kind,
      dimensions:
        kind === "recording_frame" && artifact.width !== null && artifact.height !== null
          ? { width: artifact.width, height: artifact.height }
          : null,
      expiresAt: artifact.retentionExpiresAt?.toISOString() ?? null,
    });
    if (!excerpt) {
      throw new Error(`Ready recording excerpt receipt is invalid: ${artifact.artifactId}`);
    }
    return excerpt;
  }
  if (artifact.width === null || artifact.height === null || !artifact.retentionExpiresAt) {
    throw new Error(`Ready retained screenshot lacks its metadata: ${artifact.artifactId}`);
  }
  const value = retainedScreenshotReferenceFromFile({
    ...artifact.file,
    sessionId: artifact.sessionId,
    width: artifact.width,
    height: artifact.height,
    expiresAt: artifact.retentionExpiresAt.toISOString(),
    kind,
  });
  if (!value)
    throw new Error(`Ready retained screenshot receipt is invalid: ${artifact.artifactId}`);
  return value;
}

function unavailable(
  artifactId: string,
  reason: RetainedOutputUnavailableReason,
): RetainedArtifactMetadata {
  return RetainedArtifactMetadataSchema.parse({
    available: false,
    artifactId,
    reason,
  });
}

function unavailableReasonForStatus(
  status: RetainedScreenshotArtifact["status"],
): RetainedOutputUnavailableReason {
  switch (status) {
    case "pending":
    case "reconciling":
      return "pending";
    case "cleanup_queued":
    case "cleanup_pending":
      return "failed";
    case "failed":
    case "expired":
    case "deleted":
      return status;
    case "ready":
      return "missing_storage";
  }
}

function retainedReceiptFromImageContent(entry: unknown): RetainedArtifactMetadata | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  const image = record.type === "input_file" ? record.file : record.image;
  if (!image || typeof image !== "object" || Array.isArray(image)) return null;
  const marker = image as Record<string, unknown>;
  if (marker.type !== RETAINED_IMAGE_MARKER) return null;
  return retainedReceipt(marker.artifact);
}

function isRetainedImageMarker(value: unknown): value is {
  type: "retained_artifact";
  artifact: unknown;
} {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).type === RETAINED_IMAGE_MARKER,
  );
}

function retainedReceiptFromDirectOutput(output: unknown): RetainedArtifactMetadata | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const marker = output as Record<string, unknown>;
  if (marker.type !== RETAINED_IMAGE_MARKER) return null;
  return retainedReceipt(marker.artifact);
}

function retainedReceipt(value: unknown): RetainedArtifactMetadata | null {
  const parsed = RetainedArtifactMetadataSchema.safeParse(value);
  if (!parsed.success) return null;
  return parsed.data.available &&
    parsed.data.kind !== "computer_screenshot" &&
    parsed.data.kind !== "browser_screenshot" &&
    parsed.data.kind !== "recording_audio" &&
    parsed.data.kind !== "recording_frame"
    ? null
    : parsed.data;
}

/** An inline image or recording audio excerpt: the slots a tool result's receipts cover. */
function isInlineMediaContent(entry: unknown): boolean {
  return isInlineImageContent(entry) || isInlineAudioContent(entry);
}

function isInlineAudioFile(entry: unknown): boolean {
  const file = historyEntryFile(entry);
  return (
    typeof file === "string" &&
    file.startsWith("data:audio/") &&
    (entry as Record<string, unknown>).type === "input_file"
  );
}

/** An inline audio excerpt, as an SDK file or as an MCP audio block. */
function isInlineAudioContent(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  return (
    isInlineAudioFile(record) ||
    (record.type === "audio" &&
      typeof record.data === "string" &&
      typeof record.mimeType === "string" &&
      record.mimeType.toLowerCase().startsWith("audio/"))
  );
}

/** A compacted audio excerpt: an input file whose bytes are a retained receipt. */
function isRetainedAudioEntry(entry: unknown): boolean {
  return (
    Boolean(entry && typeof entry === "object" && !Array.isArray(entry)) &&
    (entry as Record<string, unknown>).type === "input_file" &&
    isRetainedImageMarker((entry as Record<string, unknown>).file)
  );
}

function historyEntryFile(entry: unknown): unknown {
  return entry && typeof entry === "object" && !Array.isArray(entry)
    ? (entry as Record<string, unknown>).file
    : null;
}

function isInlineImageContent(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  return (
    (record.type === "input_image" &&
      typeof record.image === "string" &&
      record.image.startsWith("data:image/")) ||
    (record.type === "image" && isDeclaredInlineMcpImage(record))
  );
}

function historyCallId(item: Record<string, unknown>): string | null {
  const value = item.callId ?? item.call_id;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A tool result's content entries: a bare array output or an output object's content. */
function historyOutputEntries(item: Record<string, unknown>): unknown[] | null {
  if (Array.isArray(item.output)) return item.output;
  const output = item.output;
  if (!output || typeof output !== "object") return null;
  const content = (output as Record<string, unknown>).content;
  return Array.isArray(content) ? content : null;
}

function historyEntryImage(entry: unknown): unknown {
  return entry && typeof entry === "object" && !Array.isArray(entry)
    ? (entry as Record<string, unknown>).image
    : null;
}

/**
 * Run `task` over `items` with at most `limit` in flight. After the first
 * failure no new task starts; the in-flight ones settle before it is thrown.
 */
async function forEachConcurrently<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  const state: { next: number; failure: { error: unknown } | null } = { next: 0, failure: null };
  const worker = async () => {
    while (state.failure === null && state.next < items.length) {
      const item = items[state.next++]!;
      try {
        await task(item);
      } catch (error) {
        state.failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (state.failure) throw state.failure.error;
}

function canonicalMediaType(value: string): string {
  return value.split(";", 1)[0]!.trim().toLowerCase();
}

function isPng(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= PNG_SIGNATURE.byteLength &&
    PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
  );
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
    throw new ScreenshotValidationError(
      "invalid_content",
      "session JPEG is truncated or has trailing bytes",
    );
  }
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new ScreenshotValidationError(
        "invalid_content",
        "session JPEG marker table is invalid",
      );
    }
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = readUint16Be(bytes, offset);
    if (length < 2 || offset + length > bytes.length) {
      throw new ScreenshotValidationError("invalid_content", "session JPEG segment is invalid");
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (length < 7) {
        throw new ScreenshotValidationError("invalid_content", "session JPEG frame is invalid");
      }
      return {
        height: readUint16Be(bytes, offset + 3),
        width: readUint16Be(bytes, offset + 5),
      };
    }
    offset += length;
  }
  throw new ScreenshotValidationError(
    "invalid_content",
    "session JPEG has no supported frame header",
  );
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function isWebp(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 20 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP";
}

function webpDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (readUint32Le(bytes, 4) + 8 !== bytes.byteLength) {
    throw new ScreenshotValidationError("invalid_content", "session WebP RIFF length is invalid");
  }
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, 4);
    const length = readUint32Le(bytes, offset + 4);
    const data = offset + 8;
    const next = data + length + (length & 1);
    if (next > bytes.length) {
      throw new ScreenshotValidationError("invalid_content", "session WebP chunk is truncated");
    }
    if (type === "VP8X") {
      if (length < 10) {
        throw new ScreenshotValidationError("invalid_content", "session WebP VP8X is invalid");
      }
      return {
        width: 1 + readUint24Le(bytes, data + 4),
        height: 1 + readUint24Le(bytes, data + 7),
      };
    }
    if (type === "VP8 ") {
      if (
        length < 10 ||
        bytes[data + 3] !== 0x9d ||
        bytes[data + 4] !== 0x01 ||
        bytes[data + 5] !== 0x2a
      ) {
        throw new ScreenshotValidationError("invalid_content", "session WebP VP8 frame is invalid");
      }
      return {
        width: readUint16Le(bytes, data + 6) & 0x3fff,
        height: readUint16Le(bytes, data + 8) & 0x3fff,
      };
    }
    if (type === "VP8L") {
      if (length < 5 || bytes[data] !== 0x2f) {
        throw new ScreenshotValidationError(
          "invalid_content",
          "session WebP VP8L frame is invalid",
        );
      }
      const bits = readUint32Le(bytes, data + 1);
      return {
        width: 1 + (bits & 0x3fff),
        height: 1 + ((bits >>> 14) & 0x3fff),
      };
    }
    offset = next;
  }
  throw new ScreenshotValidationError("invalid_content", "session WebP has no image frame");
}

function assertImageDimensions(
  width: number,
  height: number,
  limits: { maxDimension: number; maxPixels: number },
): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > limits.maxDimension ||
    height > limits.maxDimension ||
    width * height > limits.maxPixels
  ) {
    throw new ScreenshotValidationError("oversized", "session image dimensions exceed policy");
  }
}

function readUint16Be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUint16Le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUint24Le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function readUint32Le(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function base64Sextet(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26;
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52;
  return code === 0x2b ? 62 : 63;
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function asciiChunkType(bytes: Uint8Array, offset: number): string {
  const chars = [bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]];
  if (
    chars.some(
      (value) => value === undefined || value < 65 || (value > 90 && value < 97) || value > 122,
    )
  ) {
    throw new ScreenshotValidationError(
      "invalid_content",
      "computer screenshot PNG chunk type is invalid",
    );
  }
  return String.fromCharCode(...(chars as number[]));
}

function isCriticalChunk(type: string): boolean {
  return type.charCodeAt(0) >= 65 && type.charCodeAt(0) <= 90;
}

function validPngColorMode(bitDepth: number | undefined, colorType: number | undefined): boolean {
  if (bitDepth === undefined || colorType === undefined) return false;
  switch (colorType) {
    case 0:
      return [1, 2, 4, 8, 16].includes(bitDepth);
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return [1, 2, 4, 8].includes(bitDepth);
    default:
      return false;
  }
}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let current = value;
  for (let bit = 0; bit < 8; bit += 1) {
    current = (current & 1) !== 0 ? 0xedb88320 ^ (current >>> 1) : current >>> 1;
  }
  return current >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
