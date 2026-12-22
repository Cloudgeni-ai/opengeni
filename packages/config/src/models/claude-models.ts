import type { ReasoningEffort } from "@opengeni/contracts";
import { bedrockClaudeBaseModelId } from "../bedrock";
import type { CatalogModelDefinition } from "./model-definitions";

/**
 * Reviewed Opper starter route. Snapshot of Opper's catalogue
 * (`GET https://api.opper.ai/v3/compat/models`) reviewed 2026-10-05 and probed
 * live end to end. The route is provider-pinned (`provider/model`) to AWS
 * Bedrock eu-north-1 (Stockholm) with no provider logging, so Opper never
 * pools it onto a non-EU provider. `pricing` is Opper's listed supplier rate
 * (USD per 1M tokens); turns debit Opper's exact reported cost +5% and use
 * this rate only when cost metadata is absent. Hosts replace this list with
 * OPENGENI_OPPER_MODELS_JSON (code mode) or the catalog document's
 * `opperModels` (database mode).
 */
/**
 * Default automatic-compaction threshold for Claude Opus 5.5 on every route,
 * also used for Claude Opus 5.6 and Claude Fable 5.2. Workspaces can still choose another
 * threshold per model.
 */
export const OPUS_5_5_AUTO_COMPACT_TOKEN_LIMIT = 300_000;

/** Native Claude connections reuse the encrypted workspace and organization boundaries. */
export const CLAUDE_CONNECTION_KINDS = ["anthropic", "claude_subscription"] as const;

export type ClaudeConnectionKind = (typeof CLAUDE_CONNECTION_KINDS)[number];

// Per-model native Messages controls. Unknown IDs never inherit adaptive
// thinking merely because they share a provider with a supported model.
/** A Claude model's native Messages controls: efforts, limits and wire features. */
export type ClaudeNativeModelProfile = Readonly<{
  efforts: readonly ReasoningEffort[];
  defaultEffort: ReasoningEffort | null;
  contextWindowTokens: number;
  maxOutputTokens: number;
  autoCompactTokenLimit?: number;
  prefixBoundThinking?: boolean;
  /**
   * The model may write its notes for the person between tool calls as
   * progress-update `thinking` blocks instead of `text` blocks. Requests
   * ask for summarized thinking, so such a note comes back only as a
   * summary; its signature tells it apart from reasoning.
   */
  progressUpdates?: boolean;
  /**
   * The model accepts `role: "system"` messages inside `messages`
   * (mid-conversation system messages). Others, and models without a
   * profile, refuse them with HTTP 400 on every platform.
   * https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
   */
  conversationSystemMessages?: boolean;
}>;

const CLAUDE_NATIVE_MODEL_PROFILES: Readonly<Record<string, ClaudeNativeModelProfile>> =
  Object.fromEntries([
    ...[
      ["claude-fable-5-2", "high"],
      ["claude-opus-5-6", "medium"],
      ["claude-sonnet-5-6", "medium"],
      ["claude-opus-5-5", "medium"],
      ["claude-sonnet-5-5", "medium"],
      ["claude-haiku-5-5", "medium"],
      ["claude-opus-5", "high"],
      ["claude-sonnet-5", "high"],
      ["claude-opus-4-8", "high"],
      ["claude-opus-4-7", "xhigh"],
    ].map(([id, defaultEffort]) => [
      id,
      {
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort,
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 128_000,
        // Fable 5.2 binds its thinking to the exact earlier prefix on every
        // account and writes progress updates between tool calls.
        // https://platform.claude.com/docs/en/models/fable-5-2/migration-guide
        // Opus and Sonnet 5.6 keep Opus 5.5's thinking, progress-update and
        // system-message behaviour.
        // https://platform.claude.com/docs/en/models/opus-5-6/migration-guide
        prefixBoundThinking:
          id === "claude-fable-5-2" ||
          id === "claude-opus-5-6" ||
          id === "claude-sonnet-5-6" ||
          id === "claude-opus-5-5" ||
          id === "claude-sonnet-5-5" ||
          id === "claude-haiku-5-5",
        ...(id === "claude-fable-5-2" ||
        id === "claude-opus-5-6" ||
        id === "claude-sonnet-5-6" ||
        id === "claude-opus-5-5" ||
        id === "claude-sonnet-5-5"
          ? { progressUpdates: true }
          : {}),
        // Every model in this group except Sonnet 5 and Opus 4.7.
        ...(id === "claude-sonnet-5" || id === "claude-opus-4-7"
          ? {}
          : { conversationSystemMessages: true }),
        ...(id === "claude-haiku-5-5"
          ? { autoCompactTokenLimit: 95_000 }
          : id === "claude-opus-5-6" || id === "claude-opus-5-5" || id === "claude-fable-5-2"
            ? { autoCompactTokenLimit: OPUS_5_5_AUTO_COMPACT_TOKEN_LIMIT }
            : {}),
      },
    ]),
    ...["claude-opus-4-6", "claude-sonnet-4-6"].map((id) => [
      id,
      {
        efforts: ["low", "medium", "high", "max"],
        defaultEffort: "high",
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 128_000,
      },
    ]),
    [
      "claude-haiku-4-5-20251001",
      {
        efforts: [],
        defaultEffort: null,
        contextWindowTokens: 200_000,
        maxOutputTokens: 64_000,
      },
    ],
  ]);

