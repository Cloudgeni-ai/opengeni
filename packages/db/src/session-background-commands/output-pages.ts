import { CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE } from "@opengeni/contracts";
import { and, asc, desc, eq, gte, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { fromPostgresLosslessJson } from "../lossless-json";
import { commandOutputClientEventIdPrefix } from "../session-command-output";
import { getSessionBackgroundCommand, observeSessionBackgroundCommandCompletion } from "./commands";
import type { SessionCommandIdentity } from "./identity";
import type { CommandOutputRow, CommandOutputRows } from "./output-rows";
import {
  listStoredCommandOutput,
  type ReadStoredCommandOutput,
  StoredCommandOutputNeeded,
  withStoredCommandOutput,
} from "./stored-output";

export const COMMAND_OUTPUT_DEFAULT_BYTES = 16_384;

export const COMMAND_OUTPUT_MAX_BYTES = 65_536;

export const COMMAND_OUTPUT_PAGE_ROWS = 64;

export function parseCommandOutputCursor(cursor: string | undefined, commandId: string) {
  if (cursor === undefined) return { sequence: 0, offset: 0 };
  if (cursor.length > 128) throw new Error("Invalid command output cursor");
  const parts = cursor.split(":");
  if (
    parts.length !== 3 ||
    parts[0] !== commandId ||
    !/^\d+$/.test(parts[1]!) ||
    !/^\d+$/.test(parts[2]!)
  ) {
    throw new Error("Invalid command output cursor");
  }
  const sequence = Number(parts[1]);
  const offset = Number(parts[2]);
  if (!Number.isSafeInteger(sequence) || !Number.isSafeInteger(offset))
    throw new Error("Invalid command output cursor");
  return { sequence, offset };
}

export type { CommandOutputRow };

type CommandOutputChunk = {
  sequence: number;
  stream: "stdout" | "stderr";
  streamFidelity: "separate" | "merged" | "unknown";
  chunk: string;
};

function commandOutputRowText(row: CommandOutputRow): {
  text: string;
  stream: CommandOutputChunk["stream"];
  streamFidelity: CommandOutputChunk["streamFidelity"];
  gaps: string[];
} {
  const payload = fromPostgresLosslessJson(row.payload, row.payloadCodecVersion) as Record<
    string,
    unknown
  >;
  const gaps: string[] = [];
  if (typeof payload?.chunk !== "string") gaps.push("retained_event_has_no_output_chunk");
  if (payload?.commandReadProjectionGap === true) gaps.push("retained_event_exceeds_read_limit");
  if (payload?.truncation && typeof payload.truncation === "object")
    gaps.push("output_truncated_at_retention_boundary");
  return {
    text: typeof payload?.chunk === "string" ? payload.chunk : "",
    stream: payload?.stream === "stderr" ? "stderr" : "stdout",
    streamFidelity:
      payload?.streamFidelity === "merged"
        ? "merged"
        : payload?.streamFidelity === "separate"
          ? "separate"
          : "unknown",
    gaps,
  };
}

/** Cursor offsets are UTF-16 positions at code-point boundaries; budgets are UTF-8 bytes. */
export function projectCommandOutputPage(input: {
  commandId: string;
  cursor?: string | undefined;
  maxOutputBytes?: number | undefined;
  rows: CommandOutputRow[];
  /** Rows one page may use; defaults to COMMAND_OUTPUT_PAGE_ROWS. */
  pageRows?: number | undefined;
}) {
  const start = parseCommandOutputCursor(input.cursor, input.commandId);
  const budget = input.maxOutputBytes ?? COMMAND_OUTPUT_DEFAULT_BYTES;
  if (!Number.isSafeInteger(budget) || budget < 4 || budget > COMMAND_OUTPUT_MAX_BYTES)
    throw new Error("maxOutputBytes must be between 4 and 65536");
  let remaining = budget;
  let sequence = start.sequence;
  let offset = start.offset;
  const chunks: CommandOutputChunk[] = [];
  const gaps: string[] = [];
  if (start.offset > 0 && input.rows[0]?.sequence !== start.sequence)
    gaps.push("cursor_output_no_longer_retained");
  let consumed = 0;
  for (const row of input.rows.slice(0, input.pageRows ?? COMMAND_OUTPUT_PAGE_ROWS)) {
    const { text, stream, streamFidelity, gaps: rowGaps } = commandOutputRowText(row);
    gaps.push(...rowGaps);
    const begin = row.sequence === start.sequence ? start.offset : 0;
    if (
      begin > 0 &&
      begin < text.length &&
      text.charCodeAt(begin - 1) >= 0xd800 &&
      text.charCodeAt(begin - 1) <= 0xdbff &&
      text.charCodeAt(begin) >= 0xdc00 &&
      text.charCodeAt(begin) <= 0xdfff
    ) {
      throw new Error("Invalid command output cursor: offset splits a Unicode code point");
    }
    if (begin > text.length) gaps.push("cursor_output_no_longer_retained");
    let end = Math.min(begin, text.length);
    for (const character of text.slice(end)) {
      const bytes = Buffer.byteLength(character, "utf8");
      if (bytes > remaining) break;
      remaining -= bytes;
      end += character.length;
    }
    if (end > begin)
      chunks.push({
        sequence: row.sequence,
        stream,
        streamFidelity,
        chunk: text.slice(begin, end),
      });
    if (end < text.length) {
      sequence = row.sequence;
      offset = end;
      break;
    }
    sequence = row.sequence + 1;
    offset = 0;
    consumed++;
  }
  return {
    chunks,
    nextCursor: `${input.commandId}:${sequence}:${offset}`,
    hasMore: consumed < input.rows.length,
    retention: {
      source: "retained_session_events" as const,
      completeness: "unknown" as const,
      gaps: [...new Set(gaps)],
    },
  };
}

/**
 * The last `maxOutputBytes` UTF-8 bytes of a command's retained output that
 * start at or after `from`, from at most `rowLimit` rows. `rows` are the newest
 * rows first, as commandOutputTailQuery returns them with one extra row, so a
 * row beyond the limit proves that older output remains. `start` is the cursor
 * of the first returned character; `endCursor` follows the newest row.
 */
export function projectCommandOutputTail(input: {
  commandId: string;
  from: { sequence: number; offset: number };
  maxOutputBytes: number;
  rows: CommandOutputRow[];
  rowLimit?: number | undefined;
}) {
  const rowLimit = Math.max(1, input.rowLimit ?? COMMAND_OUTPUT_PAGE_ROWS);
  let remaining = Math.max(0, input.maxOutputBytes);
  const chunks: CommandOutputChunk[] = [];
  const gaps: string[] = [];
  let start = { sequence: input.from.sequence, offset: input.from.offset };
  let reachedFrom = true;
  const newest = input.rows[0];
  const endCursor = newest
    ? `${input.commandId}:${newest.sequence + 1}:0`
    : `${input.commandId}:${input.from.sequence}:${input.from.offset}`;
  for (const row of input.rows.slice(0, rowLimit)) {
    if (row.sequence < input.from.sequence) break;
    const { text, stream, streamFidelity, gaps: rowGaps } = commandOutputRowText(row);
    gaps.push(...rowGaps);
    const floor =
      row.sequence === input.from.sequence ? Math.min(input.from.offset, text.length) : 0;
    let begin = text.length;
    while (begin > floor) {
      // Step back one code point, never splitting a surrogate pair.
      let step = 1;
      const low = text.charCodeAt(begin - 1);
      if (begin - 2 >= floor && low >= 0xdc00 && low <= 0xdfff) {
        const high = text.charCodeAt(begin - 2);
        if (high >= 0xd800 && high <= 0xdbff) step = 2;
      }
      const bytes = Buffer.byteLength(text.slice(begin - step, begin), "utf8");
      if (bytes > remaining) break;
      remaining -= bytes;
      begin -= step;
    }
    if (begin < text.length)
      chunks.unshift({ sequence: row.sequence, stream, streamFidelity, chunk: text.slice(begin) });
    if (begin > floor) {
      start = { sequence: row.sequence, offset: begin };
      reachedFrom = false;
      break;
    }
    start = { sequence: row.sequence, offset: floor };
  }
  // A fetched row beyond the limit lies between `from` and the oldest used row.
  const beyond = input.rows[rowLimit];
  if (reachedFrom && beyond !== undefined && beyond.sequence >= input.from.sequence) {
    reachedFrom = false;
  }
  return {
    chunks,
    start,
    startCursor: `${input.commandId}:${start.sequence}:${start.offset}`,
    reachedFrom,
    endCursor,
    gaps: [...new Set(gaps)],
  };
}

function commandOutputScanFilter(input: SessionCommandIdentity, fromSequence: number) {
  // See commandOutputPageQuery for why the client event id prefix bounds the scan.
  const clientIdFrom = commandOutputClientEventIdPrefix(input.commandId);
  const clientIdBefore = `${clientIdFrom.slice(0, -1)};`;
  return and(
    eq(schema.sessionEvents.workspaceId, input.workspaceId),
    eq(schema.sessionEvents.sessionId, input.sessionId),
    sql`${schema.sessionEvents.type} = 'sandbox.command.output.delta'`,
    sql`${schema.sessionEvents.clientEventId} collate "C" >= ${clientIdFrom}`,
    sql`${schema.sessionEvents.clientEventId} collate "C" < ${clientIdBefore}`,
    sql`${schema.sessionEvents.payload} ->> 'commandId' = ${input.commandId}`,
    gte(schema.sessionEvents.sequence, fromSequence),
  );
}

/**
 * The newest `rowLimit + 1` output rows of one command, newest first, from a
 * sequence on; the extra row shows whether older output remains.
 */
export function commandOutputTailQuery(
  tx: Database,
  input: SessionCommandIdentity,
  fromSequence: number,
  rowLimit: number = COMMAND_OUTPUT_PAGE_ROWS,
) {
  return tx
    .select({
      sequence: schema.sessionEvents.sequence,
      payload: sql<unknown>`case when octet_length(${schema.sessionEvents.payload}::text) <= 262144
      then ${schema.sessionEvents.payload}
      else jsonb_build_object('commandReadProjectionGap', true) end`,
      payloadCodecVersion: schema.sessionEvents.payloadCodecVersion,
    })
    .from(schema.sessionEvents)
    .where(commandOutputScanFilter(input, fromSequence))
    .orderBy(desc(schema.sessionEvents.sequence))
    .limit(Math.max(1, rowLimit) + 1);
}

/**
 * How many output rows of one command lie strictly between two sequences. It
 * reads only the event index range, never a payload, so its cost does not grow
 * with the size of the output.
 */
export async function commandOutputRowsBetween(
  tx: Database,
  input: SessionCommandIdentity,
  afterSequence: number,
  beforeSequence: number,
  /** Count at most this many rows (the result is then a lower bound). */
  rowLimit?: number,
): Promise<number> {
  if (beforeSequence - afterSequence <= 1) return 0;
  const clientIdFrom = commandOutputClientEventIdPrefix(input.commandId);
  const clientIdBefore = `${clientIdFrom.slice(0, -1)};`;
  const between = and(
    eq(schema.sessionEvents.workspaceId, input.workspaceId),
    eq(schema.sessionEvents.sessionId, input.sessionId),
    sql`${schema.sessionEvents.type} = 'sandbox.command.output.delta'`,
    sql`${schema.sessionEvents.clientEventId} collate "C" >= ${clientIdFrom}`,
    sql`${schema.sessionEvents.clientEventId} collate "C" < ${clientIdBefore}`,
    sql`${schema.sessionEvents.sequence} > ${afterSequence}`,
    sql`${schema.sessionEvents.sequence} < ${beforeSequence}`,
  );
  if (rowLimit !== undefined) {
    const bounded = tx
      .select({ sequence: schema.sessionEvents.sequence })
      .from(schema.sessionEvents)
      .where(between)
      .limit(Math.max(1, rowLimit))
      .as("bounded_output_rows");
    const [row] = await tx.select({ rows: sql<string | number>`count(*)` }).from(bounded);
    const rows = Number(row?.rows ?? 0);
    return Number.isSafeInteger(rows) && rows > 0 ? rows : 0;
  }
  const [row] = await tx
    .select({ rows: sql<string | number>`count(*)` })
    .from(schema.sessionEvents)
    .where(between);
  const rows = Number(row?.rows ?? 0);
  return Number.isSafeInteger(rows) && rows > 0 ? rows : 0;
}

/** One page of a command's retained output rows, from the cursor sequence on. */
export function commandOutputPageQuery(
  tx: Database,
  input: SessionCommandIdentity,
  fromSequence: number,
  pageRows: number = COMMAND_OUTPUT_PAGE_ROWS,
) {
  // Bound the scan by the command's client event id prefix in byte order: under
  // row-level security only leakproof comparisons narrow an index scan, and the
  // JSON `commandId` key is not one, so filtering on it alone walked every
  // output chunk of the whole session on each read. ";" is the byte after ":".
  // The type stays a literal so cached generic plans can still prove the
  // partial index predicate.
  const clientIdFrom = commandOutputClientEventIdPrefix(input.commandId);
  const clientIdBefore = `${clientIdFrom.slice(0, -1)};`;
  return tx
    .select({
      sequence: schema.sessionEvents.sequence,
      // Bound legacy payloads in SQL too: LIMIT alone cannot bound one old event.
      // Oversized historical rows carry explicit loss rather than allocating an
      // unbounded JSON value in the API process.
      payload: sql<unknown>`case when octet_length(${schema.sessionEvents.payload}::text) <= 262144
      then ${schema.sessionEvents.payload}
      else jsonb_build_object('commandReadProjectionGap', true) end`,
      payloadCodecVersion: schema.sessionEvents.payloadCodecVersion,
    })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        sql`${schema.sessionEvents.type} = 'sandbox.command.output.delta'`,
        sql`${schema.sessionEvents.clientEventId} collate "C" >= ${clientIdFrom}`,
        sql`${schema.sessionEvents.clientEventId} collate "C" < ${clientIdBefore}`,
        sql`${schema.sessionEvents.payload} ->> 'commandId' = ${input.commandId}`,
        gte(schema.sessionEvents.sequence, fromSequence),
      ),
    )
    .orderBy(asc(schema.sessionEvents.sequence))
    .limit(pageRows + 1);
}

