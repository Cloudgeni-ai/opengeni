import type { AttachmentUploadTimes } from "./attachment-catalog";
import { COMPACT_USER_MESSAGE_MAX_TOKENS } from "./constants";
import { EmptyCompactionSummaryError } from "./errors";
import {
  type CompactionItem,
  isRemoteCompactionItem,
  isRetainedRemoteV2Message,
  isSessionContextSnapshot,
} from "./items";
import {
  type CompactionReplacement,
  type CompactionTurnContext,
  rebuildAroundCheckpoint,
} from "./replacement";
import { estimateTokens } from "./token-estimates";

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
