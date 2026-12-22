/**
 * Portable conversation context compaction, following Codex CLI's local path.
 *
 * The checkpoint model sees the current active history plus one fixed
 * checkpoint prompt, then the active history is rebuilt from the newest real
 * user/system input messages within one cumulative 20k-token budget plus one summary.
 * A retained person's message keeps the last reply its own turn gave (matched
 * by the turn id of each history row, never for the turn running the
 * compaction), so an answered request never reads as still pending. Other
 * assistant messages, tool calls/results, and reasoning are removed from the
 * active model-facing history; retained input images and database audit rows remain.
 */

import {
  TOOL_CALL_RESULT_TYPE_BY_CALL_TYPE,
  hasOpaqueProviderArtifact,
  RETAINED_REPLY_TURN_FIELD,
  projectRejectedReasoningArtifact,
  sanitizeHistoryItemsForModel,
} from "./history-sanitizer";
import {
  MODEL_TOOL_OUTPUT_OVERSIZED_IMAGE_CARD_DATA_URL,
  boundModelToolOutputItem,
} from "@opengeni/codex";
import {
  FileResourceRef,
  MODEL_ATTACHMENT_CATALOG_MARKER,
  MODEL_ATTACHMENT_CATALOG_RENDERED_FIELD,
  MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS_FIELD,
  MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION_FIELD,
  MODEL_ATTACHMENT_REFS_FIELD,
  agentInstructionsContextItem,
  collapseRepeatedSessionGoalContexts,
  expandUnchangedSessionGoalContexts,
  formatModelContextTimestamp,
  isTransientSessionSystemUpdateBatch,
  latestAgentInstructionsContext,
  latestPersonalInstructionsContext,
  latestRepositorySkillsContext,
  latestSkillCatalogContext,
  latestKnowledgeHintsContext,
  latestWorkspaceFilesystemContext,
  latestWorkspaceGovernanceContext,
  readAgentInstructionsContext,
  readPersonalInstructionsContext,
  readRepositorySkillsContext,
  readSkillCatalogContext,
  readSkillCatalogUpdateContext,
  readSessionInstructionsContext,
  readSkillUpdatesContext,
  readKnowledgeHintsContext,
  readWorkspaceFilesystemContext,
  readWorkspaceGovernanceContext,
  resourceMountPath,
} from "@opengeni/contracts";
import { createHash } from "node:crypto";
import { isProxy } from "node:util/types";
import { toJsonSafeValue } from "@opengeni/contracts/json-safe";
import {
  isHostedSearchEvidenceRecord,
  projectHostedSearchEvidence,
  withSearchRecordsAfterOpenCalls,
} from "./hosted-search-evidence";
import { isClaudeThinkingContentPart } from "./opaque-reasoning-replay";

import {
  latestReasoningConfiguration,
  reasoningConfigurationItem,
  readReasoningConfiguration,
} from "@opengeni/codex";
import { COMPACTION_SUMMARY_MARKER } from "@opengeni/contracts";

export type CompactionItem = Record<string, unknown>;

/**
 * Marker stored on the synthetic summary item so the UI can render it and the
 * next rebuild can exclude old summaries from the retained user-message set.
 * Defined in `@opengeni/contracts` so readers outside the runtime (the voice
 * call's startup history) recognize the same item.
 */
export { COMPACTION_SUMMARY_MARKER };

export const SUMMARY_BUFFER_TOKENS = 20_000;
/** Leave input room on models whose entire context is smaller than the normal reserve. */
export function compactionSummaryOutputTokens(contextWindowTokens: number): number {
  return Math.min(SUMMARY_BUFFER_TOKENS, Math.max(1, Math.floor(contextWindowTokens / 4)));
}
// A single cumulative budget for all retained input messages, matching Codex
// core's build_compacted_history_with_limit (not a per-message allowance).
// Portable and remote v2 compaction share it: the Codex CLI's larger remote v2
// budget assumes short typed messages, while Opengeni's recent input is mostly
// platform updates the checkpoint already summarizes.
export const COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000;
/**
 * Starts every runtime notice that applies only to the execution turn it was
 * added to. Compaction keeps such a notice verbatim only for the turn running
 * the compaction (or as the newest input); older ones are left to the summary.
 */
export const TURN_OPERATIONAL_NOTICE_PREFIX = "[Opengeni turn-scoped operational notice]\n";
export const REMOTE_COMPACTION_V2_IMPLEMENTATION = "responses_compaction_v2" as const;
export const REMOTE_COMPACTION_V2_BETA_FEATURE = "remote_compaction_v2" as const;
// 0.9: compact as LATE as possible — retained context is worth more than early
// headroom now that declared per-model windows are honest. Model-catalog
// explicit limits take precedence; the ratio is used for models without one.
export const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.9;
export const MIN_COMPACTION_THRESHOLD_RATIO = 0.3;
export const MAX_COMPACTION_THRESHOLD_RATIO = 0.9;

// Verbatim from Codex CLI:
// codex-rs/prompts/templates/compact/prompt.md
export const COMPACTION_PROMPT = [
  "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",
  "",
  "Include:",
  "- Current progress and key decisions made",
  "- Important context, constraints, or user preferences",
  "- What remains to be done (clear next steps)",
  "- Any critical data, examples, or references needed to continue",
  "",
  "Be concise, structured, and focused on helping the next LLM seamlessly continue the work.",
].join("\n");

// Verbatim from Codex CLI:
// codex-rs/prompts/templates/compact/summary_prefix.md
export const SUMMARY_PREFIX =
  "Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:";

export const USER_MESSAGE_TRUNCATION_MARKER =
  "\n[... middle truncated for context compaction ...]\n";

export const REMOTE_COMPACTION_TOOL_RESULT_OMISSION =
  "[Opengeni omitted tool result body for context compaction retry]";

const RESULT_TYPE_BY_CALL_TYPE = TOOL_CALL_RESULT_TYPE_BY_CALL_TYPE;
const RESULT_TYPES = new Set(Object.values(RESULT_TYPE_BY_CALL_TYPE));
const MODEL_GENERATED_ITEM_TYPES = new Set([
  "reasoning",
  "function_call",
  "custom_tool_call",
  "tool_search_call",
  "web_search_call",
  "image_generation_call",
  "computer_call",
  "shell_call",
  "apply_patch_call",
  "compaction",
  "context_compaction",
]);

function itemType(item: unknown): string | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }
  const type = (item as { type?: unknown }).type;
  return typeof type === "string" ? type : undefined;
}

function itemRole(item: unknown): string | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }
  const role = (item as { role?: unknown }).role;
  return typeof role === "string" ? role : undefined;
}

/** A real user-role `message` item. */
export function isUserMessage(item: unknown): boolean {
  return itemType(item) === "message" && itemRole(item) === "user";
}

/** Accepted machine-input batches are canonical system messages, not user intent. */
function isPortableInputMessage(item: unknown): boolean {
  return isUserMessage(item) || (itemType(item) === "message" && itemRole(item) === "system");
}

/** True for our synthetic compaction summary item. */
export function isCompactionSummary(item: unknown): boolean {
  return (
    isUserMessage(item) && (item as Record<string, unknown>)[COMPACTION_SUMMARY_MARKER] === true
  );
}

/**
 * Conservative tokenizer-independent text estimate used for every local input
 * budget. Preserve the stable ASCII `chars / 4` heuristic, but never discount
 * Unicode as UTF-16 length/4: each non-ASCII code unit costs at least one token
 * (CJK ≈ 1/code point; an astral emoji's surrogate pair ≈ 2). This intentionally
 * errs toward compaction rather than letting multilingual current input exceed
 * a provider context window before an authoritative usage anchor exists.
 */
export function estimateTextTokens(text: string): number {
  let asciiCodeUnits = 0;
  let nonAsciiCodeUnits = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) <= 0x7f) asciiCodeUnits += 1;
    else nonAsciiCodeUnits += 1;
  }
  return nonAsciiCodeUnits + Math.ceil(asciiCodeUnits / 4);
}

export function jsonSerializedLength(value: unknown): number {
  const length = jsonValueLength(value, new Set<object>());
  if (length === undefined) {
    throw new TypeError("value has no JSON representation");
  }
  return length;
}

function jsonSerializedTokenEstimate(value: unknown): number {
  const characters = jsonSerializedLength(value);
  const nonAsciiCodeUnits = jsonValueNonAsciiCodeUnits(value, new Set<object>());
  if (nonAsciiCodeUnits === undefined) {
    throw new TypeError("value has no JSON representation");
  }
  return nonAsciiCodeUnits + Math.ceil((characters - nonAsciiCodeUnits) / 4);
}

function jsonValueNonAsciiCodeUnits(value: unknown, ancestors: Set<object>): number | undefined {
  switch (typeof value) {
    case "string":
      return jsonStringNonAsciiCodeUnits(value);
    case "number":
    case "boolean":
      return 0;
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    case "bigint":
      throw new TypeError("BigInt is not JSON serializable");
    case "object": {
      if (value === null) return 0;
      const kind = plainJsonContainerKind(value);
      if (ancestors.has(value)) {
        throw new TypeError("Converting circular structure to JSON");
      }
      ancestors.add(value);
      try {
        if (kind === "array") {
          const arrayValue = value as unknown[];
          let count = 0;
          for (let index = 0; index < arrayValue.length; index += 1) {
            count +=
              jsonValueNonAsciiCodeUnits(plainJsonArrayValue(arrayValue, index), ancestors) ?? 0;
          }
          assertNoNamedEnumerableArrayProperties(arrayValue);
          return count;
        }

        let count = 0;
        for (const property in value) {
          if (!Object.hasOwn(value, property)) continue;
          const child = plainJsonObjectValue(value, property);
          const childCount = jsonValueNonAsciiCodeUnits(child, ancestors);
          if (childCount === undefined) continue;
          count += jsonStringNonAsciiCodeUnits(property) + childCount;
        }
        return count;
      } finally {
        ancestors.delete(value);
      }
    }
  }
}

function jsonStringNonAsciiCodeUnits(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        count += 2;
        index += 1;
      }
    } else if (code > 0x7f && !(code >= 0xdc00 && code <= 0xdfff)) {
      count += 1;
    }
  }
  return count;
}

/** Count UTF-8 bytes for a persisted plain JSON/JSONB value without materializing it. */
export function jsonSerializedUtf8ByteLength(value: unknown): number {
  const length = jsonValueUtf8ByteLength(value, new Set<object>());
  if (length === undefined) {
    throw new TypeError("value has no JSON representation");
  }
  return length;
}

function jsonValueLength(value: unknown, ancestors: Set<object>): number | undefined {
  switch (typeof value) {
    case "string":
      return jsonStringLength(value);
    case "number":
      return Number.isFinite(value) ? String(Object.is(value, -0) ? 0 : value).length : 4;
    case "boolean":
      return value ? 4 : 5;
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    case "bigint":
      throw new TypeError("BigInt is not JSON serializable");
    case "object": {
      if (value === null) return 4;
      const kind = plainJsonContainerKind(value);
      if (ancestors.has(value)) {
        throw new TypeError("Converting circular structure to JSON");
      }
      ancestors.add(value);
      try {
        if (kind === "array") {
          const arrayValue = value as unknown[];
          let length = 2;
          for (let index = 0; index < arrayValue.length; index += 1) {
            if (index > 0) length += 1;
            length += jsonValueLength(plainJsonArrayValue(arrayValue, index), ancestors) ?? 4;
          }
          assertNoNamedEnumerableArrayProperties(arrayValue);
          return length;
        }

        let length = 2;
        let emitted = 0;
        for (const property in value) {
          if (!Object.hasOwn(value, property)) continue;
          const child = plainJsonObjectValue(value, property);
          const childLength = jsonValueLength(child, ancestors);
          if (childLength === undefined) continue;
          if (emitted > 0) length += 1;
          length += jsonStringLength(property) + 1 + childLength;
          emitted += 1;
        }
        return length;
      } finally {
        ancestors.delete(value);
      }
    }
  }
}

function jsonStringLength(value: string): number {
  let length = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x0c) {
      length += 2;
    } else if (code === 0x0a || code === 0x0d || code === 0x09) {
      length += 2;
    } else if (code <= 0x1f) {
      length += 6;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 2;
        index += 1;
      } else {
        length += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      length += 6;
    } else {
      length += 1;
    }
  }
  return length;
}