/**
 * The output a read returns from `cursor`. Without `headAndTail` this is one
 * page from the cursor. With it, output that fits the budget is returned
 * whole; larger output returns its start (half the budget, at most half the
 * page rows) as `chunks` and its end as `tail`, with the approximate size of
 * the omitted middle. Head and tail together never exceed one page of rows.
 * `nextCursor` then points at the start of the omitted middle, so paging from
 * it still visits every byte, and `endCursor` follows the newest output.
 */
async function readCommandOutputWindow(
  db: Database,
  input: SessionCommandIdentity & {
    cursor?: string | undefined;
    maxOutputBytes?: number | undefined;
    headAndTail?: boolean | undefined;
    readStored: ReadStoredCommandOutput;
  },
  cursor: { sequence: number; offset: number },
) {
  const loaded = new Map<string, CommandOutputRow[]>();
  for (let ahead = 0; ; ahead = Math.min(ahead * 2 + 1, STORED_FILES_AHEAD)) {
    try {
      return await withRlsContext(
        db,
        input,
        async (tx) => {
          const stored = await listStoredCommandOutput(tx, input, cursor.sequence);
          return await readCommandOutputWindowInTransaction(
            tx,
            input,
            cursor,
            withStoredCommandOutput(databaseCommandOutput(tx, input), stored, loaded),
          );
        },
        // One snapshot: a row that moves meanwhile is seen here or in its file.
        { isolationLevel: "repeatable read" },
      );
    } catch (error) {
      if (!(error instanceof StoredCommandOutputNeeded)) throw error;
      // Fetched between transactions; then the read starts over.
      // A read that needs many files fetches more at a time. One it may not need
      // after all doesn't fail it.
      const [rows] = await Promise.all([
        input.readStored(error.file, input.commandId),
        ...error.next.slice(0, ahead).map(async (file) => {
          const early = await input.readStored(file, input.commandId).catch(() => null);
          if (early) loaded.set(file.objectKey, early);
        }),
      ]);
      loaded.set(error.file.objectKey, rows);
    }
  }
}

