import type { SessionEvent } from "@opengeni/contracts";
import { type SQL, type SQLWrapper, sql } from "drizzle-orm";

/**
 * The payload of an old tool call may be shortened in its row, with the whole of
 * it in object storage (`session-tool-call-files.ts`). This key inside the
 * shortened payload names the file and the size of the whole. A shortened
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
