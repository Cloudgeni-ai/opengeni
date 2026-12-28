import type { SessionEvent } from "@opengeni/contracts";
import {
  nestedPostgresSqlState,
  noteToolCallsRead,
  sessionToolCallFiles,
  shortJsonResult,
  StoredToolCallsNeededError,
  visibleChatScope,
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
  read: () => Promise<T>,
  eventsOf?: (result: T) => readonly SessionEvent[],
  /** Whether `read` asks for results as previews. */
  previews = false,
): Promise<T> {
  const rounds = new Map<string, number>();
  const putBack: string[] = [];
  for (;;) {
    try {
      const result = await read();
      if (eventsOf) await noteReads(deps, reader, eventsOf(result), previews, putBack);
      return result;
    } catch (error) {
      if (!(error instanceof StoredToolCallsNeededError)) throw error;
      for (const id of error.fileIds) {
        const round = (rounds.get(id) ?? 0) + 1;
        if (round > ROUNDS_PER_FILE) throw unavailable(error);
        rounds.set(id, round);
      }
      const chat = await visibleChatScope(deps.db, error.workspaceId, error.sessionId);
      if (!chat) throw unavailable(error);
      const files = await putStoredChatRowsBack(
        deps,
        chat,
        error.fileIds,
        {
          files: sessionToolCallFiles,
          pages: (path) => sessionToolCallPages(readSessionToolCallFile(path)),
        },
        unavailable,
      ).catch((cause: unknown) => {
        throw nestedPostgresSqlState(cause) === READ_ONLY_TRANSACTION ? unavailable(cause) : cause;
      });
      putBack.push(...files);
    }
  }
}

/** JSON results are whole in a preview, but most would show there without their file. */
const previewNeedsFile = (event: SessionEvent): boolean =>
  event.type !== "agent.toolCall.output" || shortJsonResult(JSON.stringify(event.payload)) === null;

/** Old enough and large enough that it could be in a file. */
const mayBeStored = (event: SessionEvent, before: number): boolean =>
  (event.type === "agent.toolCall.created" || event.type === "agent.toolCall.output") &&
  Date.parse(event.occurredAt) < before &&
  !(
    event.type === "agent.toolCall.output" && Object.hasOwn(Object(event.payload), "outputPreview")
  );

async function noteReads(
  deps: StoredToolCallDeps,
  reader: StoredToolCallReader,
  events: readonly SessionEvent[],
  previews: boolean,
  putBack: readonly string[],
): Promise<void> {
  const { settings } = deps;
  const counts = settings !== undefined && settings.toolCallStorage !== "off";
  if (!counts && putBack.length === 0) return;
  const before = Date.now() - (settings?.toolCallAfterDays ?? 0) * DAY_MS;
  const old = events.filter(
    (event) => mayBeStored(event, before) && (!previews || previewNeedsFile(event)),
  );
  const [first] = old;
  if (!first) return;
  try {
    const read = await noteToolCallsRead(deps.db, {
      workspaceId: first.workspaceId,
      sessionId: first.sessionId,
      sequences: old.map((event) => event.sequence),
      since: counts ? new Date(before) : null,
      putBack,
    });
    for (const { content, calls, chars } of read) {
      deps.observability?.incrementCounter({
        name: "opengeni_stored_tool_calls_read_total",
        help: "Old tool calls whose files a full read puts back in the database, or would once they are moved",
        labels: { reader, content },
        amount: calls,
      });
      deps.observability?.incrementCounter({
        name: "opengeni_stored_tool_call_chars_read_total",
        help: "Characters of the old tool calls whose files a full read puts back, or would",
        labels: { reader, content },
        amount: chars,
      });
    }
  } catch (error) {
    // Only a count; the reader has the whole content.
    deps.observability?.warn("a read of old tool calls was not counted", {
      errorName: error instanceof Error ? error.name : "unknown",
      sqlState: nestedPostgresSqlState(error) ?? undefined,
    });
  }
}