/** The most files a read fetches together with the one it needs. */
const STORED_FILES_AHEAD = 7;

const databaseCommandOutput = (tx: Database, input: SessionCommandIdentity): CommandOutputRows => ({
  page: async (from, limit) => await commandOutputPageQuery(tx, input, from, limit),
  tail: async (from, limit) => await commandOutputTailQuery(tx, input, from, limit),
  between: async (after, before, limit) =>
    await commandOutputRowsBetween(tx, input, after, before, limit),
});

/** readCommandOutputWindow on a transaction that already holds the RLS scope.
 * `pageRows` bounds the rows one window reads (head and tail together). */
export async function readCommandOutputWindowInTransaction(
  tx: Database,
  input: SessionCommandIdentity & {
    cursor?: string | undefined;
    maxOutputBytes?: number | undefined;
    headAndTail?: boolean | undefined;
    pageRows?: number | undefined;
    /** Count at most this many omitted rows; beyond it the size is not estimated. */
    omittedRowsCountLimit?: number | undefined;
  },
  cursor: { sequence: number; offset: number },
  /** Only the database's: output moves to files once its command has ended. */
  output: CommandOutputRows = databaseCommandOutput(tx, input),
) {
  const pageRows = input.pageRows ?? COMMAND_OUTPUT_PAGE_ROWS;
  const rows = await output.page(cursor.sequence, pageRows);
  const page = projectCommandOutputPage({ ...input, rows, pageRows });
  if (!input.headAndTail) return page;
  if (!page.hasMore) return { ...page, endCursor: page.nextCursor };
  const budget = input.maxOutputBytes ?? COMMAND_OUTPUT_DEFAULT_BYTES;
  const head = projectCommandOutputPage({
    ...input,
    rows: rows.slice(0, Math.floor(pageRows / 2)),
    maxOutputBytes: Math.max(4, Math.floor(budget / 2)),
    pageRows,
  });
  const headBytes = head.chunks.reduce(
    (total, chunk) => total + Buffer.byteLength(chunk.chunk, "utf8"),
    0,
  );
  const headEnd = parseCommandOutputCursor(head.nextCursor, input.commandId);
  const tailRowLimit = pageRows - head.chunks.length;
  const tailRows = await output.tail(headEnd.sequence, tailRowLimit);
  const tail = projectCommandOutputTail({
    commandId: input.commandId,
    from: headEnd,
    maxOutputBytes: budget - headBytes,
    rows: tailRows,
    rowLimit: tailRowLimit,
  });
  const retention = {
    ...head.retention,
    gaps: [...new Set([...head.retention.gaps, ...tail.gaps])],
  };
  const merged = () => ({
    ...head,
    chunks: [...head.chunks, ...tail.chunks],
    nextCursor: tail.endCursor,
    hasMore: false,
    retention,
    endCursor: tail.endCursor,
  });
  // Everything after the head fits: one contiguous window, nothing omitted.
  if (tail.reachedFrom) return merged();
  const textAt = (sequence: number) => {
    const row = [...rows, ...tailRows].find((candidate) => candidate.sequence === sequence);
    return row ? commandOutputRowText(row).text : "";
  };
  let omittedBytes: number;
  // True only when nothing at all lies between head and tail.
  let contiguous = false;
  if (headEnd.sequence === tail.start.sequence) {
    omittedBytes = Buffer.byteLength(
      textAt(headEnd.sequence).slice(headEnd.offset, tail.start.offset),
      "utf8",
    );
    contiguous = omittedBytes === 0;
  } else {
    // The rest of the head's last row and the start of the tail's first row
    // are exact; whole rows in between are estimated from the average size
    // of the rows this read fetched.
    const fetched = [...rows, ...tailRows];
    const average =
      fetched.reduce(
        (total, row) => total + Buffer.byteLength(commandOutputRowText(row).text, "utf8"),
        0,
      ) / Math.max(1, fetched.length);
    const between = await output.between(
      headEnd.sequence,
      tail.start.sequence,
      input.omittedRowsCountLimit,
    );
    const boundaryBytes =
      Buffer.byteLength(textAt(headEnd.sequence).slice(headEnd.offset), "utf8") +
      Buffer.byteLength(textAt(tail.start.sequence).slice(0, tail.start.offset), "utf8");
    // A count stopped at its limit gives no size: the window says "some output".
    omittedBytes =
      input.omittedRowsCountLimit !== undefined && between >= input.omittedRowsCountLimit
        ? 0
        : boundaryBytes + Math.round(between * average);
    contiguous = between === 0 && boundaryBytes === 0;
  }
  // Nothing separates head and tail: return them as one window. An estimate
  // of zero over rows that exist (such as gap rows) still pages them.
  if (contiguous) return merged();
  return {
    ...head,
    hasMore: true,
    retention,
    omitted: { bytes: omittedBytes, cursor: head.nextCursor },
    tail: { chunks: tail.chunks, cursor: tail.startCursor },
    endCursor: tail.endCursor,
  };
}