export function claudeNativeModelProfile(upstreamModelId: string) {
  if (Object.hasOwn(CLAUDE_NATIVE_MODEL_PROFILES, upstreamModelId))
    return CLAUDE_NATIVE_MODEL_PROFILES[upstreamModelId];
  // A Bedrock profile id, model id or ARN serves the same Claude model.
  const bedrock = bedrockClaudeBaseModelId(upstreamModelId);
  return bedrock !== undefined && Object.hasOwn(CLAUDE_NATIVE_MODEL_PROFILES, bedrock)
    ? CLAUDE_NATIVE_MODEL_PROFILES[bedrock]
    : undefined;
}

const CLAUDE_MODEL_LABELS: Readonly<Record<string, string>> = {
  "claude-fable-5-2": "Claude Fable 5.2",
  "claude-opus-5-6": "Claude Opus 5.6",
  "claude-sonnet-5-6": "Claude Sonnet 5.6",
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-haiku-5-5": "Claude Haiku 5.5",
};

export function claudeModelLabel(upstreamModelId: string): string {
  return Object.hasOwn(CLAUDE_MODEL_LABELS, upstreamModelId)
    ? CLAUDE_MODEL_LABELS[upstreamModelId]!
    : upstreamModelId;
}

/**
 * What a Claude model without a compiled profile runs with when a live
 * definition names it: no thinking, a 200K window and a 32K output limit,
 * until the definition says otherwise.
 */
export const GENERIC_CLAUDE_MODEL_PROFILE: ClaudeNativeModelProfile = {
  efforts: [],
  defaultEffort: null,
  contextWindowTokens: 200_000,
  maxOutputTokens: 32_000,
};

/** Whether two Claude profiles produce the same requests (the compaction trigger aside). */
export function sameClaudeRequestProfile(
  left: ClaudeNativeModelProfile,
  right: ClaudeNativeModelProfile,
): boolean {
  return (
    left.efforts.length === right.efforts.length &&
    left.efforts.every((effort, index) => effort === right.efforts[index]) &&
    left.defaultEffort === right.defaultEffort &&
    left.contextWindowTokens === right.contextWindowTokens &&
    left.maxOutputTokens === right.maxOutputTokens &&
    (left.prefixBoundThinking ?? false) === (right.prefixBoundThinking ?? false) &&
    (left.progressUpdates ?? false) === (right.progressUpdates ?? false) &&
    (left.conversationSystemMessages ?? false) === (right.conversationSystemMessages ?? false)
  );
}

/** Whether a definition sets anything that shapes a Claude model's requests. */
export function definesClaudeRequest(live: CatalogModelDefinition): boolean {
  return (
    live.reasoningEfforts !== undefined ||
    live.defaultReasoningEffort !== undefined ||
    live.capabilities !== undefined ||
    live.contextWindowTokens !== undefined ||
    live.maxOutputTokens !== undefined ||
    Object.values(live.claude ?? {}).some((value) => value !== undefined)
  );
}

/** A live Claude profile as the definition digest hashes it: without the compaction trigger. */
export function claudeProfileDigestInput(
  profile: ClaudeNativeModelProfile,
): Omit<ClaudeNativeModelProfile, "autoCompactTokenLimit"> {
  const { autoCompactTokenLimit: _trigger, ...executable } = profile;
  return executable;
}