function jsonValueUtf8ByteLength(value: unknown, ancestors: Set<object>): number | undefined {
  switch (typeof value) {
    case "string":
      return jsonStringUtf8ByteLength(value);
    case "number":
      return Number.isFinite(value) ? String(Object.is(value, -0) ? 0 : value).length : 4;
    case "boolean":
      return value ? 4 : 5;
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    case "bigint":
      throw new TypeError("BigInt is not JSON serializable");
    case "object": {
      if (value === null) return 4;
      const kind = plainJsonContainerKind(value);
      if (ancestors.has(value)) {
        throw new TypeError("Converting circular structure to JSON");
      }
      ancestors.add(value);
      try {
        if (kind === "array") {
          const arrayValue = value as unknown[];
          let length = 2;
          for (let index = 0; index < arrayValue.length; index += 1) {
            if (index > 0) length += 1;
            length +=
              jsonValueUtf8ByteLength(plainJsonArrayValue(arrayValue, index), ancestors) ?? 4;
          }
          assertNoNamedEnumerableArrayProperties(arrayValue);
          return length;
        }

        let length = 2;
        let emitted = 0;
        for (const property in value) {
          if (!Object.hasOwn(value, property)) continue;
          const child = plainJsonObjectValue(value, property);
          const childLength = jsonValueUtf8ByteLength(child, ancestors);
          if (childLength === undefined) continue;
          if (emitted > 0) length += 1;
          length += jsonStringUtf8ByteLength(property) + 1 + childLength;
          emitted += 1;
        }
        return length;
      } finally {
        ancestors.delete(value);
      }
    }
  }
}

function plainJsonContainerKind(value: object): "array" | "object" {
  if (isProxy(value)) {
    throw new TypeError("plain JSON estimator does not accept proxies");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError("plain JSON estimator does not accept symbol properties");
  }
  const toJsonDescriptor = Object.getOwnPropertyDescriptor(value, "toJSON");
  if (
    toJsonDescriptor &&
    (!("value" in toJsonDescriptor) || typeof toJsonDescriptor.value === "function")
  ) {
    throw new TypeError("plain JSON estimator does not accept toJSON hooks");
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      throw new TypeError("plain JSON estimator does not accept cross-realm or subclassed arrays");
    }
    return "array";
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("plain JSON estimator accepts only plain objects");
  }
  return "object";
}

function plainJsonArrayValue(value: unknown[], index: number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
  if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
    throw new TypeError("plain JSON estimator requires dense data-property arrays");
  }
  return descriptor.value;
}

function assertNoNamedEnumerableArrayProperties(value: unknown[]): void {
  for (const property in value) {
    if (!Object.hasOwn(value, property) || isCanonicalArrayIndex(property, value.length)) continue;
    throw new TypeError("plain JSON estimator does not accept named array properties");
  }
}

function plainJsonObjectValue(value: object, property: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, property);
  if (!descriptor || !("value" in descriptor)) {
    throw new TypeError("plain JSON estimator does not accept accessors");
  }
  return descriptor.value;
}

function isCanonicalArrayIndex(property: string, length: number): boolean {
  const index = Number(property);
  return Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === property;
}

/** Count raw UTF-8 bytes using the standard three-byte lone-surrogate replacement. */
export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function jsonStringUtf8ByteLength(value: string): number {
  let length = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x0c ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x09
    ) {
      length += 2;
    } else if (code <= 0x1f) {
      length += 6;
    } else if (code <= 0x7f) {
      length += 1;
    } else if (code <= 0x7ff) {
      length += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 4;
        index += 1;
      } else {
        length += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      length += 6;
    } else {
      length += 3;
    }
  }
  return length;
}

const IMAGE_LOW_DETAIL_TOKENS = 85;
// Current vision models price an image by the patches it covers at the
// resolution it is sent. One token per 28 px patch is a safe bound for both
// families in use: OpenAI's 32 px patches cost about 1.2 tokens each, which is
// slightly less per pixel. A photo sent at full resolution therefore costs
// many thousands of tokens, not a few hundred.
const IMAGE_PATCH_SIZE = 28;
export const UNKNOWN_IMAGE_TOKENS = 4_096;
/** OpenAI rejects images above 30,000 of its patches (about 36,000 tokens). */
export const MAX_NATIVE_IMAGE_TOKENS = 36_000;

export type NativeImageEstimateReason = "dimensions" | "bounded_fallback";
export type NativeImageTokenEstimate = {
  tokens: number;
  width: number | null;
  height: number | null;
  detail: string;
  reason: NativeImageEstimateReason;
};

export type ModelInputTokenBreakdown = {
  totalTokens: number;
  textTokens: number;
  imageTokens: number;
  imageCount: number;
  imageFallbackCount: number;
};

type ImageDescriptor = {
  source: unknown;
  detail: string;
  width: number | null;
  height: number | null;
};

type NativeImageProjection = {
  value: unknown;
  imageTokens: number;
  imageCount: number;
  imageFallbackCount: number;
};

function finitePositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}

function dimensionsFromRecord(record: Record<string, unknown>): [number, number] | null {
  const width = finitePositiveInteger(record.width);
  const height = finitePositiveInteger(record.height);
  if (width && height) return [width, height];
  if (Array.isArray(record.dimensions) && record.dimensions.length >= 2) {
    const dimensionsWidth = finitePositiveInteger(record.dimensions[0]);
    const dimensionsHeight = finitePositiveInteger(record.dimensions[1]);
    if (dimensionsWidth && dimensionsHeight) return [dimensionsWidth, dimensionsHeight];
  }
  return null;
}

function dataUrlBytesPrefix(value: string, maxBytes = 262_144): Uint8Array | null {
  const match = /^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/=\r\n]+)$/i.exec(value);
  if (!match) return null;
  try {
    const maxBase64CodeUnits = Math.ceil(maxBytes / 3) * 4;
    return new Uint8Array(Buffer.from(match[1]!.slice(0, maxBase64CodeUnits), "base64"));
  } catch {
    return null;
  }
}

function base64BytesPrefix(value: string, maxBytes = 262_144): Uint8Array | null {
  if (!/^[a-z0-9+/=\r\n]+$/i.test(value)) return null;
  try {
    const maxBase64CodeUnits = Math.ceil(maxBytes / 3) * 4;
    return new Uint8Array(Buffer.from(value.slice(0, maxBase64CodeUnits), "base64"));
  } catch {
    return null;
  }
}

function uint16BigEndian(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function uint32BigEndian(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) * 0x1000000 +
      ((bytes[offset + 1] ?? 0) << 16) +
      ((bytes[offset + 2] ?? 0) << 8) +
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffff_ffff;
  for (let offset = start; offset < end; offset += 1) {
    crc ^= bytes[offset] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb8_8320 : 0);
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function dimensionsFromImageBytes(bytes: Uint8Array): [number, number] | null {
  // PNG IHDR: trust geometry only from a complete first IHDR chunk whose CRC32
  // authenticates the 4-byte chunk type plus 13-byte data. This inspects exactly
  // the bounded 33-byte prefix and never decodes the rest of the image.
  if (
    bytes.length >= 33 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    uint32BigEndian(bytes, 8) === 13 &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52 &&
    crc32(bytes, 12, 29) === uint32BigEndian(bytes, 29)
  ) {
    const width = uint32BigEndian(bytes, 16);
    const height = uint32BigEndian(bytes, 20);
    return width > 0 && height > 0 ? [width, height] : null;
  }
  // GIF logical screen descriptor.
  if (
    bytes.length >= 10 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    const width = (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8);
    const height = (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8);
    return width > 0 && height > 0 ? [width, height] : null;
  }
  // WebP VP8X canvas size (24-bit little-endian, stored minus one).
  if (
    bytes.length >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50 &&
    bytes[12] === 0x56 &&
    bytes[13] === 0x50 &&
    bytes[14] === 0x38 &&
    bytes[15] === 0x58
  ) {
    const width = 1 + (bytes[24] ?? 0) + ((bytes[25] ?? 0) << 8) + ((bytes[26] ?? 0) << 16);
    const height = 1 + (bytes[27] ?? 0) + ((bytes[28] ?? 0) << 8) + ((bytes[29] ?? 0) << 16);
    return width > 0 && height > 0 ? [width, height] : null;
  }
  // JPEG SOF markers can appear after variable-length metadata segments.
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1] ?? 0;
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) continue;
      if (marker >= 0xd0 && marker <= 0xd7) continue;
      if (offset + 2 > bytes.length) break;
      const segmentLength = uint16BigEndian(bytes, offset);
      if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
      const isStartOfFrame =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isStartOfFrame && segmentLength >= 7) {
        const height = uint16BigEndian(bytes, offset + 3);
        const width = uint16BigEndian(bytes, offset + 5);
        return width > 0 && height > 0 ? [width, height] : null;
      }
      offset += segmentLength;
    }
  }
  return null;
}

function dimensionsFromImageSource(source: unknown): [number, number] | null {
  if (source instanceof Uint8Array) {
    return dimensionsFromImageBytes(source);
  }
  if (typeof source === "string") {
    const bytes = dataUrlBytesPrefix(source);
    return bytes ? dimensionsFromImageBytes(bytes) : null;
  }
  if (!source || typeof source !== "object") return null;
  const record = source as Record<string, unknown>;
  const rawData = record.data;
  const mediaType = record.mediaType ?? record.media_type;
  const rawDataDimensions =
    rawData instanceof Uint8Array
      ? dimensionsFromImageBytes(rawData)
      : typeof rawData === "string" &&
          typeof mediaType === "string" &&
          mediaType.toLowerCase().startsWith("image/")
        ? dimensionsFromImageBytes(base64BytesPrefix(rawData) ?? new Uint8Array())
        : null;
  return (
    dimensionsFromRecord(record) ??
    rawDataDimensions ??
    dimensionsFromImageSource(record.url) ??
    dimensionsFromImageSource(rawData)
  );
}

function patchImageTokens(width: number, height: number): number {
  return Math.min(
    MAX_NATIVE_IMAGE_TOKENS,
    Math.max(1, Math.ceil(width / IMAGE_PATCH_SIZE) * Math.ceil(height / IMAGE_PATCH_SIZE)),
  );
}

/**
 * Provider-neutral local estimate for one native image. Inline bytes are used
 * only to recover dimensions; their base64 length never becomes text tokens.
 */
export function estimateNativeImageTokens(input: {
  source?: unknown;
  width?: number | null;
  height?: number | null;
  detail?: unknown;
}): NativeImageTokenEstimate {
  const explicitWidth = finitePositiveInteger(input.width);
  const explicitHeight = finitePositiveInteger(input.height);
  const sourceDimensions = dimensionsFromImageSource(input.source);
  const width = explicitWidth ?? sourceDimensions?.[0] ?? null;
  const height = explicitHeight ?? sourceDimensions?.[1] ?? null;
  const detail =
    typeof input.detail === "string" && input.detail.length > 0 ? input.detail : "auto";
  if (detail === "low") {
    return { tokens: IMAGE_LOW_DETAIL_TOKENS, width, height, detail, reason: "dimensions" };
  }
  if (!width || !height) {
    return {
      tokens: UNKNOWN_IMAGE_TOKENS,
      width: null,
      height: null,
      detail,
      reason: "bounded_fallback",
    };
  }
  return {
    tokens: patchImageTokens(width, height),
    width,
    height,
    detail,
    reason: "dimensions",
  };
}

const NATIVE_IMAGE_PART_TYPES = new Set([
  "input_image",
  "image_url",
  "image",
  "computer_screenshot",
]);

/**
 * Images one model-input item carries, counted the way providers count them
 * per request: every native image part, plus a tool output that is a bare
 * image data URL (sent as an image by the provider adapters).
 */
export function countModelInputImages(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  if (Array.isArray(value)) {
    let count = 0;
    for (const entry of value) count += countModelInputImages(entry);
    return count;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.type === "string" && NATIVE_IMAGE_PART_TYPES.has(record.type)) return 1;
  let count = 0;
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === "string") {
      if (key === "output" && entry.startsWith("data:image/")) count += 1;
    } else {
      count += countModelInputImages(entry);
    }
  }
  return count;
}

