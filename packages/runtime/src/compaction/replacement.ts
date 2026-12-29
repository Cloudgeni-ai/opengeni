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

import { latestReasoningConfiguration, reasoningConfigurationItem } from "@opengeni/codex";
import {
  MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS_FIELD,
  MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION_FIELD,
  MODEL_ATTACHMENT_REFS_FIELD,
  agentInstructionsContextItem,
  collapseRepeatedSessionGoalContexts,
  expandUnchangedSessionGoalContexts,
  isTransientSessionSystemUpdateBatch,
  latestAgentInstructionsContext,
  isOpenAgentTasksContext,
  latestKnowledgeHintsContext,
  latestPersonalInstructionsContext,
  latestRepositorySkillsContext,
  latestSkillCatalogContext,
  latestWorkspaceFilesystemContext,
  latestWorkspaceGovernanceContext,
  readAgentInstructionsContext,
  readKnowledgeHintsContext,
  readSkillCatalogContext,
} from "@opengeni/contracts";
import { RETAINED_REPLY_TURN_FIELD } from "../history-sanitizer";
import { type AttachmentUploadTimes, buildAttachmentCatalogItem } from "./attachment-catalog";
import { COMPACT_USER_MESSAGE_MAX_TOKENS, RETAINED_REPLY_MAX_TOKENS } from "./constants";
import {
  type CompactionItem,
  isAttachmentCatalog,
  isCompactionSummary,
  isPortableInputMessage,
  isTurnOperationalNotice,
  isUserMessage,
  itemRole,
  itemType,
  messageText,
} from "./items";
import { estimateTextTokens } from "./json-size";
import {
  buildSummaryItem,
  compactRetainedMessage,
  truncateMiddleByEstimatedTokens,
} from "./summary";
import { estimateTokens } from "./token-estimates";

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

export function isPortableRetentionCandidate(item: CompactionItem): boolean {
  return (
    isPortableInputMessage(item) &&
    !isCompactionSummary(item) &&
    !isAttachmentCatalog(item) &&
    readKnowledgeHintsContext(item) === null &&
    readAgentInstructionsContext(item) === null &&
    !isOpenAgentTasksContext(item)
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
 * The rebuild both compaction modes share: the current Skill index and
 * workspace governance, an attachment catalog for files no longer inline, the
 * newest retention candidates that fit the budget (each answered person's
 * message followed by its turn's short reply), then the checkpoint and the
 * latest reasoning configuration.
 */
export function rebuildAroundCheckpoint(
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
