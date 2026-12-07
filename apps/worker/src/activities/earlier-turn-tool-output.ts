import { PROMPT_CACHE_IDLE_GAP_MS } from "@opengeni/contracts";
import { getSessionHistoryItemById, type Database } from "@opengeni/db";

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
 * Clearing rewrites the history from the first newly cleared output, so the
 * provider re-reads everything after it. To keep a warm prompt cache, the
 * cleared set only grows at the start of a turn that follows an idle gap
 * (PROMPT_CACHE_IDLE_GAP_MS, when the cache has likely expired anyway), or
 * when more than EARLIER_TURN_TOOL_OUTPUT_INLINE_MAX_BYTES of earlier turns'
 * output would stay in context. Both are decided from the stored rows, so
 * every request of a turn, its compaction and every later turn reproduce the
 * same cleared set.
 */

/** Earlier turns' tool output kept in context while turns follow closely. */
export const EARLIER_TURN_TOOL_OUTPUT_INLINE_MAX_BYTES = 120_000;
/** Outputs below this size stay: the note would save little. */
export const EARLIER_TURN_TOOL_OUTPUT_MIN_BYTES = 2_048;

const TOOL_RESULT_TYPES = new Set([
  "function_call_result",
  "function_call_output",
  "custom_tool_call_output",
]);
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

function clearableBytes(item: Record<string, unknown>): number {
  const text = toolResultOutputText(item);
  if (text === null) return 0;
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes >= EARLIER_TURN_TOOL_OUTPUT_MIN_BYTES ? bytes : 0;
}

/**
 * Which earlier turns' tool outputs a turn's model history clears, decided
 * from the stored rows (see the module comment). Only outputs written before
 * the start of the latest clearing turn are cleared; the current turn's own
 * outputs never are. Rows without a timestamp never start a cold turn.
 */
export function earlierTurnToolOutputsToClear(
  rows: readonly EarlierTurnToolOutputRow[],
  options: { idleGapMs?: number; inlineMaxBytes?: number } = {},
): EarlierTurnToolOutputPlan {
  const idleGapMs = options.idleGapMs ?? PROMPT_CACHE_IDLE_GAP_MS;
  const inlineMaxBytes = options.inlineMaxBytes ?? EARLIER_TURN_TOOL_OUTPUT_INLINE_MAX_BYTES;
  // A turn starts when its earliest row was written: rows stored later in the
  // turn may sit before its first message.
  const turnStart = new Map<string, number>();
  for (const row of rows) {
    const at = row.createdAt?.getTime();
    if (!row.turnId || at === undefined || !Number.isFinite(at)) continue;
    const known = turnStart.get(row.turnId);
    if (known === undefined || at < known) turnStart.set(row.turnId, at);
  }
  const seen = new Set<string>();
  let clearedBefore = 0;
  let inlineBytes = 0;
  let lastAt: number | undefined;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.turnId && !seen.has(row.turnId)) {
      seen.add(row.turnId);
      const start = turnStart.get(row.turnId);
      const cold = start !== undefined && lastAt !== undefined && start - lastAt >= idleGapMs;
      if (inlineBytes > 0 && (cold || inlineBytes > inlineMaxBytes)) {
        clearedBefore = index;
        inlineBytes = 0;
      }
    }
    inlineBytes += clearableBytes(row.item);
    const at = row.createdAt?.getTime();
    if (at !== undefined && Number.isFinite(at) && (lastAt === undefined || at > lastAt)) {
      lastAt = at;
    }
  }
  if (clearedBefore === 0) return NO_EARLIER_TURN_TOOL_OUTPUT_CLEARED;
  const plan = new Map<string, ClearedToolOutput>();
  for (let index = 0; index < clearedBefore; index += 1) {
    const { id, item } = rows[index]!;
    const bytes = clearableBytes(item);
    const callId = toolCallId(item);
    if (bytes > 0 && callId) plan.set(callId, { resultId: id, bytes });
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
 * that are no longer text-only, are returned unchanged.
 */
export function clearEarlierTurnToolOutputs(
  history: Array<Record<string, unknown>>,
  plan: EarlierTurnToolOutputPlan,
): Array<Record<string, unknown>> {
  if (plan.size === 0) return history;
  let changed = false;
  const projected = history.map((item) => {
    const callId = toolCallId(item);
    const cleared = callId ? plan.get(callId) : undefined;
    if (!cleared || toolResultOutputText(item) === null) return item;
    changed = true;
    const text = clearedToolOutputNote(cleared);
    const output = item.output;
    if (typeof output === "string") return { ...item, output: text };
    if (Array.isArray(output)) return { ...item, output: [{ type: "input_text", text }] };
    const record = output as Record<string, unknown>;
    if (Array.isArray(record.content)) {
      return { ...item, output: { ...record, content: [{ type: "text", text }] } };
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