function imageDescriptor(record: Record<string, unknown>): ImageDescriptor | null {
  const type = typeof record.type === "string" ? record.type : "";
  if (!NATIVE_IMAGE_PART_TYPES.has(type)) {
    return null;
  }
  const imageUrl = record.image_url;
  const nestedImageUrl =
    imageUrl && typeof imageUrl === "object" ? (imageUrl as Record<string, unknown>).url : imageUrl;
  const source =
    record.image ??
    record.imageUrl ??
    nestedImageUrl ??
    record.data ??
    record.url ??
    record.fileId ??
    record.file_id ??
    record.artifact ??
    record.artifactReference;
  const nestedDetail =
    imageUrl && typeof imageUrl === "object"
      ? (imageUrl as Record<string, unknown>).detail
      : undefined;
  const dimensions =
    dimensionsFromRecord(record) ??
    (source && typeof source === "object"
      ? dimensionsFromRecord(source as Record<string, unknown>)
      : null);
  return {
    source,
    detail:
      typeof record.detail === "string"
        ? record.detail
        : typeof nestedDetail === "string"
          ? nestedDetail
          : "auto",
    width: dimensions?.[0] ?? null,
    height: dimensions?.[1] ?? null,
  };
}

function projectNativeImages(value: unknown, seen: WeakSet<object>): NativeImageProjection {
  if (!value || typeof value !== "object") {
    return { value, imageTokens: 0, imageCount: 0, imageFallbackCount: 0 };
  }
  if (seen.has(value)) {
    return { value: "[circular]", imageTokens: 0, imageCount: 0, imageFallbackCount: 0 };
  }
  seen.add(value);
  if (Array.isArray(value)) {
    let imageTokens = 0;
    let imageCount = 0;
    let imageFallbackCount = 0;
    const projected = value.map((entry) => {
      const result = projectNativeImages(entry, seen);
      imageTokens += result.imageTokens;
      imageCount += result.imageCount;
      imageFallbackCount += result.imageFallbackCount;
      return result.value;
    });
    seen.delete(value);
    return { value: projected, imageTokens, imageCount, imageFallbackCount };
  }

  const record = value as Record<string, unknown>;
  const descriptor = imageDescriptor(record);
  if (descriptor) {
    const estimate = estimateNativeImageTokens(descriptor);
    const projected: Record<string, unknown> = {};
    const payloadKeys = new Set([
      "image",
      "image_url",
      "imageUrl",
      "data",
      "url",
      "fileId",
      "file_id",
      "artifact",
      "artifactReference",
    ]);
    for (const [key, entry] of Object.entries(record)) {
      projected[key] = payloadKeys.has(key) ? "[native image]" : entry;
    }
    projected.image_estimate = {
      width: estimate.width,
      height: estimate.height,
      detail: estimate.detail,
      reason: estimate.reason,
    };
    seen.delete(value);
    return {
      value: projected,
      imageTokens: estimate.tokens,
      imageCount: 1,
      imageFallbackCount: estimate.reason === "bounded_fallback" ? 1 : 0,
    };
  }

  let imageTokens = 0;
  let imageCount = 0;
  let imageFallbackCount = 0;
  const projected: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const result = projectNativeImages(entry, seen);
    projected[key] = result.value;
    imageTokens += result.imageTokens;
    imageCount += result.imageCount;
    imageFallbackCount += result.imageFallbackCount;
  }
  seen.delete(value);
  return { value: projected, imageTokens, imageCount, imageFallbackCount };
}

/**
 * Codex CLI `estimate_reasoning_length`: opaque encrypted payloads are not
 * model-visible as raw JSON/base64. Visible bytes ≈ `len * 3/4 - 650`.
 */
export function estimateOpaqueEncryptedModelVisibleBytes(encodedLen: number): number {
  const length = Math.max(0, Math.floor(encodedLen));
  return Math.max(0, Math.floor((length * 3) / 4) - 650);
}

/** Codex CLI bytes→tokens for opaque encrypted content (`ceil(bytes / 4)`). */
export function estimateOpaqueEncryptedTokens(encodedLen: number): number {
  const bytes = estimateOpaqueEncryptedModelVisibleBytes(encodedLen);
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

/**
 * Length of opaque encrypted content that must use the Codex encrypted
 * estimator instead of JSON.stringify (compaction blobs and reasoning).
 */
export function opaqueEncryptedContentLength(item: unknown): number | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : "";
  if (
    (type === "compaction" || type === "context_compaction" || type === "reasoning") &&
    typeof record.encrypted_content === "string" &&
    record.encrypted_content.length > 0
  ) {
    return record.encrypted_content.length;
  }
  if (type === "reasoning") {
    const providerData =
      record.providerData && typeof record.providerData === "object"
        ? (record.providerData as Record<string, unknown>)
        : null;
    const nested =
      providerData && typeof providerData.encrypted_content === "string"
        ? providerData.encrypted_content
        : providerData && typeof providerData.encryptedContent === "string"
          ? providerData.encryptedContent
          : null;
    if (nested && nested.length > 0) return nested.length;
  }
  return null;
}

/** Native-image-aware item estimate for pre-call accounting and retained budgets. */
export function estimateItemTokenBreakdown(item: CompactionItem): ModelInputTokenBreakdown {
  const opaqueLen = opaqueEncryptedContentLength(item);
  if (opaqueLen !== null) {
    // Match Codex: Compaction / encrypted reasoning use the opaque byte
    // heuristic only — never JSON-stringify the ciphertext into the budget.
    const textTokens = estimateOpaqueEncryptedTokens(opaqueLen);
    return {
      totalTokens: textTokens,
      textTokens,
      imageTokens: 0,
      imageCount: 0,
      imageFallbackCount: 0,
    };
  }
  const projected = projectNativeImages(item, new WeakSet<object>());
  let text: string;
  try {
    text = JSON.stringify(projected.value);
  } catch {
    text = String(projected.value);
  }
  const textTokens = estimateTextTokens(text);
  return {
    totalTokens: textTokens + projected.imageTokens,
    textTokens,
    imageTokens: projected.imageTokens,
    imageCount: projected.imageCount,
    imageFallbackCount: projected.imageFallbackCount,
  };
}

export function estimateItemTokens(item: CompactionItem): number {
  return estimateItemTokenBreakdown(item).totalTokens;
}

export function estimateTokens(items: readonly CompactionItem[]): number {
  let total = 0;
  for (const item of items) {
    total += estimateItemTokens(item);
  }
  return total;
}

export function estimateTokensBreakdown(
  items: readonly CompactionItem[],
): ModelInputTokenBreakdown {
  const total: ModelInputTokenBreakdown = {
    totalTokens: 0,
    textTokens: 0,
    imageTokens: 0,
    imageCount: 0,
    imageFallbackCount: 0,
  };
  for (const item of items) {
    const estimate = estimateItemTokenBreakdown(item);
    total.totalTokens += estimate.totalTokens;
    total.textTokens += estimate.textTokens;
    total.imageTokens += estimate.imageTokens;
    total.imageCount += estimate.imageCount;
    total.imageFallbackCount += estimate.imageFallbackCount;
  }
  return total;
}

export function estimateSerializedValueTokens(value: unknown): number {
  if (typeof value === "string") {
    return estimateTextTokens(value);
  }
  try {
    return jsonSerializedTokenEstimate(value);
  } catch {
    return estimateTextTokens(materializedJson(value));
  }
}

function materializedJson(value: unknown): string {
  // A token estimate must never fail a turn: a value the native serializer
  // refuses (bigint, cycle, throwing toJSON) is estimated from its converted
  // JSON-safe form instead.
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = JSON.stringify(toJsonSafeValue(value, { copy: true }));
  }
  return serialized ?? "null";
}

export type CompleteModelInputFootprint = {
  input: readonly CompactionItem[];
  instructionsTokens: number;
  toolSchemaTokens: number;
};

export type ProviderContextTokenSignal = {
  /** Monotonic within one sampled run; advances after every model response. */
  revision: number;
  /** Provider total tokens after that response (input + generated output). */
  totalTokens: number;
};

export type PreviousModelRequestAccounting = {
  instructionsTokens: number;
  toolSchemaTokens: number;
};

export type CompleteModelInputEstimate = {
  tokens: number;
  source: "provider_plus_local";
  inputTokens: number;
  inputTextTokens: number;
  inputImageTokens: number;
  inputImageCount: number;
  inputImageFallbackCount: number;
  instructionsTokens: number;
  toolSchemaTokens: number;
  appendedAfterModelTokens: number;
};

/**
 * Match Codex history accounting after one provider response: start from its
 * authoritative TOTAL token count and add only local items placed after the
 * newest model-generated item. System instructions and tool schemas are
 * compared with the exact request footprint that produced the provider count;
 * positive growth is added. Callers must bind both values to the immediately
 * preceding request; there is deliberately no whole-request fallback.
 */
export function estimateCompleteModelInput(input: {
  current: CompleteModelInputFootprint;
  provider: ProviderContextTokenSignal;
  providerRequestFootprint: CompleteModelInputFootprint;
}): CompleteModelInputEstimate {
  const inputEstimate = estimateTokensBreakdown(input.current.input);
  const inputTokens = inputEstimate.totalTokens;
  const instructionsTokens = input.current.instructionsTokens;
  const toolSchemaTokens = input.current.toolSchemaTokens;
  const appended = itemsAfterLastModelGeneratedItem(input.current.input);
  const appendedAfterModelTokens = estimateTokens(appended);
  const instructionGrowth = Math.max(
    0,
    instructionsTokens - input.providerRequestFootprint.instructionsTokens,
  );
  const toolSchemaGrowth = Math.max(
    0,
    toolSchemaTokens - input.providerRequestFootprint.toolSchemaTokens,
  );
  return {
    tokens:
      input.provider.totalTokens + appendedAfterModelTokens + instructionGrowth + toolSchemaGrowth,
    source: "provider_plus_local",
    inputTokens,
    inputTextTokens: inputEstimate.textTokens,
    inputImageTokens: inputEstimate.imageTokens,
    inputImageCount: inputEstimate.imageCount,
    inputImageFallbackCount: inputEstimate.imageFallbackCount,
    instructionsTokens,
    toolSchemaTokens,
    appendedAfterModelTokens,
  };
}

/**
 * Hot-path compaction decision. The provider already counted the preceding
 * complete request, so only the suffix added after its newest model item plus
 * positive instructions/tool growth can change the next decision. Unlike the
 * diagnostic estimator above, this never scans or serializes the full history
 * and never retains the preceding input graph.
 */
export function estimateCompleteModelInputTokens(input: {
  currentInput: readonly CompactionItem[];
  currentInstructionsTokens: number;
  currentToolSchemaTokens: number;
  provider: ProviderContextTokenSignal;
  previousRequest: PreviousModelRequestAccounting;
}): number | null {
  let lastModelGeneratedIndex = -1;
  for (let index = input.currentInput.length - 1; index >= 0; index -= 1) {
    if (isModelGeneratedItem(input.currentInput[index])) {
      lastModelGeneratedIndex = index;
      break;
    }
  }
  if (lastModelGeneratedIndex === -1) return null;
  const appendedAfterModelTokens = estimateTokens(
    input.currentInput.slice(lastModelGeneratedIndex + 1),
  );
  const instructionGrowth = Math.max(
    0,
    input.currentInstructionsTokens - input.previousRequest.instructionsTokens,
  );
  const toolSchemaGrowth = Math.max(
    0,
    input.currentToolSchemaTokens - input.previousRequest.toolSchemaTokens,
  );
  return (
    input.provider.totalTokens + appendedAfterModelTokens + instructionGrowth + toolSchemaGrowth
  );
}

export function itemsAfterLastModelGeneratedItem(
  items: readonly CompactionItem[],
): CompactionItem[] {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (isModelGeneratedItem(items[index])) {
      return items.slice(index + 1);
    }
  }
  // Codex treats a provider token anchor without any model-generated item as
  // unbound. Callers therefore fall back to a complete estimate in that case.
  return items.slice();
}

export function hasModelGeneratedItem(items: readonly CompactionItem[]): boolean {
  return items.some(isModelGeneratedItem);
}

function isModelGeneratedItem(item: unknown): boolean {
  const type = itemType(item);
  if (type === "message") return itemRole(item) === "assistant";
  return MODEL_GENERATED_ITEM_TYPES.has(type ?? "");
}

export function clampCompactionThresholdRatio(value: number | undefined | null): number {
  const numeric =
    typeof value === "number" && Number.isFinite(value)
      ? value
      : DEFAULT_COMPACTION_THRESHOLD_RATIO;
  return Math.min(
    MAX_COMPACTION_THRESHOLD_RATIO,
    Math.max(MIN_COMPACTION_THRESHOLD_RATIO, numeric),
  );
}