export async function readSessionBackgroundCommandOutput(
  db: Database,
  input: SessionCommandIdentity & {
    cursor?: string | undefined;
    maxOutputBytes?: number | undefined;
    /** Return the start and end of output larger than the budget (see readCommandOutputWindow). */
    headAndTail?: boolean | undefined;
    /** Fetches old output that has moved to object storage. */
    readStored?: ReadStoredCommandOutput | undefined;
  },
) {
  const cursor = parseCommandOutputCursor(input.cursor, input.commandId);
  // Validate the budget before any observation mutation.
  projectCommandOutputPage({ ...input, rows: [] });
  const command = await getSessionBackgroundCommand(db, input);
  if (!command) throw new Error("Background command not found in this session");
  const page = await readCommandOutputWindow(
    db,
    {
      ...input,
      readStored:
        input.readStored ??
        (() => {
          throw new Error("This reader can't fetch command output from object storage");
        }),
    },
    cursor,
  );
  // Only observe the terminal state actually used by this read. A finish racing
  // a running read must leave its notification pending.
  const terminal = command.state === "exited" || command.state === "lost";
  // Observation and pending-notice suppression commit together. Once that
  // receipt exists, retained paging must not take session/event write locks
  // again: an unrelated writer could otherwise block an already observed read.
  const observed =
    terminal && command.completionObservedAt === null
      ? await observeSessionBackgroundCommandCompletion(db, input)
      : command;
  return {
    commandId: command.id,
    state: command.state,
    exitCode: command.exitCode,
    settlementReason: command.settlementReason,
    ...(command.failure ? { failure: command.failure } : {}),
    terminal,
    completionObservedAt: observed?.completionObservedAt ?? null,
    ...page,
    ...(terminal && command.backgroundChildrenStopped
      ? { notice: CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE }
      : {}),
  };
}

