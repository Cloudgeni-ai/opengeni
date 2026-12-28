import {
  COMPUTER_SCREENSHOT_MAX_BYTES,
  RECORDING_EXCERPT_MAX_BYTES,
  type RetainedArtifactMetadata,
} from "@opengeni/contracts";
import { createHash } from "node:crypto";
import {
  historyCallId,
  isDeclaredInlineMcpImage,
  isInlineImageContent,
  isInlineMediaContent,
} from "./image-content";
import { base64Sextet } from "./image-formats";
import type { RetainableSessionImageMediaType } from "./validation";

export type TypedScreenshotToolOutput = {
  callId: string;
  toolOutputId: string;
  bytes: Uint8Array;
  mediaType: string;
};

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