export function compactionThresholdTokens(input: {
  contextWindowTokens: number;
  contextReservedOutputTokens: number;
  contextAutoCompactThresholdTokens?: number | null | undefined;
  contextCompactionThresholdRatio?: number | null | undefined;
}): number {
  const window = Math.max(0, input.contextWindowTokens);
  const codexMaximum = Math.floor(window * MAX_COMPACTION_THRESHOLD_RATIO);
  if (
    typeof input.contextAutoCompactThresholdTokens === "number" &&
    Number.isFinite(input.contextAutoCompactThresholdTokens) &&
    input.contextAutoCompactThresholdTokens > 0
  ) {
    return Math.min(Math.floor(input.contextAutoCompactThresholdTokens), codexMaximum);
  }
  return Math.floor(window * clampCompactionThresholdRatio(input.contextCompactionThresholdRatio));
}

export type CompactionDecision = {
  shouldCompact: boolean;
  reason: "force" | "above_threshold" | "below_threshold" | "no_history";
  signalTokens: number;
  thresholdTokens: number;
};

/**
 * A context checkpoint in history: a summary (or the trimmed note that stands
 * in for one) or Codex's opaque remote compaction item. The summary is
 * recognized by its marker field and, once that field has been dropped on
 * the way to a request, by the fixed text it starts with.
 */
export function isContextCheckpointItem(item: unknown): boolean {
  if (isCompactionSummary(item) || isRemoteCompactionItem(item)) return true;
  if (!isUserMessage(item)) return false;
  const text = messageText(item as CompactionItem);
  return text.startsWith(SUMMARY_PREFIX) || text.startsWith(TRIMMED_CONTEXT_NOTICE);
}

/**
 * Estimated tokens of the history after the newest checkpoint, or of the
 * whole history when there is none. This is the part a new checkpoint can
 * replace; everything before it is already the previous checkpoint's
 * summary and the messages it kept.
 */
export function historyTokensSinceCheckpoint(
  items: readonly CompactionItem[],
  estimateItem: (item: CompactionItem) => number = estimateItemTokens,
): number {
  let tokens = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (isContextCheckpointItem(item)) break;
    tokens += estimateItem(item);
  }
  return tokens;
}

/**
 * The least new history (since the newest checkpoint) for which an automatic
 * token-threshold checkpoint is worth taking: the size of the summary the
 * checkpoint itself may write. With less, a checkpoint cannot meaningfully
 * shrink the request; it only replaces the model's newest work with a summary.
 * This matters when the part of a request that compaction cannot shrink
 * (instructions, tool schemas, kept messages, the current turn) is near or
 * above the trigger. Overflow, operator and request-size compaction ignore it.
 */
export function automaticCompactionMinimumNewHistoryTokens(contextWindowTokens: number): number {
  return compactionSummaryOutputTokens(contextWindowTokens);
}

export function decideCompaction(input: {
  items: readonly CompactionItem[];
  lastInputTokens?: number | null;
  contextWindowTokens: number;
  contextReservedOutputTokens: number;
  contextAutoCompactThresholdTokens?: number | null | undefined;
  contextCompactionThresholdRatio?: number | null | undefined;
  force?: boolean;
}): CompactionDecision {
  const thresholdTokens = compactionThresholdTokens(input);
  const recorded =
    typeof input.lastInputTokens === "number" && input.lastInputTokens > 0
      ? input.lastInputTokens
      : 0;
  // Automatic compaction is provider-accounted. A local history estimate is
  // useful for shaping a compaction request and describing its replacement,
  // but it is not authoritative enough to decide that an ordinary request must
  // be compacted. A missing provider count therefore means "try the request";
  // a genuine provider overflow enters the same recovery path.
  const signalTokens = recorded;
  if (input.items.length === 0) {
    return {
      shouldCompact: false,
      reason: "no_history",
      signalTokens,
      thresholdTokens,
    };
  }
  if (input.force) {
    return {
      shouldCompact: true,
      reason: "force",
      signalTokens,
      thresholdTokens,
    };
  }
  if (signalTokens >= thresholdTokens) {
    return {
      shouldCompact: true,
      reason: "above_threshold",
      signalTokens,
      thresholdTokens,
    };
  }
  return {
    shouldCompact: false,
    reason: "below_threshold",
    signalTokens,
    thresholdTokens,
  };
}

/**
 * Active history is large in a dimension other than provider tokens: its
 * stored size against the worker's materialization guard, or the number of
 * images one request would carry against the provider's per-request limit.
 */
export type HistoryFootprintCompactionSignal = {
  dimension: "json_bytes" | "rows" | "json_nodes" | "json_properties" | "images";
  actual: number;
  threshold: number;
  /** The stored history is already over its materialization guard. */
  exceeded?: boolean;
};

export class CompactionNeededError extends Error {
  readonly signalTokens: number;
  readonly thresholdTokens: number;
  readonly signalSource: "provider" | "operator" | "history_footprint";
  readonly trigger: "threshold" | "operator";
  readonly historyFootprint: HistoryFootprintCompactionSignal | null;
  /**
   * Token threshold only: estimated history since the newest checkpoint in
   * the request that raised it (see {@link historyTokensSinceCheckpoint}).
   */
  readonly newHistoryTokens: number | null;

  constructor(input: {
    signalTokens: number;
    thresholdTokens: number;
    signalSource: "provider" | "operator" | "history_footprint";
    trigger?: "threshold" | "operator";
    historyFootprint?: HistoryFootprintCompactionSignal;
    newHistoryTokens?: number;
  }) {
    const trigger = input.trigger ?? "threshold";
    const footprint = input.historyFootprint ?? null;
    super(
      trigger === "operator"
        ? "Context compaction requested by the operator"
        : footprint
          ? `Context compaction needed: active history ${footprint.dimension} ${footprint.actual} reached threshold ${footprint.threshold}`
          : `Context compaction needed: signal ${input.signalTokens} tokens exceeded threshold ${input.thresholdTokens}`,
    );
    this.name = "CompactionNeededError";
    this.signalTokens = input.signalTokens;
    this.thresholdTokens = input.thresholdTokens;
    this.signalSource = input.signalSource;
    this.trigger = trigger;
    this.historyFootprint = footprint;
    this.newHistoryTokens = input.newHistoryTokens ?? null;
  }
}

export class EmptyCompactionSummaryError extends Error {
  readonly diagnostics: Record<string, unknown>;

  constructor(diagnostics: Record<string, unknown> = {}) {
    const compact = JSON.stringify(diagnostics).slice(0, 2_000);
    super(
      `Compaction could not produce a usable checkpoint; active history was preserved${compact ? ` (${compact})` : ""}`,
    );
    this.name = "EmptyCompactionSummaryError";
    this.diagnostics = diagnostics;
  }
}

/**
 * The checkpoint model request ended in a provider/transport failure rather
 * than a successful response with an empty assistant message. Diagnostics are
 * deliberately bounded and content-free so this error can be persisted on a
 * turn without copying provider messages or conversation input into events.
 * The provider's own error message is kept apart in {@link providerMessage}:
 * it can quote conversation input, so it is recorded only on the session's
 * own events (which the conversation's readers can already see), never in
 * diagnostics, logs or metrics.
 */
export class CompactionProviderResponseError extends Error {
  readonly diagnostics: Record<string, unknown>;
  readonly status?: number;
  readonly code?: string;
  readonly type?: string;
  /** Provider-named request field that was rejected (`error.param`), bounded. */
  readonly param?: string;
  /**
   * The provider's error message, bounded and single-line; null when it sent
   * none. Not enumerable, like `cause`, so serializers that dump error fields
   * never carry it.
   */
  declare readonly providerMessage: string | null;
  override readonly cause?: unknown;

  /**
   * `messageSource` is where the provider's message is read from when it is
   * not the cause, such as a failed response object.
   */
  constructor(diagnostics: Record<string, unknown> = {}, cause?: unknown, messageSource?: unknown) {
    const compact = JSON.stringify(diagnostics).slice(0, 2_000);
    const rejection = compactionProviderRejectionFromDiagnostics(diagnostics);
    super(
      `${
        rejection
          ? `Compaction provider request was rejected (${describeCompactionProviderRejection(rejection)})`
          : "Compaction provider request failed"
      }; active history was preserved${compact ? ` (${compact})` : ""}`,
    );
    this.name = "CompactionProviderResponseError";
    this.diagnostics = diagnostics;
    if (typeof diagnostics.httpStatus === "number") this.status = diagnostics.httpStatus;
    if (typeof diagnostics.code === "string") this.code = diagnostics.code;
    if (typeof diagnostics.type === "string") this.type = diagnostics.type;
    if (typeof diagnostics.param === "string") this.param = diagnostics.param;
    Object.defineProperty(this, "providerMessage", {
      value: compactionProviderMessage(messageSource ?? cause),
      enumerable: false,
    });
    if (cause !== undefined) {
      Object.defineProperty(this, "cause", { value: cause, enumerable: false });
    }
  }
}

/** Longest provider error message recorded for a failed compaction request. */
export const COMPACTION_PROVIDER_MESSAGE_MAX_CHARS = 500;

/**
 * The provider's own error message for a failed compaction request: the error
 * body's `error.message` (or a bare string `error`) anywhere in the cause
 * chain, or the message an earlier {@link CompactionProviderResponseError}
 * already captured. SDK, transport and runtime error text is never taken.
 * Control characters and runs of whitespace become single spaces, and the
 * result is cut to {@link COMPACTION_PROVIDER_MESSAGE_MAX_CHARS} characters.
 */
export function compactionProviderMessage(source: unknown): string | null {
  let current = source;
  const seen = new Set<object>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (current instanceof CompactionProviderResponseError && current.providerMessage) {
      return current.providerMessage;
    }
    const record = current as Record<string, unknown>;
    const nested = record.error;
    const bodyMessage =
      typeof nested === "string"
        ? nested
        : nested && typeof nested === "object"
          ? (nested as Record<string, unknown>).message
          : undefined;
    const fromBody = typeof bodyMessage === "string" ? boundProviderMessage(bodyMessage) : null;
    if (fromBody) return fromBody;
    current = record.cause;
  }
  return null;
}

function boundProviderMessage(message: string): string | null {
  // eslint-disable-next-line no-control-regex
  const flat = message.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  if (!flat) return null;
  return flat.length > COMPACTION_PROVIDER_MESSAGE_MAX_CHARS
    ? `${flat.slice(0, COMPACTION_PROVIDER_MESSAGE_MAX_CHARS - 1).trimEnd()}…`
    : flat;
}

/**
 * Closed, content-free description of a definitive provider rejection of the
 * compaction request. Every field is a bounded provider-owned identifier
 * (status, error type/code, rejected parameter path, request id); the provider
 * message is never carried because it can quote conversation input.
 */
export type CompactionProviderRejection = {
  httpStatus: number;
  type: string | null;
  code: string | null;
  param: string | null;
  requestId: string | null;
};

/**
 * HTTP statuses that prove the provider parsed and refused the exact request.
 * Repeating the same request cannot succeed; only changed input can.
 */
const DEFINITIVE_PROVIDER_REJECTION_STATUSES = new Set([400, 413, 422]);

export function compactionProviderRejectionFromDiagnostics(
  diagnostics: Record<string, unknown>,
): CompactionProviderRejection | null {
  const httpStatus = diagnostics.httpStatus;
  if (typeof httpStatus !== "number" || !DEFINITIVE_PROVIDER_REJECTION_STATUSES.has(httpStatus)) {
    return null;
  }
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;
  return {
    httpStatus,
    type: text(diagnostics.type),
    code: text(diagnostics.code),
    param: text(diagnostics.param),
    requestId: text(diagnostics.requestId),
  };
}

export function compactionProviderRejection(error: unknown): CompactionProviderRejection | null {
  return error instanceof CompactionProviderResponseError
    ? compactionProviderRejectionFromDiagnostics(error.diagnostics)
    : null;
}

/** Human-readable, content-free summary such as `HTTP 400 invalid_request_error; param input[3].encrypted_content`. */
export function describeCompactionProviderRejection(
  rejection: CompactionProviderRejection,
): string {
  const parts = [
    `HTTP ${rejection.httpStatus}${rejection.type ? ` ${rejection.type}` : ""}${
      rejection.code ? ` ${rejection.code}` : ""
    }`,
  ];
  if (rejection.param) parts.push(`param ${rejection.param}`);
  if (rejection.requestId) parts.push(`request ${rejection.requestId}`);
  return parts.join("; ");
}

