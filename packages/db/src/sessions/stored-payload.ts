import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionEvent } from "@opengeni/contracts";
import { type SQL, type SQLWrapper, sql } from "drizzle-orm";

/**
 * The payload of an old tool call may be shortened in its row, with the whole of
 * it in object storage (`session-tool-call-files.ts`). This key inside the
 * shortened payload names the file and the size of the whole, and says when a
 * result was JSON text that is no longer readable (`json`): previews show JSON
 * whole, so that one is put back first. A shortened
 * payload is never returned as if it were the event: a read that asks for the
 * full content stops with `StoredToolCallsNeededError`.
 */
export const STORED_PAYLOAD_KEY = "opengeniStoredPayload";

/** Above every shortened payload, so larger ones are never unpacked to look for the key. */
export const SHORTENED_PAYLOAD_MAX_BYTES = 24_000;

/** The key's value, or null for every payload that is whole. */
export const storedPayloadMarker = (event: { type: SQLWrapper; payload: SQLWrapper }): SQL =>
  sql`(case when ${event.type} in ('agent.toolCall.created', 'agent.toolCall.output')
    and pg_column_size(${event.payload}) <= ${sql.raw(String(SHORTENED_PAYLOAD_MAX_BYTES + 1_000))}
    then ${event.payload} -> ${sql.raw(`'${STORED_PAYLOAD_KEY}'`)} end)`;

/** The full content of these tool calls has to be put back in the rows first. */
export class StoredToolCallsNeededError extends Error {
  readonly code = "stored_tool_calls_needed";

  constructor(
    readonly workspaceId: string,
    readonly sessionId: string,
    readonly fileIds: ReadonlySet<string>,
  ) {
    super("the full content of these old tool calls is in object storage");
    this.name = "StoredToolCallsNeededError";
  }
}

/** A tool call that a read needed whole. */
export type WholeToolCall = {
  sequence: number;
  type: string;
  /** Absent when the read hasn't loaded it at this point. */
  payload?: unknown;
  /** Absent when the read doesn't know it. */
  occurredAt?: Date | string;
  /** The read asked for results as previews. */
  preview: boolean;
};

const wholeReads = new AsyncLocalStorage<(call: WholeToolCall) => void>();

/** Runs a read and names every tool call it needs whole, also those it then has no room for. */
export const observeWholeToolCalls = <T>(
  observe: (call: WholeToolCall) => void,
  read: () => Promise<T>,
): Promise<T> => wholeReads.run(observe, read);

export function noteWholeToolCalls(
  rows: readonly Omit<WholeToolCall, "preview">[],
  preview = false,
): void {
  const observe = wholeReads.getStore();
  if (!observe) return;
  for (const row of rows) {
    if (row.type !== "agent.toolCall.created" && row.type !== "agent.toolCall.output") continue;
    observe({ ...row, preview });
  }
}

type StoredRow = Pick<SessionEvent, "workspaceId" | "sessionId"> & {
  type: string;
  payload: unknown;
};

function storedFileId(row: Pick<StoredRow, "type" | "payload">): string | null {
  if (row.type !== "agent.toolCall.created" && row.type !== "agent.toolCall.output") return null;
  const marker = (row.payload as Record<string, unknown> | null)?.[STORED_PAYLOAD_KEY];
  const fileId = (marker as { fileId?: unknown } | null | undefined)?.fileId;
  return typeof fileId === "string" ? fileId : null;
}

/** Throws when a row's content is in storage, naming every file the rows need. */
export function requireWholePayloads(rows: readonly StoredRow[]): void {
  const needed = new Map<string, StoredRow>();
  for (const row of rows) {
    const fileId = storedFileId(row);
    if (fileId) needed.set(fileId, row);
  }
  const [first] = needed.values();
  if (first) {
    throw new StoredToolCallsNeededError(
      first.workspaceId,
      first.sessionId,
      new Set(needed.keys()),
    );
  }
}

/**
 * An event's decoded payload for an archive's transcript, which is written
 * without asking storage: a shortened one says that it is cut, as the summaries
 * do, and how large the whole is.
 */
export function transcriptPayload(event: { type: string; payload: unknown }): unknown {
  if (!storedFileId(event)) return event.payload;
  const { [STORED_PAYLOAD_KEY]: marker, ...kept } = event.payload as Record<string, unknown>;
  return {
    ...kept,
    _monitoring: {
      payloadTruncated: true,
      projectedPayloadBytes: (marker as { bytes?: number }).bytes ?? null,
    },
  };
}

/** No longer than the head and tail that stay of any other long text. */
const SHORT_JSON_MAX_CHARS = 1_536;

/**
 * The JSON text a tool answered with, made short enough to stay in the row and
 * still JSON: long strings lose their end and long lists their last entries, but
 * every field stays. What reads the whole text to know how the call went (the
 * web chat and the phone app do) then finds the same in this one. Null when it
 * can't be made short enough, or names an image that the row has to draw.
 */
export function shortJsonResult(payloadText: string): { path: string[]; text: string } | null {
  try {
    const first = firstText((JSON.parse(payloadText) as { output?: unknown }).output);
    if (!first || !/^\s*[[{]/u.test(first.text) || /"artifactId\\*"/u.test(first.text)) return null;
    const value: unknown = JSON.parse(first.text);
    for (const [chars, entries] of [
      [1_024, 8],
      [512, 8],
      [160, 3],
      [80, 1],
    ] as const) {
      const text = JSON.stringify(shorter(value, chars, entries));
      if (text.length <= SHORT_JSON_MAX_CHARS) return { path: first.path, text };
    }
  } catch {
    // Not JSON after all, or nested too deep to walk.
  }
  return null;
}

/** The text `toolOutputIsJson` looks at, and where it stands in the payload. */
function firstText(output: unknown): { path: string[]; text: string } | null {
  if (typeof output === "string") return { path: ["output"], text: output };
  for (const path of [["text"], ["0", "text"], ["content", "0", "text"]]) {
    let value = output;
    for (const key of path) {
      value = value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;
    }
    if (typeof value === "string") return { path: ["output", ...path], text: value };
  }
  return null;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function shorter(value: unknown, chars: number, entries: number): unknown {
  if (typeof value === "string") {
    if (value.length <= chars) return value;
    const inner = /^\s*[[{]/u.test(value) ? parsed(value) : undefined;
    // JSON inside JSON is read the same way, so it stays JSON too.
    if (inner !== undefined) return JSON.stringify(shorter(inner, chars, entries));
    // At white space, so that no part of a credential is left. The same words as
    // in a preview, which readers know.
    const head = value.slice(0, chars).replace(/\S+$/u, "");
    return `${head}\n…[${value.length - head.length} characters omitted from this preview]…\n`;
  }
  if (Array.isArray(value)) {
    return value.slice(0, entries).map((entry) => shorter(entry, chars, entries));
  }
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [key, shorter(field, chars, entries)]),
  );
}
