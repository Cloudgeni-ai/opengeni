import {
  toolResultReaderInEveryRequest,
  type EarlierTurnToolOutputMode,
} from "@opengeni/contracts";
import { getSessionHistoryItemById, type Database } from "@opengeni/db";
import { historyTurnStarts } from "./history-turn-starts";

/**
 * Earlier turns' tool output in the model's copy of a long chat.
 *
 * In a chat that keeps getting new turns, the outputs of earlier turns' tool
 * calls (file reads, diffs, API listings, command output) are most of what
 * the model re-reads on every request, and they are usually stale: a later
 * turn fetches the current state again. With the workspace setting
 * `earlierTurnToolOutput: "clear"`, the model's copy replaces each such output
 * with a short note that says how to read it again; the stored history is
 * never changed, so the note's reader returns it exactly.
 *
 * The turn that just ended always stays whole, so work that continues across
 * turns (a Steer, a goal continuation, a follow-up question) keeps what it
 * just read. Skill text and tool-search results are instructions rather than
 * state, so they always stay.
 *
 * Clearing rewrites the history from the first newly cleared output, so the
 * provider re-reads everything after it. To never throw away a warm prompt
 * cache, the cleared set only grows at the start of a turn that follows an
 * idle gap of EARLIER_TURN_TOOL_OUTPUT_IDLE_GAP_MS, when the cache has expired
 * anyway. That is decided from the stored rows, so every request of a turn,
 * its compaction and every later turn reproduce the same cleared set, and it
 * only grows. Turns that follow closely clear nothing; compaction bounds them.
 */

/**
 * The idle gap after which a turn clears older output. Longer than the
 * prompt cache lives with the providers Opengeni uses: the 5-minute default
 * and OpenAI's in-memory retention; on Azure OpenAI, production turns that
 * started 30 minutes or more after the previous call found the cache cold in
 * 175 of 176 cases, while shorter gaps often still read it.
 */
export const EARLIER_TURN_TOOL_OUTPUT_IDLE_GAP_MS = 30 * 60_000;
/** Outputs below this size stay: the note would save little. */
export const EARLIER_TURN_TOOL_OUTPUT_MIN_BYTES = 2_048;
/** Tools whose results are instructions the model keeps using, never cleared. */
const KEPT_TOOL_NAMES = new Set(["skill_read", "repository_skill_read", "tool_search"]);

const TOOL_RESULT_TYPES = new Set([
  "function_call_result",
  "function_call_output",
  "custom_tool_call_output",
]);
const TOOL_CALL_TYPES = new Set(["function_call", "custom_tool_call"]);
const TEXT_ENTRY_TYPES = new Set(["text", "input_text", "output_text"]);

export type EarlierTurnToolOutputRow = {
  id: string;
  turnId: string | null;
  createdAt?: Date | null;
  item: Record<string, unknown>;
};

/** One cleared output: the stored row that holds it and its size in bytes. */
export type ClearedToolOutput = { resultId: string; bytes: number };

/** Cleared outputs by tool call id. */
export type EarlierTurnToolOutputPlan = ReadonlyMap<string, ClearedToolOutput>;

export const NO_EARLIER_TURN_TOOL_OUTPUT_CLEARED: EarlierTurnToolOutputPlan = new Map();

/**
 * The mode a turn applies. Clearing needs `tool_result_read` in every request
 * of the session (first-request tools revision 2 or later, frozen before its
 * first request), so the note always names a tool the model can call at once
 * and the note's wording never changes within the chat. Older sessions keep
 * every output.
 */
export function effectiveEarlierTurnToolOutput(
  mode: EarlierTurnToolOutputMode,
  firstRequestToolsRevision: number | null,
): EarlierTurnToolOutputMode {
  return mode === "clear" &&
    firstRequestToolsRevision !== null &&
    toolResultReaderInEveryRequest(firstRequestToolsRevision)
    ? "clear"
    : "keep";
}