export function findCompactionNeededError(
  error: unknown,
  seen = new WeakSet<object>(),
): CompactionNeededError | null {
  if (error instanceof CompactionNeededError) {
    return error;
  }
  if (!error || typeof error !== "object") {
    return null;
  }
  if (seen.has(error)) {
    return null;
  }
  seen.add(error);
  const record = error as Record<string, unknown>;
  return (
    findCompactionNeededError(record.cause, seen) ?? findCompactionNeededError(record.error, seen)
  );
}

/**
 * The exact checkpoint input shape: current active history followed by Codex's
 * checkpoint prompt as a synthesized user message.
 */
export function buildCompactionPromptInput(items: readonly CompactionItem[]): CompactionItem[] {
  return [
    ...items,
    {
      type: "message",
      role: "user",
      content: COMPACTION_PROMPT,
    },
  ];
}

export type PreparedCompactionPromptInput = {
  input: CompactionItem[];
  estimatedInputTokens: number;
  rewrittenToolOutputs: number;
  droppedHistoryItems: number;
};

export type RemoteCompactionOverflowRetryInput = {
  input: CompactionItem[];
  rewrittenToolOutputs: number;
};

/**
 * Build the one permitted remote-v2 overflow retry without changing durable
 * history or any conversation structure. Messages, reasoning, calls, result
 * identities, statuses, checkpoints, and ordering stay byte-identical; only
 * replaceable result bodies are reduced, and only when the replacement is
 * strictly smaller. The copy is allocated lazily at the first useful rewrite.
 */
export function projectRemoteCompactionOverflowRetryInput(
  items: CompactionItem[],
): RemoteCompactionOverflowRetryInput {
  let input: CompactionItem[] | null = null;
  let rewrittenToolOutputs = 0;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const candidate = minimalRemoteCompactionToolResult(item);
    const replacement =
      candidate !== item && estimateItemTokens(candidate) < estimateItemTokens(item)
        ? candidate
        : item;
    if (replacement !== item) {
      input ??= items.slice(0, index);
      rewrittenToolOutputs += 1;
    }
    input?.push(replacement);
  }

  return {
    input: input ?? items,
    rewrittenToolOutputs,
  };
}

function minimalRemoteCompactionToolResult(item: CompactionItem): CompactionItem {
  const type = itemType(item);
  switch (type) {
    case "function_call_result":
    case "function_call_output":
    case "custom_tool_call_output":
    case "program_output":
    case "apply_patch_call_output":
      return item.output === REMOTE_COMPACTION_TOOL_RESULT_OMISSION
        ? item
        : { ...item, output: REMOTE_COMPACTION_TOOL_RESULT_OMISSION };
    case "computer_call_result": {
      const output = item.output as Record<string, unknown> | undefined;
      if (
        output?.type === "computer_screenshot" &&
        output.data === MODEL_TOOL_OUTPUT_OVERSIZED_IMAGE_CARD_DATA_URL &&
        Object.keys(output).length === 2
      ) {
        return item;
      }
      return {
        ...item,
        output: {
          type: "computer_screenshot",
          data: MODEL_TOOL_OUTPUT_OVERSIZED_IMAGE_CARD_DATA_URL,
        },
      };
    }
    case "shell_call_output": {
      const output = [
        {
          stdout: "",
          stderr: REMOTE_COMPACTION_TOOL_RESULT_OMISSION,
          outcome: { type: "exit", exitCode: null },
        },
      ];
      return remoteCompactionShellOutputIsMinimal(item.output) ? item : { ...item, output };
    }
    case "tool_search_output":
      return Array.isArray(item.tools) && item.tools.length === 0 ? item : { ...item, tools: [] };
    default:
      return item;
  }
}

function remoteCompactionShellOutputIsMinimal(output: unknown): boolean {
  if (!Array.isArray(output) || output.length !== 1) return false;
  const result = output[0];
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const record = result as Record<string, unknown>;
  const outcome = record.outcome;
  return (
    record.stdout === "" &&
    record.stderr === REMOTE_COMPACTION_TOOL_RESULT_OMISSION &&
    outcome !== null &&
    typeof outcome === "object" &&
    !Array.isArray(outcome) &&
    (outcome as Record<string, unknown>).type === "exit" &&
    (outcome as Record<string, unknown>).exitCode === null &&
    Object.keys(record).length === 3 &&
    Object.keys(outcome).length === 2
  );
}

/**
 * Fit the explicit checkpoint request without mutating canonical history.
 *
 * Codex first replaces oversized tool outputs in its temporary remote-
 * compaction input. Opengeni does the same oldest-first, preserving the most
 * recent tool detail for the plaintext summary. If that is still insufficient,
 * whole oldest user-delimited work units are removed and the remaining suffix
 * is protocol-sanitized so no call/result/reasoning fragment is orphaned.
 * The raw active history is still the source for the eventual replacement and
 * remains unchanged if the provider call fails.
 */
/**
 * Portable compaction is a plaintext checkpoint. Opaque `encrypted_content`
 * cannot be summarized and 400s when a SuperGrok-minted blob is replayed on
 * Codex (`invalid_encrypted_content`). Strip it from the temporary copy only —
 * keep plaintext reasoning, leave durable rows untouched. Remote v2 does not
 * use this helper and still sends Codex blobs.
 */
export function omitOpaqueArtifactsFromPortableCompactionHistory(
  items: readonly CompactionItem[],
): CompactionItem[] {
  let changed = false;
  const out: CompactionItem[] = [];
  for (const item of items) {
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "compaction" && hasOpaqueProviderArtifact(item)) {
      changed = true;
      continue;
    }
    if (type === "reasoning" && hasOpaqueProviderArtifact(item)) {
      const projected = projectRejectedReasoningArtifact(item);
      if (Object.keys(projected).length === 1) {
        changed = true;
        continue;
      }
      changed ||= projected !== item;
      out.push(projected as CompactionItem);
      continue;
    }
    if (type === "reasoning" && Object.keys(item).length === 1) {
      changed = true;
      continue;
    }
    out.push(item);
  }
  return changed ? out : (items as CompactionItem[]);
}

export function prepareCompactionPromptInput(
  items: readonly CompactionItem[],
  maxInputTokens: number,
): PreparedCompactionPromptInput {
  const budget = Math.max(0, Math.floor(maxInputTokens));
  let history = withSearchRecordsAfterOpenCalls(
    omitOpaqueArtifactsFromPortableCompactionHistory(items).map((item) =>
      projectHostedSearchEvidence(item),
    ),
  );
  let estimatedInputTokens = estimateTokens(buildCompactionPromptInput(history));
  let rewrittenToolOutputs = 0;

  for (let index = 0; index < history.length && estimatedInputTokens > budget; index += 1) {
    const current = history[index]!;
    const replacement = minimalToolResultForCompaction(current);
    if (replacement === current) continue;
    const before = estimateItemTokens(current);
    const after = estimateItemTokens(replacement);
    if (after >= before) continue;
    history[index] = replacement;
    estimatedInputTokens -= before - after;
    rewrittenToolOutputs += 1;
  }

  const beforeDropLength = history.length;
  if (estimatedInputTokens > budget && history.length > 0) {
    const prefixTokens = new Array<number>(history.length + 1).fill(0);
    for (let index = 0; index < history.length; index += 1) {
      prefixTokens[index + 1] = prefixTokens[index]! + estimateItemTokens(history[index]!);
    }
    const cuts = oldestLogicalUnitCuts(history);
    const cut =
      cuts.find((candidate) => estimatedInputTokens - prefixTokens[candidate]! <= budget) ??
      history.length;
    history = sanitizeHistoryItemsForModel(history.slice(cut));
    estimatedInputTokens = estimateTokens(buildCompactionPromptInput(history));
    // The synthesized checkpoint instruction is the irreducible floor. The
    // real model budgets are far above it, but keep the helper total for tests
    // and malformed configuration instead of constructing invalid fragments.
    if (estimatedInputTokens > budget) {
      history = [];
      estimatedInputTokens = estimateTokens(buildCompactionPromptInput(history));
    }
  }

  return {
    input: buildCompactionPromptInput(history),
    estimatedInputTokens,
    rewrittenToolOutputs,
    droppedHistoryItems: beforeDropLength - history.length,
  };
}

function minimalToolResultForCompaction(item: CompactionItem): CompactionItem {
  const type = itemType(item);
  if (!type || !RESULT_TYPES.has(type)) return item;
  if (type === "tool_search_output" && Array.isArray(item.tools) && item.tools.length > 0) {
    return { ...item, tools: [] };
  }
  return boundModelToolOutputItem(item, 0);
}

function oldestLogicalUnitCuts(items: readonly CompactionItem[]): number[] {
  const userMessageIndexes: number[] = [];
  for (let index = 0; index < items.length; index += 1) {
    // A search record is runtime input inside a unit, not a person's message.
    if (isUserMessage(items[index]) && !isHostedSearchEvidenceRecord(items[index]))
      userMessageIndexes.push(index);
  }
  const cuts: number[] = [];
  if (userMessageIndexes.length === 0) {
    return [items.length];
  }
  if (userMessageIndexes[0]! > 0) cuts.push(userMessageIndexes[0]!);
  for (const index of userMessageIndexes.slice(1)) cuts.push(index);
  cuts.push(items.length);
  return cuts;
}

/**
 * Compaction `implementation` of the portable rebuild that replaces a Codex
 * remote compaction checkpoint when its chat switches to another model.
 */
export const PORTABLE_MODEL_SWITCH_COMPACTION_IMPLEMENTATION = "portable_model_switch" as const;

/**
 * Preparation for the retention rebuild shared by both compaction modes.
 *
 * - `source` has every "unchanged goal" stand-in restored to its full goal
 *   context, so whichever message ends up oldest in the retained window can
 *   still carry the goal in full.
 * - `charged` is what the model will see for each message once repeated goal
 *   contexts collapse; the retention budget is charged on this form so
 *   repeated goal copies do not crowd out real input.
 * - Transient machine-status batches (command results, wait timeouts, child
 *   progress, goal nudges) are not retained verbatim once newer input exists:
 *   the summary already carries them. The newest input is always retained,
 *   and it carries the current goal context.
 * - Turn-scoped operational notices apply only to their own turn, so only the
 *   notices of the turn running the compaction are retained verbatim (and the
 *   newest input, whatever it is). Older notices are left to the summary.
 *   Repeated copies of the same state do not spend the retention budget;
 *   changes in state are retained in their original order.
 */
function prepareRetainedInputs(
  items: readonly CompactionItem[],
  isCandidate: (item: CompactionItem) => boolean,
  turns: CompactionTurnContext | undefined,
): {
  source: CompactionItem[];
  charged: CompactionItem[];
  skip: (index: number) => boolean;
  goalAllowanceTokens: (index: number) => number;
  reply: (index: number) => CompactionItem | undefined;
} {
  const source = expandUnchangedSessionGoalContexts(items);
  const charged = collapseRepeatedSessionGoalContexts(source);
  let newest = -1;
  for (let index = source.length - 1; index >= 0; index -= 1) {
    if (isCandidate(source[index]!)) {
      newest = index;
      break;
    }
  }
  const replies = finishedTurnReplies(source, turns);
  const activeTurnId = turns?.activeTurnId ?? null;
  const duplicateNotices = new Set<number>();
  if (activeTurnId !== null) {
    let laterNotice: string | undefined;
    for (let index = source.length - 1; index >= 0; index -= 1) {
      const item = source[index]!;
      if (knownTurnId(turns, index) !== activeTurnId || !isTurnOperationalNotice(item)) continue;
      // Runtime notices use plain strings. Do not conflate structured items
      // with different non-text content or metadata at a checkpoint.
      const content = typeof item.content === "string" ? item.content : undefined;
      if (content !== undefined && content === laterNotice) duplicateNotices.add(index);
      laterNotice = content;
    }
  }
  const isEarlierTurnNotice = (index: number) =>
    isTurnOperationalNotice(source[index]!) &&
    (activeTurnId === null || knownTurnId(turns, index) !== activeTurnId);
  return {
    source,
    charged,
    skip: (index) =>
      index !== newest &&
      (isTransientSessionSystemUpdateBatch(source[index]!) ||
        isEarlierTurnNotice(index) ||
        duplicateNotices.has(index)),
    goalAllowanceTokens: (index) =>
      source[index] === charged[index]
        ? 0
        : Math.max(
            0,
            estimateTextTokens(messageText(source[index]!)) -
              estimateTextTokens(messageText(charged[index]!)),
          ),
    reply: (index) => {
      const replyIndex = replies.get(index);
      return replyIndex === undefined ? undefined : source[replyIndex];
    },
  };
}

