import type { CodexModerationBlock, CodexTerminalDiagnostics } from "../request-context";
import type { CodexSseEvent } from "./semantic-terminal";

export const CODEX_MODERATION_METADATA_KEY = "openai_chatgpt_moderation_metadata";

const MAX_BLOCKS = 8;
const MAX_CATEGORIES = 16;
const MAX_DEPTH = 8;
const MAX_NODES = 500;
/** Names only. Anything else in the metadata could be text from the chat. */
const NAME = /^[A-Za-z0-9_.+-]{1,48}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Printable ASCII without spaces, so an identifier fits and a sentence doesn't. */
function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[\x21-\x7e]{1,128}$/.test(value) ? value : undefined;
}

/**
 * Every place under a filter that says it blocked, at any depth, and the
 * categories that fired there. A part that says it did not block keeps its
 * categories out. The exact shape isn't documented, so nothing is assumed
 * about where the verdict sits.
 */
function findBlock(
  value: unknown,
  categories: Set<string>,
  budget: { nodes: number },
  insideBlock = false,
  depth = 0,
): boolean {
  if (!value || typeof value !== "object" || depth > MAX_DEPTH || budget.nodes <= 0) return false;
  budget.nodes -= 1;
  const node = record(value);
  const blocking = node?.is_blocked === true || (insideBlock && node?.is_blocked !== false);
  if (blocking) {
    for (const [name, flagged] of Object.entries(record(node?.category_flags) ?? {})) {
      if (flagged === true && NAME.test(name)) categories.add(name);
    }
  }
  let found = node?.is_blocked === true;
  for (const child of Object.values(value)) {
    if (findBlock(child, categories, budget, blocking, depth + 1)) found = true;
  }
  return found;
}

/**
 * OpenAI reports its content filters in `response.metadata` events: one
 * object per part of the exchange (prompt, generation, tool_call,
 * tool_response), holding one result per filter. Adds the filters that
 * blocked to those of earlier events, so a later report never erases one.
 * Stays undefined until some filter has reported a result.
 */
export function addCodexModerationBlocks(
  earlier: CodexModerationBlock[] | undefined,
  ev: CodexSseEvent,
): CodexModerationBlock[] | undefined {
  if (ev.type !== "response.metadata") return earlier;
  const parts = record(record(ev.metadata)?.[CODEX_MODERATION_METADATA_KEY]);
  let blocks = earlier;
  for (const [part, filters] of Object.entries(parts ?? {})) {
    if (!NAME.test(part)) continue;
    for (const [filter, value] of Object.entries(record(filters) ?? {})) {
      const result = record(value);
      if (!result || Object.keys(result).length === 0 || !NAME.test(filter)) continue;
      blocks ??= [];
      const categories = new Set<string>();
      if (!findBlock(result, categories, { nodes: MAX_NODES })) continue;
      const known = blocks.find((block) => block.part === part && block.filter === filter);
      if (!known && blocks.length >= MAX_BLOCKS) continue;
      const names = [...new Set([...(known?.categories ?? []), ...categories])];
      const block: CodexModerationBlock = {
        part,
        filter,
        ...(names.length > 0 ? { categories: names.slice(0, MAX_CATEGORIES) } : {}),
      };
      blocks = known ? blocks.map((item) => (item === known ? block : item)) : [...blocks, block];
    }
  }
  return blocks;
}

/** What the provider's own failure event said, without its message. */
export function codexTerminalDiagnostics(
  ev: CodexSseEvent,
  rawError: unknown,
  moderationBlocks: CodexModerationBlock[] | undefined,
): CodexTerminalDiagnostics {
  const error = record(rawError);
  const eventType = identifier(ev.type);
  // A flat error event is its own error object; its `type` is the event's.
  const errorType = rawError === ev ? undefined : identifier(error?.type);
  const errorCode = identifier(error?.code);
  const errorParam = identifier(error?.param);
  const responseId = identifier(codexEventResponseId(ev));
  return {
    ...(eventType ? { eventType } : {}),
    ...(errorType ? { errorType } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorParam ? { errorParam } : {}),
    ...(responseId ? { responseId } : {}),
    ...(moderationBlocks ? { moderationBlocks } : {}),
  };
}

/** `response.*` events nest the ID; an `error` event has it at the top. */
export function codexEventResponseId(ev: CodexSseEvent): unknown {
  return ev.response?.id ?? ev.response_id;
}
