import {
  MODEL_TOOL_OUTPUT_OVERSIZED_IMAGE_CARD_DATA_URL,
  boundModelToolOutputItem,
} from "@opengeni/codex";
import {
  hasOpaqueProviderArtifact,
  projectRejectedReasoningArtifact,
  sanitizeHistoryItemsForModel,
} from "../history-sanitizer";
import {
  isHostedSearchEvidenceRecord,
  projectHostedSearchEvidence,
  withSearchRecordsAfterOpenCalls,
} from "../hosted-search-evidence";
import { isClaudeThinkingContentPart } from "../opaque-reasoning-replay";
import { COMPACTION_PROMPT, REMOTE_COMPACTION_TOOL_RESULT_OMISSION } from "./constants";
import {
  type CompactionItem,
  RESULT_TYPES,
  RESULT_TYPE_BY_CALL_TYPE,
  isUserMessage,
  itemRole,
  messageText,
  safeStringify,
} from "./items";
import { estimateItemTokens, estimateTokens } from "./token-estimates";
import { historyItemType } from "../history-item-type";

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
  const type = historyItemType(item);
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
  toolOutputTruncationTokens: number,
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
    history = sanitizeHistoryItemsForModel(history.slice(cut), toolOutputTruncationTokens);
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
  const type = historyItemType(item);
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

export function renderCompactionPromptInputForChat(input: readonly CompactionItem[]): string {
  return input
    .map((item) => projectHostedSearchEvidence(item))
    .map(renderItem)
    .join("\n");
}

function renderItem(item: CompactionItem): string {
  const type = historyItemType(item) ?? "unknown";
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
