import {
  COMPACTION_SUMMARY_MARKER,
  isOpenAgentTasksContext,
  MODEL_ATTACHMENT_CATALOG_MARKER,
  readAgentInstructionsContext,
  readKnowledgeHintsContext,
  readPersonalInstructionsContext,
  readRepositorySkillsContext,
  readSessionInstructionsContext,
  readSkillCatalogContext,
  readSkillCatalogUpdateContext,
  readSkillUpdatesContext,
  readWorkspaceFilesystemContext,
  readWorkspaceGovernanceContext,
} from "@opengeni/contracts";
import { TOOL_CALL_RESULT_TYPE_BY_CALL_TYPE } from "../history-sanitizer";
import {
  SUMMARY_PREFIX,
  TRIMMED_CONTEXT_NOTICE,
  TURN_OPERATIONAL_NOTICE_PREFIX,
} from "./constants";

export type CompactionItem = Record<string, unknown>;

export const RESULT_TYPE_BY_CALL_TYPE = TOOL_CALL_RESULT_TYPE_BY_CALL_TYPE;

export const RESULT_TYPES = new Set(Object.values(RESULT_TYPE_BY_CALL_TYPE));

const MODEL_GENERATED_ITEM_TYPES = new Set([
  "reasoning",
  "function_call",
  "custom_tool_call",
  "tool_search_call",
  "web_search_call",
  "image_generation_call",
  "computer_call",
  "shell_call",
  "apply_patch_call",
  "compaction",
  "context_compaction",
]);

export function itemType(item: unknown): string | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }
  const type = (item as { type?: unknown }).type;
  return typeof type === "string" ? type : undefined;
}

export function itemRole(item: unknown): string | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }
  const role = (item as { role?: unknown }).role;
  return typeof role === "string" ? role : undefined;
}

/** A real user-role `message` item. */
export function isUserMessage(item: unknown): boolean {
  return itemType(item) === "message" && itemRole(item) === "user";
}

/** Accepted machine-input batches are canonical system messages, not user intent. */
export function isPortableInputMessage(item: unknown): boolean {
  return isUserMessage(item) || (itemType(item) === "message" && itemRole(item) === "system");
}

/** True for our synthetic compaction summary item. */
export function isCompactionSummary(item: unknown): boolean {
  return (
    isUserMessage(item) && (item as Record<string, unknown>)[COMPACTION_SUMMARY_MARKER] === true
  );
}

export function itemsAfterLastModelGeneratedItem(
  items: readonly CompactionItem[],
): CompactionItem[] {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (isModelGeneratedItem(items[index])) {
      return items.slice(index + 1);
    }
  }
  // Codex treats a provider token anchor without any model-generated item as
  // unbound. Callers therefore fall back to a complete estimate in that case.
  return items.slice();
}

export function hasModelGeneratedItem(items: readonly CompactionItem[]): boolean {
  return items.some(isModelGeneratedItem);
}

export function isModelGeneratedItem(item: unknown): boolean {
  const type = itemType(item);
  if (type === "message") return itemRole(item) === "assistant";
  return MODEL_GENERATED_ITEM_TYPES.has(type ?? "");
}

/**
 * A context checkpoint in history: a summary (or the trimmed note that stands
 * in for one) or Codex's opaque remote compaction item. The summary is
 * recognized by its marker field and, once that field has been dropped on
 * the way to a request, by the fixed text it starts with.
 */
export function isContextCheckpointItem(item: unknown): boolean {
  if (isCompactionSummary(item) || isRemoteCompactionItem(item)) return true;
  if (!isUserMessage(item)) return false;
  const text = messageText(item as CompactionItem);
  return text.startsWith(SUMMARY_PREFIX) || text.startsWith(TRIMMED_CONTEXT_NOTICE);
}

/** True for a Codex remote-compaction output item with opaque encrypted content. */
export function isRemoteCompactionItem(item: unknown): item is CompactionItem {
  if (!item || typeof item !== "object") return false;
  const record = item as Record<string, unknown>;
  return (
    record.type === "compaction" &&
    typeof record.encrypted_content === "string" &&
    record.encrypted_content.length > 0
  );
}

/** Messages retained beside a remote v2 compaction blob (user + system + developer). */
export function isRetainedRemoteV2Message(item: unknown): boolean {
  if (
    isCompactionSummary(item) ||
    isAttachmentCatalog(item) ||
    itemType(item) === "compaction" ||
    isOpenAgentTasksContext(item as CompactionItem)
  ) {
    return false;
  }
  const role = itemRole(item);
  return (
    itemType(item) === "message" && (role === "user" || role === "system" || role === "developer")
  );
}

/** A runtime notice that applies only to the execution turn it was added to. */
export function isTurnOperationalNotice(item: CompactionItem): boolean {
  return (
    itemType(item) === "message" &&
    itemRole(item) === "system" &&
    messageText(item).startsWith(TURN_OPERATIONAL_NOTICE_PREFIX)
  );
}

/**
 * Skill catalog, repository Skill index, workspace governance, personal
 * instructions, Knowledge hints and workspace filesystem snapshots
 * are re-added as the latest copy only (Skill index updates folded into one
 * full index); agent and session instruction edits are folded into the
 * system prompt of the next prompt epoch, and Skill update notices are
 * dropped with the earlier reads they were about.
 */
export function isSessionContextSnapshot(item: CompactionItem): boolean {
  return (
    readSkillCatalogContext(item) !== null ||
    readSkillCatalogUpdateContext(item) !== null ||
    readRepositorySkillsContext(item) !== null ||
    readWorkspaceGovernanceContext(item) !== null ||
    readKnowledgeHintsContext(item) !== null ||
    readWorkspaceFilesystemContext(item) !== null ||
    readPersonalInstructionsContext(item) !== null ||
    readAgentInstructionsContext(item) !== null ||
    readSessionInstructionsContext(item) !== null ||
    readSkillUpdatesContext(item) !== null
  );
}

export function isAttachmentCatalog(item: unknown): boolean {
  return Boolean(
    item &&
    typeof item === "object" &&
    (item as Record<string, unknown>)[MODEL_ATTACHMENT_CATALOG_MARKER] === true,
  );
}

export function messageText(item: CompactionItem): string {
  const content = (item as { content?: unknown }).content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === "object") {
          const record = part as { text?: unknown; content?: unknown };
          if (typeof record.text === "string") {
            return record.text;
          }
          if (typeof record.content === "string") {
            return record.content;
          }
        }
        return "";
      })
      .join("");
  }
  return "";
}

export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