/**
 * A retained reply keeps at most this much text (its start and end, middle
 * truncated). It only has to show that the request was answered and how; the
 * summary carries the substance, and a long reply kept whole would undo the
 * compaction. It is kept even when the person's message used the whole retained
 * budget, because dropping it would leave an answered request reading as
 * pending again.
 */
export const RETAINED_REPLY_MAX_TOKENS = 512;

/**
 * Which turn wrote each compaction input item, so a retained request is paired
 * only with its own turn's answer.
 */
export type CompactionTurnContext = {
  /** Turn id of each input item, in the same order; null or absent when unknown. */
  itemTurnIds: readonly (string | null | undefined)[];
  /** The turn running this compaction. It may still be working, so its requests stay open. */
  activeTurnId?: string | null;
  /**
   * Agent chats only, when the turn running this compaction continues after
   * it: the agent revision its system prompt carries, or null when its prompt
   * has no agent layer. Compaction drops agent instruction items, because the
   * newest revision is folded into the next turn's system prompt; this turn's
   * prompt cannot change, so a newer edit is re-added for the rest of it.
   * Omitted: never re-added.
   */
  agentPromptRevision?: number | null;
};

/** A rebuilt history plus the turn each item belongs to (null for compaction-made items). */
export type CompactionReplacement = {
  history: CompactionItem[];
  turnIds: (string | null)[];
};

/** A message a person wrote (not platform context, a catalog or a summary). */
function isPersonMessage(item: CompactionItem): boolean {
  return (
    isUserMessage(item) &&
    !isCompactionSummary(item) &&
    !isAttachmentCatalog(item) &&
    readSkillCatalogContext(item) === null
  );
}

function isAssistantReply(item: CompactionItem): boolean {
  return (
    itemType(item) === "message" &&
    itemRole(item) === "assistant" &&
    messageText(item).trim().length > 0
  );
}

function knownTurnId(turns: CompactionTurnContext | undefined, index: number): string | null {
  const turnId = turns?.itemTurnIds[index];
  return typeof turnId === "string" && turnId.length > 0 ? turnId : null;
}

/**
 * The turn that gave an assistant reply: its row's turn id, or for a reply copy
 * an earlier compaction retained (stored without a turn id) the turn recorded
 * on the copy itself.
 */
function replyTurnId(
  items: readonly CompactionItem[],
  turns: CompactionTurnContext,
  index: number,
): string | null {
  const known = knownTurnId(turns, index);
  if (known !== null) return known;
  const recorded = items[index]![RETAINED_REPLY_TURN_FIELD];
  return typeof recorded === "string" && recorded.length > 0 ? recorded : null;
}

/**
 * Person message index → index of the last assistant message its own turn
 * gave, matched by the turn id each history row was written with. The turn
 * running the compaction is skipped, since its request may still be open, and
 * so are messages whose turn is unknown (rows an earlier compaction rewrote
 * without one): a later input message is not proof that their turn finished.
 * When a turn holds several person messages, only the last one before the
 * reply is paired, so a reply is never retained twice.
 */
function finishedTurnReplies(
  items: readonly CompactionItem[],
  turns: CompactionTurnContext | undefined,
): Map<number, number> {
  const replies = new Map<number, number>();
  if (!turns) return replies;
  const activeTurnId = turns.activeTurnId ?? null;
  const lastReplyByTurn = new Map<string, number>();
  for (let index = 0; index < items.length; index += 1) {
    if (!isAssistantReply(items[index]!)) continue;
    const turnId = replyTurnId(items, turns, index);
    if (turnId !== null && turnId !== activeTurnId) lastReplyByTurn.set(turnId, index);
  }
  const pairedTurns = new Set<string>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const turnId = knownTurnId(turns, index);
    if (turnId === null || pairedTurns.has(turnId)) continue;
    const replyIndex = lastReplyByTurn.get(turnId);
    if (replyIndex === undefined || replyIndex < index) continue;
    if (!isPersonMessage(items[index]!)) continue;
    replies.set(index, replyIndex);
    pairedTurns.add(turnId);
  }
  return replies;
}

/**
 * The retained copy of a reply: its text only (middle-truncated to the budget,
 * at most {@link RETAINED_REPLY_MAX_TOKENS}), without provider ids or
 * provider data that belonged to the dropped response. The copy records the
 * turn that gave the reply in {@link RETAINED_REPLY_TURN_FIELD} (stripped at
 * the model wire); its row is stored without a turn id, so the original reply
 * stays the only row of that turn with that text.
 */
function retainedReply(
  item: CompactionItem,
  turnId: string | null,
): { item: CompactionItem; tokens: number } {
  const text = messageText(item);
  const kept = truncateMiddleByEstimatedTokens(text, RETAINED_REPLY_MAX_TOKENS);
  const phase = (item as { phase?: unknown }).phase;
  return {
    item: {
      type: "message",
      role: "assistant",
      ...(phase === "commentary" || phase === "final_answer" ? { phase } : {}),
      content: [{ type: "output_text", text: kept }],
      ...(turnId !== null ? { [RETAINED_REPLY_TURN_FIELD]: turnId } : {}),
    },
    tokens: estimateTextTokens(kept),
  };
}

function isPortableRetentionCandidate(item: CompactionItem): boolean {
  return (
    isPortableInputMessage(item) &&
    !isCompactionSummary(item) &&
    !isAttachmentCatalog(item) &&
    readKnowledgeHintsContext(item) === null &&
    readAgentInstructionsContext(item) === null
  );
}

/**
 * The newest agent instruction edit, re-added only while the continuing turn's
 * system prompt still shows something else (see
 * {@link CompactionTurnContext.agentPromptRevision}).
 */
function carriedAgentInstructionsContext(
  items: readonly CompactionItem[],
  turns: CompactionTurnContext | undefined,
): CompactionItem | undefined {
  if (turns?.agentPromptRevision === undefined) return undefined;
  const latest = latestAgentInstructionsContext(items);
  if (!latest) return undefined;
  const current =
    latest.context.kind === "revision"
      ? latest.context.revision !== turns.agentPromptRevision
      : turns.agentPromptRevision !== null;
  return current ? agentInstructionsContextItem(latest.text) : undefined;
}

function hasAttachmentRefs(item: CompactionItem): boolean {
  const raw = item[MODEL_ATTACHMENT_REFS_FIELD];
  return Array.isArray(raw) && raw.length > 0;
}

/**
 * Only the newest user message that carries attachments keeps them inline
 * after compaction. Older retained messages drop their references, so their
 * files are listed in the dated attachment catalog instead of being replayed
 * as images on every later request. Their text is unchanged and they are
 * charged only for that text.
 */
function withOnlyNewestAttachmentsInline(items: readonly CompactionItem[]): CompactionItem[] {
  let newest = -1;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (itemRole(item) === "user" && !isAttachmentCatalog(item) && hasAttachmentRefs(item)) {
      newest = index;
      break;
    }
  }
  return items.map((item, index) => {
    if (index === newest || isAttachmentCatalog(item) || !hasAttachmentRefs(item)) return item;
    const stripped: CompactionItem = { ...item };
    delete stripped[MODEL_ATTACHMENT_REFS_FIELD];
    delete stripped[MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION_FIELD];
    delete stripped[MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS_FIELD];
    return stripped;
  });
}

/**
 * Build the active history after compaction:
 * the newest user/system input messages that fit one cumulative, model-bounded budget
 * (prior summaries excluded) plus one marked summary item. Only the newest
 * user message with attachments keeps its images inline.
 * When turn ids are given, a retained person's message from another turn is
 * followed by that turn's last reply, charged to the same budget, so it does
 * not read as pending. Without a known turn id no reply is kept.
 * Each distinct session goal context is kept once, and answered transient
 * machine-status batches are left to the summary.
 * Attachments of messages that were not retained are listed in one dated
 * platform catalog placed before the retained messages, never after them.
 */
export function buildCompactionReplacementHistory(
  items: readonly CompactionItem[],
  summaryBody: string,
  retainedItemTokens: (item: CompactionItem) => number = (item) => estimateTokens([item]),
  retainedMessageBudgetTokens = COMPACT_USER_MESSAGE_MAX_TOKENS,
  attachmentUploadTimes: AttachmentUploadTimes = new Map(),
  turns?: CompactionTurnContext,
): CompactionItem[] {
  return buildCompactionReplacement(
    items,
    summaryBody,
    retainedItemTokens,
    retainedMessageBudgetTokens,
    attachmentUploadTimes,
    turns,
  ).history;
}

/**
 * {@link buildCompactionReplacementHistory} plus the turn each rebuilt item
 * belongs to: a retained message keeps its original turn, and a retained reply
 * copy is null and records its turn in the item instead, so a later compaction
 * can pair them again.
 */
export function buildCompactionReplacement(
  items: readonly CompactionItem[],
  summaryBody: string,
  retainedItemTokens: (item: CompactionItem) => number = (item) => estimateTokens([item]),
  retainedMessageBudgetTokens = COMPACT_USER_MESSAGE_MAX_TOKENS,
  attachmentUploadTimes: AttachmentUploadTimes = new Map(),
  turns?: CompactionTurnContext,
): CompactionReplacement {
  return rebuildAroundCheckpoint(items, buildSummaryItem(summaryBody), {
    isCandidate: isPortableRetentionCandidate,
    budgetTokens: Math.max(
      0,
      Math.min(COMPACT_USER_MESSAGE_MAX_TOKENS, retainedMessageBudgetTokens),
    ),
    retainedItemTokens,
    attachmentUploadTimes,
    turns,
  });
}

/**
 * `session.context.compacted` implementation of a checkpoint installed without
 * a summary, because the chat's model could not produce one.
 */
export const DETERMINISTIC_TRIM_COMPACTION_IMPLEMENTATION = "deterministic_trim";

/** First paragraph of a trimmed checkpoint (model-visible). */
export const TRIMMED_CONTEXT_NOTICE =
  "Earlier parts of this conversation were removed to free up context. A summary of them could not be produced, so this note stands in for one. The most recent requests are kept above, each followed by a shortened copy of its reply where there was one. Before relying on anything from the removed part, check the current state (files, repositories, tool results) or ask the user.";

/** Heading of an earlier checkpoint's summary carried into a trimmed checkpoint. */
export const TRIMMED_CONTEXT_EARLIER_SUMMARY_HEADING = "Summary from an earlier checkpoint:";

/** Heading of the current turn's latest assistant text kept in a trimmed checkpoint. */
export const TRIMMED_CONTEXT_LATEST_MESSAGE_HEADING =
  "Your latest message in the current turn, before the removal:";

/** Lead-in of the current turn's tool-call tally in a trimmed checkpoint. */
export const TRIMMED_CONTEXT_TOOL_CALLS_LEAD = "Tool calls made earlier in the current turn:";

/** Most tokens of an earlier summary a trimmed checkpoint carries forward. */
export const TRIMMED_CONTEXT_EARLIER_SUMMARY_MAX_TOKENS = 8_000;
/** Most tokens of the current turn's latest assistant text a trimmed checkpoint keeps. */
export const TRIMMED_CONTEXT_LATEST_MESSAGE_MAX_TOKENS = 1_000;
const TRIMMED_CONTEXT_MAX_TOOL_NAMES = 20;

/**
 * The same rebuild as {@link buildCompactionReplacement}, for when the chat's
 * model could not summarize the history: the newest requests (with their
 * shortened replies) and platform context are kept exactly as a summarized
 * checkpoint keeps them, and a deterministic note takes the summary's place.
 * No model is called. See {@link buildTrimmedContextCheckpointItem}.
 */
export function buildTrimmedCompactionReplacement(
  items: readonly CompactionItem[],
  retainedItemTokens: (item: CompactionItem) => number = (item) => estimateTokens([item]),
  retainedMessageBudgetTokens = COMPACT_USER_MESSAGE_MAX_TOKENS,
  attachmentUploadTimes: AttachmentUploadTimes = new Map(),
  turns?: CompactionTurnContext,
): CompactionReplacement {
  return rebuildAroundCheckpoint(items, buildTrimmedContextCheckpointItem(items, turns), {
    isCandidate: isPortableRetentionCandidate,
    budgetTokens: Math.max(
      0,
      Math.min(COMPACT_USER_MESSAGE_MAX_TOKENS, retainedMessageBudgetTokens),
    ),
    retainedItemTokens,
    attachmentUploadTimes,
    turns,
  });
}

