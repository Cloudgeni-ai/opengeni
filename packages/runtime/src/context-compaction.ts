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

/**
 * Marker stored on the synthetic summary item so the UI can render it and the
 * next rebuild can exclude old summaries from the retained user-message set.
 * Defined in `@opengeni/contracts` so readers outside the runtime (the voice
 * call's startup history) recognize the same item.
 */
export { COMPACTION_SUMMARY_MARKER } from "@opengeni/contracts";
export {
  type AttachmentUploadTimes,
  compactionAttachmentFileIds,
} from "./compaction/attachment-catalog";
export {
  SUMMARY_BUFFER_TOKENS,
  compactionSummaryOutputTokens,
  COMPACT_USER_MESSAGE_MAX_TOKENS,
  TURN_OPERATIONAL_NOTICE_PREFIX,
  REMOTE_COMPACTION_V2_IMPLEMENTATION,
  REMOTE_COMPACTION_V2_BETA_FEATURE,
  DEFAULT_COMPACTION_THRESHOLD_RATIO,
  MIN_COMPACTION_THRESHOLD_RATIO,
  MAX_COMPACTION_THRESHOLD_RATIO,
  COMPACTION_PROMPT,
  SUMMARY_PREFIX,
  USER_MESSAGE_TRUNCATION_MARKER,
  REMOTE_COMPACTION_TOOL_RESULT_OMISSION,
  PORTABLE_MODEL_SWITCH_COMPACTION_IMPLEMENTATION,
  RETAINED_REPLY_MAX_TOKENS,
  DETERMINISTIC_TRIM_COMPACTION_IMPLEMENTATION,
  TRIMMED_CONTEXT_NOTICE,
  TRIMMED_CONTEXT_EARLIER_SUMMARY_HEADING,
  TRIMMED_CONTEXT_LATEST_MESSAGE_HEADING,
  TRIMMED_CONTEXT_TOOL_CALLS_LEAD,
  TRIMMED_CONTEXT_EARLIER_SUMMARY_MAX_TOKENS,
  TRIMMED_CONTEXT_LATEST_MESSAGE_MAX_TOKENS,
} from "./compaction/constants";
export * from "./compaction/decision";
export * from "./compaction/errors";
export * from "./compaction/fingerprint";
export {
  UNKNOWN_IMAGE_TOKENS,
  MAX_NATIVE_IMAGE_TOKENS,
  type NativeImageEstimateReason,
  type NativeImageTokenEstimate,
  estimateNativeImageTokens,
  countModelInputImages,
} from "./compaction/image-tokens";
export {
  type CompactionItem,
  isUserMessage,
  isCompactionSummary,
  itemsAfterLastModelGeneratedItem,
  hasModelGeneratedItem,
  isContextCheckpointItem,
  isRemoteCompactionItem,
  isRetainedRemoteV2Message,
  isSessionContextSnapshot,
} from "./compaction/items";
export {
  estimateTextTokens,
  jsonSerializedLength,
  jsonSerializedUtf8ByteLength,
  utf8ByteLength,
} from "./compaction/json-size";
export * from "./compaction/prompt-input";
export * from "./compaction/remote-v2";
export {
  type CompactionTurnContext,
  type CompactionReplacement,
  buildCompactionReplacementHistory,
  buildCompactionReplacement,
} from "./compaction/replacement";
export { buildSummaryItem, truncateCompactionSummary } from "./compaction/summary";
export * from "./compaction/token-estimates";
export * from "./compaction/trimmed-replacement";
