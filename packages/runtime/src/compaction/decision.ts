import {
  DEFAULT_COMPACTION_THRESHOLD_RATIO,
  MAX_COMPACTION_THRESHOLD_RATIO,
  MIN_COMPACTION_THRESHOLD_RATIO,
  compactionSummaryOutputTokens,
} from "./constants";
import { type CompactionItem, isContextCheckpointItem } from "./items";
import { estimateItemTokens } from "./token-estimates";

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