function toolCallId(item: Record<string, unknown>): string | null {
  const value = item.callId ?? item.call_id;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function entryText(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  return typeof record.type === "string" &&
    TEXT_ENTRY_TYPES.has(record.type) &&
    typeof record.text === "string"
    ? record.text
    : null;
}

/**
 * The text of a text-only tool result as the model sees it, or null for any
 * other item (a call, a message, a result with an image or a file).
 */
export function toolResultOutputText(item: Record<string, unknown>): string | null {
  if (typeof item.type !== "string" || !TOOL_RESULT_TYPES.has(item.type)) return null;
  if (!toolCallId(item)) return null;
  const output = item.output;
  if (typeof output === "string") return output;
  const entries = Array.isArray(output)
    ? output
    : output && typeof output === "object"
      ? Array.isArray((output as Record<string, unknown>).content)
        ? ((output as Record<string, unknown>).content as unknown[])
        : [output]
      : null;
  if (!entries || entries.length === 0) return null;
  const parts: string[] = [];
  for (const entry of entries) {
    const text = entryText(entry);
    if (text === null) return null;
    parts.push(text);
  }
  return parts.join("\n");
}

/**
 * Which earlier turns' tool outputs a turn's model history clears, decided
 * from the stored rows (see the module comment). Only outputs written before
 * the start of the turn preceding the latest turn after an idle gap are
 * cleared: the current turn's and the previous turn's outputs never are.
 */
export function earlierTurnToolOutputsToClear(
  rows: readonly EarlierTurnToolOutputRow[],
  options: { idleGapMs?: number } = {},
): EarlierTurnToolOutputPlan {
  const starts = historyTurnStarts(rows, options.idleGapMs ?? EARLIER_TURN_TOOL_OUTPUT_IDLE_GAP_MS);
  // The latest turn after an idle gap clears everything before the turn that
  // preceded it.
  let clearedBefore = 0;
  for (let turn = 2; turn < starts.length; turn += 1) {
    if (starts[turn]!.cold) clearedBefore = starts[turn - 1]!.index;
  }
  if (clearedBefore === 0) return NO_EARLIER_TURN_TOOL_OUTPUT_CLEARED;
  const toolNames = new Map<string, string>();
  for (const { item } of rows) {
    const callId = toolCallId(item);
    if (
      callId &&
      typeof item.type === "string" &&
      TOOL_CALL_TYPES.has(item.type) &&
      typeof item.name === "string" &&
      !toolNames.has(callId)
    ) {
      toolNames.set(callId, item.name);
    }
  }
  const clearableBytes = (item: Record<string, unknown>): number => {
    const text = toolResultOutputText(item);
    if (text === null) return 0;
    const name = toolNames.get(toolCallId(item)!);
    if (name !== undefined && KEPT_TOOL_NAMES.has(name)) return 0;
    const bytes = Buffer.byteLength(text, "utf8");
    return bytes >= EARLIER_TURN_TOOL_OUTPUT_MIN_BYTES ? bytes : 0;
  };
  // A call id is unique only within a turn: one a later row reuses stays, so
  // the previous and current turns' results are never touched.
  const seen = new Set<string>();
  for (let index = clearedBefore; index < rows.length; index += 1) {
    const callId = toolCallId(rows[index]!.item);
    if (callId) seen.add(callId);
  }
  const plan = new Map<string, ClearedToolOutput>();
  for (let index = 0; index < clearedBefore; index += 1) {
    const { id, item } = rows[index]!;
    const callId = toolCallId(item);
    if (!callId || toolResultOutputText(item) === null || seen.has(callId)) continue;
    // The history keeps the first result of a call id; so does the plan.
    seen.add(callId);
    const bytes = clearableBytes(item);
    if (bytes > 0) plan.set(callId, { resultId: id, bytes });
  }
  return plan;
}

/** The note that stands in for a cleared output. Depends only on the stored row. */
export function clearedToolOutputNote(cleared: ClearedToolOutput): string {
  return (
    `[Opengeni: the output of this earlier tool call (${cleared.bytes} bytes) is left out to save context. ` +
    `If you need it, read it with tool_result_read ${JSON.stringify({ resultId: cleared.resultId })}; ` +
    "for the current state, run the tool again.]"
  );
}

/**
 * The model's copy of a history with the planned outputs replaced by their
 * note, in the output's own shape. Items the plan does not name, and results
 * that are no longer text-only, are returned unchanged. Only the first result
 * of a call id is replaced, as the history keeps only that one.
 */
export function clearEarlierTurnToolOutputs(
  history: Array<Record<string, unknown>>,
  plan: EarlierTurnToolOutputPlan,
): Array<Record<string, unknown>> {
  if (plan.size === 0) return history;
  let changed = false;
  const replaced = new Set<string>();
  const projected = history.map((item) => {
    const callId = toolCallId(item);
    const cleared = callId ? plan.get(callId) : undefined;
    if (!cleared || replaced.has(callId!) || toolResultOutputText(item) === null) return item;
    replaced.add(callId!);
    changed = true;
    const text = clearedToolOutputNote(cleared);
    const output = item.output;
    if (typeof output === "string") return { ...item, output: text };
    if (Array.isArray(output)) return { ...item, output: [{ type: "input_text", text }] };
    const record = output as Record<string, unknown>;
    if (Array.isArray(record.content)) {
      // Other fields (such as structuredContent) repeat the output; leave them out too.
      return {
        ...item,
        output: {
          ...(typeof record.isError === "boolean" ? { isError: record.isError } : {}),
          content: [{ type: "text", text }],
        },
      };
    }
    return { ...item, output: { type: "text", text } };
  });
  return changed ? projected : history;
}

/**
 * The text of a cleared output for `tool_result_read`: the stored tool result
 * of this session whose row id the note names, exactly as the model saw it
 * when the output was new. Null for any other id.
 */
export async function readEarlierTurnToolOutput(
  db: Database,
  input: { workspaceId: string; sessionId: string; resultId: string },
): Promise<Buffer | null> {
  const item = await getSessionHistoryItemById(
    db,
    input.workspaceId,
    input.sessionId,
    input.resultId,
  );
  const text = item ? toolResultOutputText(item) : null;
  return text === null ? null : Buffer.from(text, "utf8");
}

/**
 * `tool_result_read`'s source: a stored large result, or else an earlier
 * turn's output the model's copy left out (its note names the history row).
 */
export function readStoredOrEarlierTurnToolOutput(
  readStored: (resultId: string) => Promise<Buffer | null>,
  db: Database,
  session: { workspaceId: string; sessionId: string },
): (resultId: string) => Promise<Buffer | null> {
  // A long cleared output is read in pages: keep the last one read.
  let last: { resultId: string; bytes: Buffer } | null = null;
  return async (resultId) => {
    const stored = await readStored(resultId);
    if (stored) return stored;
    if (last?.resultId === resultId) return last.bytes;
    const bytes = await readEarlierTurnToolOutput(db, { ...session, resultId });
    if (bytes) last = { resultId, bytes };
    return bytes;
  };
}
