import { COMPACTION_SUMMARY_MARKER } from "@opengeni/contracts";
import type { AttachmentUploadTimes } from "./attachment-catalog";
import {
  COMPACT_USER_MESSAGE_MAX_TOKENS,
  SUMMARY_PREFIX,
  TRIMMED_CONTEXT_EARLIER_SUMMARY_HEADING,
  TRIMMED_CONTEXT_EARLIER_SUMMARY_MAX_TOKENS,
  TRIMMED_CONTEXT_LATEST_MESSAGE_HEADING,
  TRIMMED_CONTEXT_LATEST_MESSAGE_MAX_TOKENS,
  TRIMMED_CONTEXT_MAX_TOOL_NAMES,
  TRIMMED_CONTEXT_NOTICE,
  TRIMMED_CONTEXT_TOOL_CALLS_LEAD,
} from "./constants";
import { type CompactionItem, isCompactionSummary, itemRole, messageText } from "./items";
import {
  type CompactionReplacement,
  type CompactionTurnContext,
  isPortableRetentionCandidate,
  rebuildAroundCheckpoint,
} from "./replacement";
import { truncateMiddleByEstimatedTokens } from "./summary";
import { estimateTokens } from "./token-estimates";
import { historyItemType } from "../history-item-type";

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
      if (historyItemType(item) === "message" && itemRole(item) === "assistant") {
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
  const type = historyItemType(item);
  if (!type || !type.endsWith("_call") || type === "context_compaction") return null;
  const name = (item as { name?: unknown }).name;
  if (typeof name === "string" && name.trim()) return name.trim().slice(0, 80);
  if (type === "hosted_tool_call") {
    const providerType = (item as { providerData?: { type?: unknown } }).providerData?.type;
    return typeof providerType === "string" ? providerType.replace(/_call$/, "") : "hosted_tool";
  }
  return type.slice(0, -"_call".length);
}
