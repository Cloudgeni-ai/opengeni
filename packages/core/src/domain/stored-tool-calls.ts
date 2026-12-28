import {
  nestedPostgresSqlState,
  noteToolCallsRead,
  observeWholeToolCalls,
  sessionToolCallFiles,
  shortJsonResult,
  StoredToolCallsNeededError,
  visibleChatScope,
  type WholeToolCall,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { HTTPException } from "hono/http-exception";
import { readSessionToolCallFile, sessionToolCallPages } from "./session-tool-call-file";
import { putStoredChatRowsBack, type StoredChatRowsDeps } from "./stored-chat-rows";

const DAY_MS = 24 * 60 * 60 * 1_000;
/** A file is only needed again if a pass moved it in between. */
const ROUNDS_PER_FILE = 3;

/** Who asked for the full content. */
export type StoredToolCallReader =
  | "events_page"
  | "event_stream"
  | "agent_event_read"
  | "console"
  | "agent_test_chat"
  | "teams"
  | "annotation";

export type StoredToolCallDeps = StoredChatRowsDeps & {
  settings?: { toolCallStorage: "off" | "compare" | "move"; toolCallAfterDays: number } | undefined;
  observability?: Pick<Observability, "incrementCounter" | "warn"> | undefined;
};

const unavailable = (cause?: unknown) =>
  new HTTPException(503, {
    message: "This chat's older tool calls can't be read in full right now. Try again later.",
    cause,
  });

const READ_ONLY_TRANSACTION = "25006";

/**
 * Run a read that asks for the full content of tool calls. Old ones may be in
 * object storage (docs/session-storage-lifecycle.md, "Old tool calls"). The
 * read then stops, having found them with the reader's own rights; their files are put
 * back in the rows and it runs again. It never gets a shortened call.
 */
export async function withStoredToolCalls<T>(
  deps: StoredToolCallDeps,
  reader: StoredToolCallReader,
  chat: { workspaceId: string; sessionId: string },
  read: () => Promise<T>,
): Promise<T> {
  const rounds = new Map<string, number>();
  const putBack: string[] = [];
  const calls = new Map<number, WholeToolCall>();
  try {
    for (;;) {
      try {
        return await observeWholeToolCalls((call) => calls.set(call.sequence, call), read);
      } catch (error) {
        if (!(error instanceof StoredToolCallsNeededError)) throw error;
        for (const id of error.fileIds) {
          const round = (rounds.get(id) ?? 0) + 1;
          if (round > ROUNDS_PER_FILE) throw unavailable(error);
          rounds.set(id, round);
        }
        const scope = await visibleChatScope(deps.db, error.workspaceId, error.sessionId);
        if (!scope) throw unavailable(error);
        await putStoredChatRowsBack(
          deps,
          scope,
          error.fileIds,
          {
            files: sessionToolCallFiles,
            pages: (path) => sessionToolCallPages(readSessionToolCallFile(path)),
          },
          unavailable,
          (file) => putBack.push(file),
        ).catch((cause: unknown) => {
          throw nestedPostgresSqlState(cause) === READ_ONLY_TRANSACTION
            ? unavailable(cause)
            : cause;
        });
      }
    }
  } finally {
    await noteReads(deps, reader, chat, [...calls.values()], putBack);
  }
}

async function noteReads(
  deps: StoredToolCallDeps,
  reader: StoredToolCallReader,
  chat: { workspaceId: string; sessionId: string },
  calls: readonly WholeToolCall[],
  putBack: readonly string[],
): Promise<void> {
  const { settings } = deps;
  const counts = settings !== undefined && settings.toolCallStorage !== "off";
  const before = Date.now() - (settings?.toolCallAfterDays ?? 0) * DAY_MS;
  const old = calls.filter(
    ({ occurredAt }) => occurredAt === undefined || new Date(occurredAt).getTime() < before,
  );
  if (putBack.length === 0 && (!counts || old.length === 0)) return;
  try {
    const read = await noteToolCallsRead(deps.db, {
      ...chat,
      calls: old.flatMap(({ sequence, type, payload, preview }) => {
        if (!preview || type !== "agent.toolCall.output") return [{ sequence, readable: false }];
        // Already a preview, so nothing had to be whole.
        if (Object.hasOwn(Object(payload), "outputPreview")) return [];
        return [{ sequence, readable: shortJsonResult(JSON.stringify(payload)) !== null }];
      }),
      since: counts ? new Date(before) : null,
      putBack,
    });
    for (const { content, calls: count, chars } of read) {
      deps.observability?.incrementCounter({
        name: "opengeni_stored_tool_calls_read_total",
        help: "Old tool calls whose files a full read puts back in the database, or would once they are moved",
        labels: { reader, content },
        amount: count,
      });
      deps.observability?.incrementCounter({
        name: "opengeni_stored_tool_call_chars_read_total",
        help: "Characters of the old tool calls whose files a full read puts back, or would",
        labels: { reader, content },
        amount: chars,
      });
    }
  } catch (error) {
    // Only a count; the reader has its answer.
    deps.observability?.warn("a read of old tool calls was not counted", {
      errorName: error instanceof Error ? error.name : "unknown",
      sqlState: nestedPostgresSqlState(error) ?? undefined,
    });
  }
}