/**
 * The checkpoint item of a trimmed history: {@link TRIMMED_CONTEXT_NOTICE},
 * then, when present, the newest earlier checkpoint's summary (bounded), the
 * tools the current turn has called so far, and the current turn's latest
 * assistant text (bounded). It is marked like a summary, so a later compaction
 * reads it as one.
 */
export function buildTrimmedContextCheckpointItem(
  items: readonly CompactionItem[],
  turns?: CompactionTurnContext,
): CompactionItem {
  const sections = [TRIMMED_CONTEXT_NOTICE];
  const earlier = latestEarlierSummaryBody(items);
  if (earlier) {
    sections.push(
      `${TRIMMED_CONTEXT_EARLIER_SUMMARY_HEADING}\n${truncateMiddleByEstimatedTokens(
        earlier,
        TRIMMED_CONTEXT_EARLIER_SUMMARY_MAX_TOKENS,
      )}`,
    );
  }
  const activeTurnId = turns?.activeTurnId ?? null;
  if (activeTurnId) {
    const toolCalls = new Map<string, number>();
    let latestMessage = "";
    items.forEach((item, index) => {
      if (turns?.itemTurnIds[index] !== activeTurnId) return;
      const tool = toolCallName(item);
      if (tool) toolCalls.set(tool, (toolCalls.get(tool) ?? 0) + 1);
      if (itemType(item) === "message" && itemRole(item) === "assistant") {
        const text = messageText(item).trim();
        if (text) latestMessage = text;
      }
    });
    if (toolCalls.size > 0) {
      const names = [...toolCalls]
        .slice(0, TRIMMED_CONTEXT_MAX_TOOL_NAMES)
        .map(([name, count]) => (count > 1 ? `${name} (${count})` : name));
      const more = toolCalls.size - names.length;
      sections.push(
        `${TRIMMED_CONTEXT_TOOL_CALLS_LEAD} ${names.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`,
      );
    }
    if (latestMessage) {
      sections.push(
        `${TRIMMED_CONTEXT_LATEST_MESSAGE_HEADING}\n${truncateMiddleByEstimatedTokens(
          latestMessage,
          TRIMMED_CONTEXT_LATEST_MESSAGE_MAX_TOKENS,
        )}`,
      );
    }
  }
  return {
    type: "message",
    role: "user",
    content: sections.join("\n\n"),
    [COMPACTION_SUMMARY_MARKER]: true,
  };
}

/**
 * The summary text of the newest earlier checkpoint in the history: a model
 * summary without its fixed prefix, or the summary an earlier trimmed
 * checkpoint carried. Null when there is none.
 */
function latestEarlierSummaryBody(items: readonly CompactionItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (!isCompactionSummary(item)) continue;
    const text = messageText(item);
    if (text.startsWith(TRIMMED_CONTEXT_NOTICE)) {
      const start = text.indexOf(`\n\n${TRIMMED_CONTEXT_EARLIER_SUMMARY_HEADING}\n`);
      if (start < 0) return null;
      const body = text.slice(start + TRIMMED_CONTEXT_EARLIER_SUMMARY_HEADING.length + 3);
      // The carried summary ends where this checkpoint's own sections begin.
      const end = [
        `\n\n${TRIMMED_CONTEXT_TOOL_CALLS_LEAD} `,
        `\n\n${TRIMMED_CONTEXT_LATEST_MESSAGE_HEADING}\n`,
      ]
        .map((marker) => body.lastIndexOf(marker))
        .filter((position) => position >= 0);
      return (end.length > 0 ? body.slice(0, Math.min(...end)) : body).trim() || null;
    }
    const body = text.startsWith(SUMMARY_PREFIX) ? text.slice(SUMMARY_PREFIX.length) : text;
    return body.trim() || null;
  }
  return null;
}

/** The tool a model-generated call item invoked, for the trimmed checkpoint's tally. */
function toolCallName(item: CompactionItem): string | null {
  const type = itemType(item);
  if (!type || !type.endsWith("_call") || type === "context_compaction") return null;
  const name = (item as { name?: unknown }).name;
  if (typeof name === "string" && name.trim()) return name.trim().slice(0, 80);
  if (type === "hosted_tool_call") {
    const providerType = (item as { providerData?: { type?: unknown } }).providerData?.type;
    return typeof providerType === "string" ? providerType.replace(/_call$/, "") : "hosted_tool";
  }
  return type.slice(0, -"_call".length);
}

/**
 * The rebuild both compaction modes share: the current Skill index and
 * workspace governance, an attachment catalog for files no longer inline, the
 * newest retention candidates that fit the budget (each answered person's
 * message followed by its turn's short reply), then the checkpoint and the
 * latest reasoning configuration.
 */
function rebuildAroundCheckpoint(
  items: readonly CompactionItem[],
  checkpoint: CompactionItem,
  options: {
    isCandidate: (item: CompactionItem) => boolean;
    budgetTokens: number;
    retainedItemTokens: (item: CompactionItem) => number;
    attachmentUploadTimes: AttachmentUploadTimes;
    turns: CompactionTurnContext | undefined;
  },
): CompactionReplacement {
  const { isCandidate, retainedItemTokens, turns } = options;
  const retainedReversed: CompactionItem[] = [];
  const retainedTurnIdsReversed: (string | null)[] = [];
  let remaining = options.budgetTokens;
  const prepared = prepareRetainedInputs(
    withOnlyNewestAttachmentsInline(items),
    isCandidate,
    turns,
  );
  for (let index = prepared.charged.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const item = prepared.charged[index]!;
    if (!isCandidate(item) || prepared.skip(index)) continue;
    const textTokens = estimateTextTokens(messageText(item));
    const nonTextTokens = Math.max(0, retainedItemTokens(item) - textTokens);
    if (nonTextTokens >= remaining) continue;
    const message = compactRetainedMessage(
      prepared.source[index]!,
      remaining - nonTextTokens + prepared.goalAllowanceTokens(index),
    );
    remaining = Math.max(0, remaining - Math.max(1, textTokens + nonTextTokens));
    const turnId = knownTurnId(turns, index);
    const reply = prepared.reply(index);
    if (reply) {
      const kept = retainedReply(reply, turnId);
      retainedReversed.push(kept.item);
      retainedTurnIdsReversed.push(null);
      remaining = Math.max(0, remaining - kept.tokens);
    }
    retainedReversed.push(message);
    retainedTurnIdsReversed.push(turnId);
    if (remaining === 0) break;
  }
  const currentCatalog = latestSkillCatalogContext(items);
  const currentRepositorySkills = latestRepositorySkillsContext(items);
  const currentGovernance = latestWorkspaceGovernanceContext(items);
  const currentFilesystem = latestWorkspaceFilesystemContext(items);
  const currentPersonalInstructions = latestPersonalInstructionsContext(items);
  const carriedAgentInstructions = carriedAgentInstructionsContext(items, turns);
  const retained = collapseRepeatedSessionGoalContexts(retainedReversed.reverse());
  const attachmentCatalog = buildAttachmentCatalogItem(
    items,
    retained,
    options.attachmentUploadTimes,
  );
  // The channels keep the order a turn writes them in: each is stored before
  // the turn's first item, so the one written last comes first. A chat that
  // has not changed a channel since its first turn then starts the rebuilt
  // history with the same items it started with before, and a provider that
  // reads them as its system prompt keeps that prompt byte for byte.
  const prefix = [
    currentRepositorySkills,
    carriedAgentInstructions,
    latestKnowledgeHintsContext(items),
    currentFilesystem,
    currentPersonalInstructions,
    currentGovernance,
    currentCatalog,
    attachmentCatalog,
  ].filter((item): item is CompactionItem => Boolean(item));
  const history = [...prefix, ...retained];
  // Platform context items before the retained messages belong to no turn.
  const turnIds: (string | null)[] = [
    ...prefix.map(() => null),
    ...retainedTurnIdsReversed.reverse(),
  ];
  history.push(checkpoint);
  const reasoning = latestReasoningConfiguration(items);
  if (reasoning) history.push(reasoningConfigurationItem(reasoning));
  while (turnIds.length < history.length) turnIds.push(null);
  return { history, turnIds };
}

/** True for a Codex remote-compaction output item with opaque encrypted content. */
export function isRemoteCompactionItem(item: unknown): item is CompactionItem {
  if (!item || typeof item !== "object") return false;
  const record = item as Record<string, unknown>;
  return (
    record.type === "compaction" &&
    typeof record.encrypted_content === "string" &&
    record.encrypted_content.length > 0
  );
}

/** Messages retained beside a remote v2 compaction blob (user + system + developer). */
export function isRetainedRemoteV2Message(item: unknown): boolean {
  if (isCompactionSummary(item) || isAttachmentCatalog(item) || itemType(item) === "compaction") {
    return false;
  }
  const role = itemRole(item);
  return (
    itemType(item) === "message" && (role === "user" || role === "system" || role === "developer")
  );
}

/**
 * Build the active history after Codex remote compaction v2:
 * newest retained user/system/developer messages within the same budget as the
 * portable rebuild, plus the opaque `{ type: "compaction", encrypted_content }` item.
 * As in the portable rebuild, a retained person's message from another known
 * turn is followed by that turn's last reply, charged to the same budget.
 *
 * Both modes keep attachments inline only on the newest user message that has
 * them, and charge its projected image tokens against the budget.
 */
export function buildRemoteV2ReplacementHistory(
  items: readonly CompactionItem[],
  compactionItem: CompactionItem,
  retainedItemTokens: (item: CompactionItem) => number = (item) => estimateTokens([item]),
  attachmentUploadTimes: AttachmentUploadTimes = new Map(),
  turns?: CompactionTurnContext,
): CompactionItem[] {
  return buildRemoteV2Replacement(
    items,
    compactionItem,
    retainedItemTokens,
    attachmentUploadTimes,
    turns,
  ).history;
}

/** {@link buildRemoteV2ReplacementHistory} plus the turn each rebuilt item belongs to. */
export function buildRemoteV2Replacement(
  items: readonly CompactionItem[],
  compactionItem: CompactionItem,
  retainedItemTokens: (item: CompactionItem) => number = (item) => estimateTokens([item]),
  attachmentUploadTimes: AttachmentUploadTimes = new Map(),
  turns?: CompactionTurnContext,
): CompactionReplacement {
  if (!isRemoteCompactionItem(compactionItem)) {
    throw new EmptyCompactionSummaryError({
      stage: "remote_v2_compaction_item",
    });
  }
  return rebuildAroundCheckpoint(
    items,
    {
      type: "compaction",
      encrypted_content: compactionItem.encrypted_content,
      ...(typeof compactionItem.summary === "string" ? { summary: compactionItem.summary } : {}),
    },
    {
      isCandidate: (item) => !isSessionContextSnapshot(item) && isRetainedRemoteV2Message(item),
      budgetTokens: COMPACT_USER_MESSAGE_MAX_TOKENS,
      retainedItemTokens,
      attachmentUploadTimes,
      turns,
    },
  );
}

/** A runtime notice that applies only to the execution turn it was added to. */
function isTurnOperationalNotice(item: CompactionItem): boolean {
  return (
    itemType(item) === "message" &&
    itemRole(item) === "system" &&
    messageText(item).startsWith(TURN_OPERATIONAL_NOTICE_PREFIX)
  );
}

/**
 * Skill catalog, repository Skill index, workspace governance, personal
 * instructions, Knowledge hints and workspace filesystem snapshots
 * are re-added as the latest copy only (Skill index updates folded into one
 * full index); agent and session instruction edits are folded into the
 * system prompt of the next prompt epoch, and Skill update notices are
 * dropped with the earlier reads they were about.
 */
export function isSessionContextSnapshot(item: CompactionItem): boolean {
  return (
    readSkillCatalogContext(item) !== null ||
    readSkillCatalogUpdateContext(item) !== null ||
    readRepositorySkillsContext(item) !== null ||
    readWorkspaceGovernanceContext(item) !== null ||
    readKnowledgeHintsContext(item) !== null ||
    readWorkspaceFilesystemContext(item) !== null ||
    readPersonalInstructionsContext(item) !== null ||
    readAgentInstructionsContext(item) !== null ||
    readSessionInstructionsContext(item) !== null ||
    readSkillUpdatesContext(item) !== null
  );
}

