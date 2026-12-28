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

/**
 * Compaction `implementation` of the portable rebuild that replaces a Codex
 * remote compaction checkpoint when its chat switches to another model.
 */
export const PORTABLE_MODEL_SWITCH_COMPACTION_IMPLEMENTATION = "portable_model_switch" as const;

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

export const TRIMMED_CONTEXT_MAX_TOOL_NAMES = 20;