/**
 * The end of a settled internal workspace transfer job's output (a row whose
 * purpose is `workspace_transfer`), where the job prints its receipt as its
 * last line, for the reconciler that finishes what the job did. Null for any
 * other command, or one not settled yet. This is the platform's own read of
 * its own job, never a model- or user-visible read.
 */
export async function readWorkspaceTransferCommandOutput(
  db: Database,
  input: SessionCommandIdentity,
): Promise<string | null> {
  return await withRlsContext(db, input, async (tx) => {
    const [row] = await tx
      .select({
        state: schema.sessionBackgroundCommands.state,
        output: schema.sessionBackgroundCommands.internalOutputTail,
      })
      .from(schema.sessionBackgroundCommands)
      .where(
        and(
          eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
          eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
          eq(schema.sessionBackgroundCommands.id, input.commandId),
          eq(schema.sessionBackgroundCommands.purpose, "workspace_transfer"),
        ),
      )
      .limit(1);
    if (!row || (row.state !== "exited" && row.state !== "lost")) return null;
    return row.output ?? "";
  });
}

/** Output a background command result carries, so a turn woken by it, or a
 * later turn it is delivered to, has the result without another read. */
export const BACKGROUND_COMMAND_RESULT_OUTPUT_BYTES = 8_192;

/** The stored bound (contract: 16 KiB); output plus markers stay well below it. */
export const BACKGROUND_COMMAND_RESULT_OUTPUT_MAX_TEXT_BYTES = 12_288;