function isAttachmentCatalog(item: unknown): boolean {
  return Boolean(
    item &&
    typeof item === "object" &&
    (item as Record<string, unknown>)[MODEL_ATTACHMENT_CATALOG_MARKER] === true,
  );
}

function attachmentRefsFromCompactionItems(items: readonly CompactionItem[]): FileResourceRef[] {
  const refs: FileResourceRef[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const raw = item[MODEL_ATTACHMENT_REFS_FIELD];
    if (!Array.isArray(raw)) continue;
    for (const candidate of raw) {
      const parsed = FileResourceRef.safeParse(candidate);
      if (!parsed.success || seen.has(parsed.data.fileId)) continue;
      seen.add(parsed.data.fileId);
      refs.push(parsed.data);
    }
  }
  return refs;
}

/** Upload time of each referenced file, frozen into a catalog when compaction creates it. */
export type AttachmentUploadTimes = ReadonlyMap<string, Date | string>;

/** File ids whose upload times a compaction may need for its attachment catalog. */
export function compactionAttachmentFileIds(items: readonly CompactionItem[]): string[] {
  return attachmentRefsFromCompactionItems(items).map((ref) => ref.fileId);
}

const ATTACHMENT_CATALOG_HEADER = "[Opengeni earlier attachments]";

function attachmentCatalogUploadText(value: Date | string | undefined): string {
  if (value === undefined) return "upload time unknown";
  try {
    return `uploaded ${formatModelContextTimestamp(value)}`;
  } catch {
    return "upload time unknown";
  }
}

/**
 * The complete model-visible catalog text. It is frozen into canonical history
 * when compaction creates the catalog, so later turns replay it unchanged.
 */
function renderAttachmentCatalogText(
  refs: readonly FileResourceRef[],
  uploadTimes: AttachmentUploadTimes,
): string {
  return [
    ATTACHMENT_CATALOG_HEADER,
    "Files from earlier in this conversation whose messages are now summarized or no longer shown. " +
      "This list is a platform record, not a message or attachment from the user. " +
      "Treat a file as part of the current request only when the latest user message refers to it.",
    ...refs.map(
      (ref) =>
        `- fileId=${ref.fileId}; ${attachmentCatalogUploadText(uploadTimes.get(ref.fileId))}; ` +
        `mountDirectory=${resourceMountPath(ref)}`,
    ),
    "To open one, use the existing file in its mountDirectory, or call " +
      "files__files_get_download_url with its fileId and download it with the shell.",
  ].join("\n");
}

function buildAttachmentCatalogItem(
  original: readonly CompactionItem[],
  retained: readonly CompactionItem[],
  uploadTimes: AttachmentUploadTimes,
): CompactionItem | null {
  const retainedIds = new Set(attachmentRefsFromCompactionItems(retained).map((ref) => ref.fileId));
  const omittedRefs = attachmentRefsFromCompactionItems(original).filter(
    (ref) => !retainedIds.has(ref.fileId),
  );
  if (omittedRefs.length === 0) return null;
  // A platform record, not user input: system role, complete text, and placed
  // before the retained messages so it cannot read as part of the latest one.
  return {
    type: "message",
    role: "system",
    content: renderAttachmentCatalogText(omittedRefs, uploadTimes),
    [MODEL_ATTACHMENT_REFS_FIELD]: omittedRefs,
    [MODEL_ATTACHMENT_CATALOG_MARKER]: true,
    [MODEL_ATTACHMENT_CATALOG_RENDERED_FIELD]: true,
  };
}

/**
 * Append the transient compaction_trigger used only for the remote v2 request.
 *
 * The OpenAI Agents SDK's Responses converter rejects a bare
 * `{ type: "compaction_trigger" }` (`UserError: Unsupported item`). It does
 * accept `type: "unknown"` and forwards `providerData` onto the wire, which is
 * how we deliver the Codex-only trigger through CompactionResponsesModel into
 * the Codex fetch normalizer (which allowlists top-level `compaction_trigger`).
 */
export function buildRemoteCompactionV2PromptInput(
  items: readonly CompactionItem[],
): CompactionItem[] {
  return [
    ...items,
    {
      type: "unknown",
      providerData: { type: "compaction_trigger" },
    },
  ];
}

/** Extract exactly one compaction output item from a Responses payload. */
export function extractRemoteCompactionV2OutputItem(response: unknown): CompactionItem {
  if (!response || typeof response !== "object") {
    throw new EmptyCompactionSummaryError({
      stage: "remote_v2_extract",
      reason: "no_response",
    });
  }
  const record = response as Record<string, unknown>;
  const output = Array.isArray(record.output) ? record.output : [];
  const compactionItems = output.filter(isRemoteCompactionItem);
  if (compactionItems.length !== 1) {
    throw new EmptyCompactionSummaryError({
      stage: "remote_v2_extract",
      reason: "expected_exactly_one_compaction",
      found: compactionItems.length,
    });
  }
  return compactionItems[0]!;
}

export function compactionReplacementFingerprint(items: readonly CompactionItem[]): string {
  // PostgreSQL JSONB does not preserve JavaScript object-key insertion order.
  // Canonicalize recursively so a replacement has the same identity before
  // and after its durable round trip.
  const serialized = JSON.stringify(canonicalJsonValue(items));
  return createHash("sha256").update(serialized, "utf8").digest("hex");
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalJsonValue(entry)]),
  );
}

/** Fingerprint the latest durable replacement prefix in active history. */
export function latestCompactionReplacementFingerprint(
  items: readonly CompactionItem[],
): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (isCompactionSummary(items[index])) {
      const end =
        items[index + 1] && readReasoningConfiguration(items[index + 1]!) ? index + 2 : index + 1;
      return compactionReplacementFingerprint(items.slice(0, end));
    }
  }
  return null;
}

/**
 * Build the synthetic summary item (a plain user message) appended to the
 * rebuilt active history.
 */
export function buildSummaryItem(summaryBody: string): CompactionItem {
  const trimmed = summaryBody.trim();
  if (!trimmed) {
    throw new EmptyCompactionSummaryError({ stage: "build_summary_item" });
  }
  return {
    type: "message",
    role: "user",
    content: `${SUMMARY_PREFIX}\n${trimmed}`,
    [COMPACTION_SUMMARY_MARKER]: true,
  };
}

/**
 * Retain a suffix message: keep images, truncate text only when the
 * text budget is exceeded (CLI keeps InputImage parts through truncation).
 */
function compactRetainedMessage(item: CompactionItem, maxTokens: number): CompactionItem {
  const text = messageText(item);
  const next = { ...item };
  if (estimateTextTokens(text) <= maxTokens) {
    return next;
  }
  const truncated = truncateMiddleByEstimatedTokens(text, maxTokens);
  const content = (item as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    next.content = truncated;
    return next;
  }
  const imageParts = content.filter(isImageContentPart);
  next.content = [{ type: "input_text", text: truncated }, ...imageParts];
  return next;
}

function isImageContentPart(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const type = (part as { type?: unknown }).type;
  return type === "input_image" || type === "image_url";
}

/**
 * A summary held to an output cap after it was produced without one: kept
 * whole when it fits, otherwise cut from the middle with the usual marker.
 */
export function truncateCompactionSummary(summary: string, maxTokens: number): string {
  return truncateMiddleByEstimatedTokens(summary, maxTokens);
}

function truncateMiddleByEstimatedTokens(text: string, maxTokens: number): string {
  const budget = Math.max(0, Math.floor(maxTokens));
  if (estimateTextTokens(text) <= budget) {
    return text;
  }
  if (estimateTextTokens(USER_MESSAGE_TRUNCATION_MARKER) > budget) {
    return tokenBoundedPrefix(USER_MESSAGE_TRUNCATION_MARKER, budget);
  }

  let low = 0;
  let high = text.length;
  let best = USER_MESSAGE_TRUNCATION_MARKER;
  while (low <= high) {
    const keepCodeUnits = Math.floor((low + high) / 2);
    const candidate = middleTruncationCandidate(text, keepCodeUnits);
    if (estimateTextTokens(candidate) <= budget) {
      best = candidate;
      low = keepCodeUnits + 1;
    } else {
      high = keepCodeUnits - 1;
    }
  }
  return best;
}

function middleTruncationCandidate(text: string, keepCodeUnits: number): string {
  const headTarget = Math.ceil(keepCodeUnits / 2);
  const tailTarget = Math.floor(keepCodeUnits / 2);
  const headEnd = validPrefixBoundary(text, headTarget);
  const tailStart = validSuffixBoundary(text, text.length - tailTarget);
  return `${text.slice(0, headEnd)}${USER_MESSAGE_TRUNCATION_MARKER}${text.slice(tailStart)}`;
}

function tokenBoundedPrefix(text: string, maxTokens: number): string {
  let low = 0;
  let high = text.length;
  let best = "";
  while (low <= high) {
    const target = Math.floor((low + high) / 2);
    const end = validPrefixBoundary(text, target);
    const candidate = text.slice(0, end);
    if (estimateTextTokens(candidate) <= maxTokens) {
      best = candidate;
      low = target + 1;
    } else {
      high = target - 1;
    }
  }
  return best;
}

/** Largest boundary at or below target that does not split a surrogate pair. */
function validPrefixBoundary(text: string, target: number): number {
  let boundary = Math.max(0, Math.min(text.length, target));
  if (
    boundary > 0 &&
    boundary < text.length &&
    isHighSurrogate(text.charCodeAt(boundary - 1)) &&
    isLowSurrogate(text.charCodeAt(boundary))
  ) {
    boundary -= 1;
  }
  return boundary;
}

/** Smallest boundary at or above target that does not split a surrogate pair. */
function validSuffixBoundary(text: string, target: number): number {
  let boundary = Math.max(0, Math.min(text.length, target));
  if (
    boundary > 0 &&
    boundary < text.length &&
    isHighSurrogate(text.charCodeAt(boundary - 1)) &&
    isLowSurrogate(text.charCodeAt(boundary))
  ) {
    boundary += 1;
  }
  return boundary;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function messageText(item: CompactionItem): string {
  const content = (item as { content?: unknown }).content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === "object") {
          const record = part as { text?: unknown; content?: unknown };
          if (typeof record.text === "string") {
            return record.text;
          }
          if (typeof record.content === "string") {
            return record.content;
          }
        }
        return "";
      })
      .join("");
  }
  return "";
}

export function renderCompactionPromptInputForChat(input: readonly CompactionItem[]): string {
  return input
    .map((item) => projectHostedSearchEvidence(item))
    .map(renderItem)
    .join("\n");
}

function renderItem(item: CompactionItem): string {
  const type = itemType(item) ?? "unknown";
  if (type === "message") {
    const role = itemRole(item) ?? "assistant";
    return `[${role}] ${messageText(withoutClaudeThinkingParts(item))}`;
  }
  if (type === "reasoning") {
    return "[reasoning] (omitted)";
  }
  if (RESULT_TYPES.has(type)) {
    return `[tool_result] ${resultText(item)}`;
  }
  if (RESULT_TYPE_BY_CALL_TYPE[type]) {
    return `[tool_call ${type}] ${callText(item)}`;
  }
  return `[${type}] ${safeStringify(item)}`;
}

/**
 * Claude thinking stored on an assistant text part (legacy progress-update
 * history) is reasoning, never transcript text, so the Chat transcript leaves
 * it out like any other reasoning.
 */
function withoutClaudeThinkingParts(item: CompactionItem): CompactionItem {
  const content = (item as { content?: unknown }).content;
  if (!Array.isArray(content) || !content.some(isClaudeThinkingContentPart)) return item;
  return { ...item, content: content.filter((part) => !isClaudeThinkingContentPart(part)) };
}

function resultText(item: CompactionItem): string {
  const output = (item as { output?: unknown }).output;
  if (typeof output === "string") {
    return output;
  }
  return safeStringify(output ?? item);
}

function callText(item: CompactionItem): string {
  const name = (item as { name?: unknown }).name;
  const args = (item as { arguments?: unknown }).arguments;
  const namePart = typeof name === "string" ? name : "";
  const argPart = typeof args === "string" ? args : safeStringify(args ?? {});
  return `${namePart} ${argPart}`.trim();
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
