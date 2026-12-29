import type { CodexModerationBlock, CodexTerminalDiagnostics } from "../request-context";
import type { CodexSseEvent } from "./semantic-terminal";

export const CODEX_MODERATION_METADATA_KEY = "openai_chatgpt_moderation_metadata";

const MAX_BLOCKS = 8;
const MAX_CATEGORIES = 16;
/** Names only. Anything else in the metadata could be text from the chat. */
const NAME = /^[A-Za-z0-9_.+-]{1,48}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(record).filter((item) => item !== undefined);
}

/** Printable ASCII without spaces, so an identifier fits and a sentence doesn't. */
function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[\x21-\x7e]{1,128}$/.test(value) ? value : undefined;
}

/**
 * OpenAI reports its content filters in a `response.metadata` event: one
 * object per part of the exchange (prompt, generation, tool_call,
 * tool_response), holding one result per filter. Returns the filters that
 * blocked, or undefined when the event carries no filter results at all.
 */
export function codexModerationBlocks(ev: CodexSseEvent): CodexModerationBlock[] | undefined {
  if (ev.type !== "response.metadata") return undefined;
  const parts = record(record(ev.metadata)?.[CODEX_MODERATION_METADATA_KEY]);
  if (!parts) return undefined;
  const blocks: CodexModerationBlock[] = [];
  for (const [part, filters] of Object.entries(parts)) {
    if (!NAME.test(part)) continue;
    for (const [filter, value] of Object.entries(record(filters) ?? {})) {
      const result = record(value);
      if (!result || !NAME.test(filter)) continue;
      const verdicts = [result, ...records(result.outputs)];
      const blocking = verdicts.filter((verdict) => verdict.is_blocked === true);
      if (blocking.length === 0) continue;
      const categories = new Set<string>();
      for (const verdict of [...blocking, ...blocking.flatMap((item) => records(item.results))]) {
        for (const [name, flagged] of Object.entries(record(verdict.category_flags) ?? {})) {
          if (flagged === true && NAME.test(name)) categories.add(name);
        }
      }
      blocks.push({
        part,
        filter,
        ...(categories.size > 0 ? { categories: [...categories].slice(0, MAX_CATEGORIES) } : {}),
      });
      if (blocks.length === MAX_BLOCKS) return blocks;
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
