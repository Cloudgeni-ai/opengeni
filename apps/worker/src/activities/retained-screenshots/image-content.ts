import { type RetainedArtifactMetadata, RetainedArtifactMetadataSchema } from "@opengeni/contracts";

export const RETAINED_IMAGE_MARKER = "retained_artifact";

/** Detect image-bearing MCP blocks even when decoding rejects oversized or malformed bytes. */
export function isDeclaredInlineMcpImage(record: Record<string, unknown>): boolean {
  return (
    typeof record.data === "string" &&
    typeof record.mimeType === "string" &&
    record.mimeType.toLowerCase().startsWith("image/")
  );
}

export const isOmittableHistoryItem = (item: Record<string, unknown>) =>
  item.type !== "computer_call_result" && item.type !== "computer_call_output";

export const isDirectHistoryImage = (output: unknown) =>
  isRetainedImageMarker(output) || (typeof output === "string" && output.startsWith("data:image/"));

export const isHistoryEntryImage = (entry: unknown) =>
  isRetainedImageMarker(historyEntryImage(entry)) || isInlineImageContent(entry);

export function retainedReceiptFromImageContent(entry: unknown): RetainedArtifactMetadata | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  const image = record.type === "input_file" ? record.file : record.image;
  if (!image || typeof image !== "object" || Array.isArray(image)) return null;
  const marker = image as Record<string, unknown>;
  if (marker.type !== RETAINED_IMAGE_MARKER) return null;
  return retainedReceipt(marker.artifact);
}

export function isRetainedImageMarker(value: unknown): value is {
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

export function retainedReceiptFromDirectOutput(output: unknown): RetainedArtifactMetadata | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const marker = output as Record<string, unknown>;
  if (marker.type !== RETAINED_IMAGE_MARKER) return null;
  return retainedReceipt(marker.artifact);
}

export function retainedReceipt(value: unknown): RetainedArtifactMetadata | null {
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
export function isInlineMediaContent(entry: unknown): boolean {
  return isInlineImageContent(entry) || isInlineAudioContent(entry);
}

export function isInlineAudioFile(entry: unknown): boolean {
  const file = historyEntryFile(entry);
  return (
    typeof file === "string" &&
    file.startsWith("data:audio/") &&
    (entry as Record<string, unknown>).type === "input_file"
  );
}

/** An inline audio excerpt, as an SDK file or as an MCP audio block. */
export function isInlineAudioContent(entry: unknown): boolean {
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
export function isRetainedAudioEntry(entry: unknown): boolean {
  return (
    Boolean(entry && typeof entry === "object" && !Array.isArray(entry)) &&
    (entry as Record<string, unknown>).type === "input_file" &&
    isRetainedImageMarker((entry as Record<string, unknown>).file)
  );
}

export function historyEntryFile(entry: unknown): unknown {
  return entry && typeof entry === "object" && !Array.isArray(entry)
    ? (entry as Record<string, unknown>).file
    : null;
}

export function isInlineImageContent(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  return (
    (record.type === "input_image" &&
      typeof record.image === "string" &&
      record.image.startsWith("data:image/")) ||
    (record.type === "image" && isDeclaredInlineMcpImage(record))
  );
}

export function historyCallId(item: Record<string, unknown>): string | null {
  const value = item.callId ?? item.call_id;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A tool result's content entries: a bare array output or an output object's content. */
export function historyOutputEntries(item: Record<string, unknown>): unknown[] | null {
  if (Array.isArray(item.output)) return item.output;
  const output = item.output;
  if (!output || typeof output !== "object") return null;
  const content = (output as Record<string, unknown>).content;
  return Array.isArray(content) ? content : null;
}

export function historyEntryImage(entry: unknown): unknown {
  return entry && typeof entry === "object" && !Array.isArray(entry)
    ? (entry as Record<string, unknown>).image
    : null;
}