/** Rows that bounded output may read: settlement runs under the session fence. */
export const BACKGROUND_COMMAND_RESULT_OUTPUT_ROWS = 16;

/** Omitted rows counted for the size estimate, so the read stays bounded for any output. */
export const BACKGROUND_COMMAND_RESULT_OMITTED_ROWS_COUNT_LIMIT = 1_000;

type CommandOutputWindow = Awaited<ReturnType<typeof readCommandOutputWindowInTransaction>>;

function outputChunksText(chunks: ReadonlyArray<{ chunk: string }>): string {
  return chunks.map((chunk) => chunk.chunk).join("");
}

/**
 * One terminal command's output window as plain text, in the words of the
 * model's `command_read` copy: the start, a marker naming the omitted middle
 * and the cursor that reads it, then the end. Empty when nothing was retained.
 */
export function commandOutputWindowText(window: CommandOutputWindow): string {
  let text = outputChunksText(window.chunks);
  if ("omitted" in window && window.omitted && "tail" in window && window.tail) {
    if (text !== "" && !text.endsWith("\n")) text += "\n";
    const size = window.omitted.bytes > 0 ? `about ${window.omitted.bytes} bytes` : "some output";
    text += `[... ${size} omitted; to read them, call command_read with cursor ${window.omitted.cursor} ...]\n`;
    text += outputChunksText(window.tail.chunks);
  } else if (window.hasMore) {
    if (text !== "" && !text.endsWith("\n")) text += "\n";
    text += `[... more output follows; to read it, call command_read with cursor ${window.nextCursor} ...]`;
  }
  if (window.retention.gaps.length > 0) {
    if (text !== "" && !text.endsWith("\n")) text += "\n";
    text += `[Some output is not retained (${window.retention.gaps.join(", ")}).]`;
  }
  return text;
}
