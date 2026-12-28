import { COMPACTION_SUMMARY_MARKER } from "@opengeni/contracts";
import { SUMMARY_PREFIX, USER_MESSAGE_TRUNCATION_MARKER } from "./constants";
import { EmptyCompactionSummaryError } from "./errors";
import { type CompactionItem, messageText } from "./items";
import { estimateTextTokens } from "./json-size";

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
export function compactRetainedMessage(item: CompactionItem, maxTokens: number): CompactionItem {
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

export function truncateMiddleByEstimatedTokens(text: string, maxTokens: number): string {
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
