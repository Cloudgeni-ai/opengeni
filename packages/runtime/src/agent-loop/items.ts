import { UserError, protocol, type AgentInputItem, type RunItem } from "@openai/agents-core";
import { getToolSearchProviderCallId } from "@openai/agents-core/internal";
import {
  getToolResultCorrelationForCall,
  getToolResultCorrelationForResult,
  getToolResultCorrelationKey,
  getSimpleToolResultTypeForCall,
  isSimpleToolResultType,
} from "./toolResultCorrelation";

export class CompactionItemValidationError extends UserError {}

export function assertValidCompactionItems(items: readonly AgentInputItem[]): void {
  for (const item of items) {
    if (item.type === "compaction" && !protocol.CompactionItem.safeParse(item).success) {
      throw new CompactionItemValidationError("Compaction item missing encrypted_content");
    }
  }
}

function getAgentInputItemDeduplicationKey(item: AgentInputItem): string | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }

  const candidate = item as {
    id?: unknown;
    role?: unknown;
    type?: unknown;
  };
  const itemType = candidate.type;
  if (typeof candidate.role === "string" || itemType === "message") {
    return undefined;
  }
  if (typeof itemType !== "string") {
    return undefined;
  }
  if (itemType === "tool_search_call" || itemType === "tool_search_output") {
    const callId = getToolSearchProviderCallId(item);
    if (callId) {
      return JSON.stringify(["call", itemType, callId]);
    }
  }

  const callCorrelation = getToolResultCorrelationForCall(item);
  if (callCorrelation && callCorrelation.id.length > 0) {
    return JSON.stringify(["call", itemType, getToolResultCorrelationKey(callCorrelation)]);
  }

  const resultCorrelation = getToolResultCorrelationForResult(item);
  if (resultCorrelation && resultCorrelation.id.length > 0) {
    return JSON.stringify(["result", itemType, getToolResultCorrelationKey(resultCorrelation)]);
  }

  if (typeof candidate.id === "string" && candidate.id.length > 0) {
    return JSON.stringify(["item", itemType, candidate.id]);
  }

  return undefined;
}

function isCausalPrecursorItem(item: AgentInputItem): boolean {
  if (!item || typeof item !== "object") {
    return false;
  }
  return (
    item.type === "tool_search_call" ||
    (item.type === "hosted_tool_call" && getToolResultCorrelationForResult(item) === undefined) ||
    item.type === "compaction" ||
    item.type === "reasoning" ||
    getToolResultCorrelationForCall(item) !== undefined
  );
}

/**
 * Deduplicates provider-identified items while preserving causal ordering.
 *
 * The latest payload wins. Calls, compaction, reasoning, and approval requests stay at their
 * earliest occurrence so they cannot move behind a required follower; other identified items
 * stay at their latest occurrence so stale outputs are not moved earlier. Items without stable
 * provider identity, including ordinary messages, remain untouched.
 */
export function deduplicateAgentInputItemsPreferringLatest(
  items: AgentInputItem[],
): AgentInputItem[] {
  const latestByKey = new Map<string, AgentInputItem>();
  const anchorIndexByKey = new Map<string, number>();

  for (const [index, item] of items.entries()) {
    const key = getAgentInputItemDeduplicationKey(item);
    if (!key) {
      continue;
    }
    latestByKey.set(key, item);
    if (!anchorIndexByKey.has(key) || !isCausalPrecursorItem(item)) {
      anchorIndexByKey.set(key, index);
    }
  }

  const deduplicated: AgentInputItem[] = [];
  for (const [index, item] of items.entries()) {
    const key = getAgentInputItemDeduplicationKey(item);
    if (!key) {
      deduplicated.push(item);
    } else if (anchorIndexByKey.get(key) === index) {
      deduplicated.push(latestByKey.get(key) as AgentInputItem);
    }
  }
  return deduplicated;
}

// Extracts model-ready output items from run items, excluding approval placeholders.
function extractOutputItemsFromRunItems(items: RunItem[]): AgentInputItem[] {
  return items
    .filter((item) => item.type !== "tool_approval_item")
    .map((item) => withoutNullStatus(item.rawItem as AgentInputItem));
}

function withoutNullStatus(item: AgentInputItem): AgentInputItem {
  if (!("status" in item) || (item as { status?: unknown }).status !== null) {
    return item;
  }
  const { status: _status, ...withoutStatus } = item as Record<string, unknown>;
  return withoutStatus as AgentInputItem;
}

function collectCompletedCallIdsByResultType(items: AgentInputItem[]): Map<string, Set<string>> {
  const completed = new Map<string, Set<string>>();
  for (const item of items) {
    const { type, callId } = item as { type?: unknown; callId?: unknown };
    if (typeof callId !== "string" || !isSimpleToolResultType(type)) {
      continue;
    }
    const existing = completed.get(type);
    if (existing) {
      existing.add(callId);
    } else {
      completed.set(type, new Set([callId]));
    }
  }
  return completed;
}

/** Leaves out calls that never got a result, with the reasoning that led to them. */
function dropOrphanToolCalls(items: AgentInputItem[]): AgentInputItem[] {
  const completedByResultType = collectCompletedCallIdsByResultType(items);
  const droppedIndexes = new Set<number>();

  for (const [index, item] of items.entries()) {
    const { type, callId } = item as { type?: unknown; callId?: unknown };
    if (typeof callId !== "string") {
      continue;
    }
    const resultType = getSimpleToolResultTypeForCall(type);
    if (resultType && !completedByResultType.get(resultType)?.has(callId)) {
      droppedIndexes.add(index);
    }
  }

  return droppedIndexes.size === 0
    ? items
    : dropReasoningItemsPrecedingDroppedCalls(items, droppedIndexes);
}

function dropReasoningItemsPrecedingDroppedCalls(
  items: AgentInputItem[],
  droppedIndexes: Set<number>,
): AgentInputItem[] {
  // Walks backwards: a reasoning item goes when the first item after it that isn't reasoning went.
  let nextWasDropped = false;
  const kept: AgentInputItem[] = [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.type !== "reasoning") {
      nextWasDropped = droppedIndexes.has(index);
    }
    if (!nextWasDropped) {
      kept.push(item);
    }
  }
  return kept.reverse();
}

/** The model input of a step: the items the turn started with, then what the turn produced. */
export function getTurnInput(
  originalInput: AgentInputItem[],
  generatedItems: RunItem[],
): AgentInputItem[] {
  return [...originalInput, ...dropOrphanToolCalls(extractOutputItemsFromRunItems(generatedItems))];
}
