import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { SessionEvent } from "@opengeni/contracts";
import {
  isSecretRedactionOf,
  replaceSecretRedactionSpansInRange,
  SECRET_REDACTION_MARKER_AT_END,
  type SecretRedactionSpan,
} from "@opengeni/vaults";
import type { Database } from "./database";
import { withSessionActivityRlsContext } from "./database";
import { lockSessionEventWriteRows } from "./session-control";
import { fromPostgresLosslessJson, withLosslessContentWriteVersion } from "./lossless-json";
import * as schema from "./schema";
import {
  sessionSecretRedactorInTransaction,
  storedCommandOutputRedactionEnabled,
} from "./session-secret-output-redactions";

export type SessionCommandOutputInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  commandId: string;
  /** Stable identity of this consumed provider chunk, reused on persistence retry. */
  chunkId: string;
  stream: "stdout" | "stderr";
  streamFidelity?: "separate" | "merged";
  chunk: string;
};

/** Every output chunk of a command carries a client event id with this prefix.
 * Readers bound their scan by it (byte order), so it must never change. */
export function commandOutputClientEventIdPrefix(commandId: string) {
  return `command-output:${commandId}:`;
}

/** Frames stored per transaction by a connected capture: a statement-size
 * bound, so one transaction's parameters stay well within PostgreSQL's limit
 * while a replay of thousands of frames takes a few transactions, not one each. */
export const CONNECTED_COMMAND_OUTPUT_FRAMES_PER_TRANSACTION = 256;

/** One provider-frame identity scheme for attached reads, push and reconciliation. */
export function createConnectedCommandOutputCapture(
  db: Database,
  ids: { accountId: string; workspaceId: string; sessionId: string },
  publish?: (events: SessionEvent[]) => Promise<void>,
) {
  return async (
    commandId: string,
    frames: Array<{ sequence: string; stream: "stdout" | "stderr"; chunk: string }>,
  ) => {
    for (
      let start = 0;
      start < frames.length;
      start += CONNECTED_COMMAND_OUTPUT_FRAMES_PER_TRANSACTION
    ) {
      const events = await appendSessionCommandOutputs(
        db,
        frames
          .slice(start, start + CONNECTED_COMMAND_OUTPUT_FRAMES_PER_TRANSACTION)
          .map((frame) => ({
            ...ids,
            commandId,
            chunkId: `op-frame:${frame.sequence}`,
            stream: frame.stream,
            chunk: frame.chunk,
          })),
      );
      if (events.length) await publish?.(events).catch(() => undefined);
    }
  };
}

/** Capture is independent of terminal observation and remains valid after the
 * launching attempt ends. Only an exact retained process/background command in
 * this session is eligible; this helper never creates command authority. */
export async function appendSessionCommandOutput(
  db: Database,
  input: SessionCommandOutputInput,
): Promise<SessionEvent[]> {
  return await appendSessionCommandOutputs(db, [input]);
}

/** Parts read or written per statement: keeps each statement's parameters
 * well within PostgreSQL's limit however large a batch's chunks are. */
const COMMAND_OUTPUT_PARTS_PER_STATEMENT = 1_000;

/** Store several chunks of ONE command, in order, in one transaction. Each
 * chunk keeps its own identity and is idempotent exactly as when stored
 * alone; storing a batch only saves the transaction and lock per chunk. */
export async function appendSessionCommandOutputs(
  db: Database,
  inputs: readonly SessionCommandOutputInput[],
): Promise<SessionEvent[]> {
  const input = inputs[0];
  if (!input) return [];
  for (const each of inputs) {
    if (!each.chunkId || each.chunkId.length > 200)
      throw new Error("Invalid command output chunk ID");
    if (
      each.accountId !== input.accountId ||
      each.workspaceId !== input.workspaceId ||
      each.sessionId !== input.sessionId ||
      each.commandId !== input.commandId
    )
      throw new Error("A command output batch belongs to one command");
  }
  const chunks = inputs.filter((each) => each.chunk);
  if (!chunks.length) return [];
  return await withSessionActivityRlsContext(db, input, async (tx) => {
    const events: SessionEvent[] = [];
    // Saved secrets this session resolved are hidden before output is stored
    // (docs/secrets.md, "Secret values in tool output"). A match that spans
    // two parts of one chunk is still found: spans come from the whole chunk.
    // A value split across two frames is found with the end of the stream's
    // previous output: its second half becomes the marker (the first half
    // was stored with the earlier frame). Read and scanned before the
    // session lock, so other writers never wait on it; entries are stored
    // before a value is delivered, so none is missed by reading early.
    const redactor = storedCommandOutputRedactionEnabled()
      ? await sessionSecretRedactorInTransaction(tx, input)
      : null;
    const tails = redactor
      ? await storedCommandOutputTails(tx, input, new Set(chunks.map((each) => each.chunkId)))
      : new Map<string, string>();
    // A provider page can hold megabytes. Read and write its parts a
    // statement at a time so the session event lock is held briefly.
    const parts: Array<{
      clientEventId: string;
      chunk: string;
      raw: string;
      previousClientEventId: string | null;
      stream: "stdout" | "stderr";
      streamFidelity: "separate" | "merged";
    }> = [];
    for (const each of chunks) {
      let spans: SecretRedactionSpan[] = [];
      if (redactor) {
        const tail = tails.get(each.stream) ?? "";
        const joined = tail + each.chunk;
        spans = chunkSpans(redactor.spans(joined), tail.length);
        tails.set(each.stream, joined.slice(-COMMAND_OUTPUT_TAIL_CHARS));
      }
      for (let offset = 0, part = 0; offset < each.chunk.length; part++) {
        let end = Math.min(offset + 16_384, each.chunk.length);
        if (end < each.chunk.length && /[\uD800-\uDBFF]/u.test(each.chunk[end - 1]!)) end -= 1;
        const raw = each.chunk.slice(offset, end);
        const partId = `${commandOutputClientEventIdPrefix(each.commandId)}${each.chunkId}:${each.stream}:`;
        parts.push({
          clientEventId: `${partId}${part}`,
          previousClientEventId: part > 0 ? `${partId}${part - 1}` : null,
          chunk: spans.length
            ? replaceSecretRedactionSpansInRange(each.chunk, spans, offset, end)
            : raw,
          raw,
          stream: each.stream,
          streamFidelity: each.streamFidelity ?? "separate",
        });
        offset = end;
      }
    }
    const locks = await lockSessionEventWriteRows(tx, {
      workspaceId: input.workspaceId,
      controlLock: "share",
      sessionIds: [input.sessionId],
    });
    const session = locks.sessions[0];
    if (!session || session.accountId !== input.accountId)
      throw new Error("Command output session not found");
    const [command] = await tx
      .select({ id: schema.sessionBackgroundCommands.id })
      .from(schema.sessionBackgroundCommands)
      .where(
        and(
          eq(schema.sessionBackgroundCommands.accountId, input.accountId),
          eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
          eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
          eq(schema.sessionBackgroundCommands.id, input.commandId),
        ),
      )
      .limit(1);
    if (!command) {
      const [process] = await tx
        .select({ id: schema.sandboxRetainedProcesses.id })
        .from(schema.sandboxRetainedProcesses)
        .where(
          and(
            eq(schema.sandboxRetainedProcesses.accountId, input.accountId),
            eq(schema.sandboxRetainedProcesses.workspaceId, input.workspaceId),
            eq(schema.sandboxRetainedProcesses.sessionId, input.sessionId),
            eq(schema.sandboxRetainedProcesses.id, input.commandId),
          ),
        )
        .limit(1);
      if (!process) throw new Error("Command output has no retained command identity");
    }
    const existing = new Map<
      string,
      {
        payload: unknown;
        version: (typeof schema.sessionEvents.$inferSelect)["payloadCodecVersion"];
      }
    >();
    for (let start = 0; start < parts.length; start += COMMAND_OUTPUT_PARTS_PER_STATEMENT) {
      const rows = await tx
        .select({
          clientEventId: schema.sessionEvents.clientEventId,
          payload: schema.sessionEvents.payload,
          version: schema.sessionEvents.payloadCodecVersion,
        })
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, input.workspaceId),
            eq(schema.sessionEvents.sessionId, input.sessionId),
            inArray(
              schema.sessionEvents.clientEventId,
              parts
                .slice(start, start + COMMAND_OUTPUT_PARTS_PER_STATEMENT)
                .map((part) => part.clientEventId),
            ),
          ),
        );
      for (const row of rows) if (row.clientEventId) existing.set(row.clientEventId, row);
    }
    const missing = parts.filter((part) => {
      const row = existing.get(part.clientEventId);
      if (!row) return true;
      const payload = fromPostgresLosslessJson(row.payload, row.version) as Record<string, unknown>;
      if (
        // A retry may know other secrets of the session than the first write
        // did (or one of them stored output unredacted): the stored copy is
        // then the same chunk with other matches replaced.
        (payload.chunk !== part.chunk &&
          (typeof payload.chunk !== "string" ||
            !isSecretRedactionOf(payload.chunk, part.raw, {
              afterMarker: part.previousClientEventId
                ? storedChunkEndsWithMarker(existing.get(part.previousClientEventId))
                : false,
            }))) ||
        payload.commandId !== input.commandId ||
        payload.stream !== part.stream
      ) {
        throw new Error("Command output retry changed the captured chunk");
      }
      return false;
    });
    let sequence = session.lastSequence;
    const inserted: Array<typeof schema.sessionEvents.$inferSelect> = [];
    for (let start = 0; start < missing.length; start += COMMAND_OUTPUT_PARTS_PER_STATEMENT) {
      inserted.push(
        ...(await tx
          .insert(schema.sessionEvents)
          .values(
            missing.slice(start, start + COMMAND_OUTPUT_PARTS_PER_STATEMENT).map((part) =>
              withLosslessContentWriteVersion(
                {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  sequence: ++sequence,
                  type: "sandbox.command.output.delta",
                  clientEventId: part.clientEventId,
                  payload: {
                    commandId: input.commandId,
                    stream: part.stream,
                    streamFidelity: part.streamFidelity,
                    chunk: part.chunk,
                  },
                },
                "payload",
                "payloadCodecVersion",
              ),
            ),
          )
          .returning()),
      );
    }
    for (const row of inserted.sort((a, b) => a.sequence - b.sequence))
      events.push({
        id: row.id,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        sequence: row.sequence,
        type: "sandbox.command.output.delta",
        payload: fromPostgresLosslessJson(row.payload, row.payloadCodecVersion),
        occurredAt: row.occurredAt.toISOString(),
        clientEventId: row.clientEventId,
        turnId: null,
        turnGeneration: null,
        turnAttemptId: null,
        turnAssociation: null,
        duplicateOfEventId: null,
        duplicateReason: null,
      });
    if (sequence !== session.lastSequence) {
      await tx
        .update(schema.sessions)
        .set({ lastSequence: sequence })
        .where(
          and(
            eq(schema.sessions.workspaceId, input.workspaceId),
            eq(schema.sessions.id, input.sessionId),
          ),
        );
    }
    return events;
  });
}

/** Characters of a stream's previous output joined to the next frame. */
const COMMAND_OUTPUT_TAIL_CHARS = 16_384;
/** Recent output events searched for a stream's previous frame. */
const COMMAND_OUTPUT_TAIL_EVENTS = 32;

/** Spans of `tail + chunk` in the chunk's own coordinates. */
function chunkSpans(spans: SecretRedactionSpan[], offset: number): SecretRedactionSpan[] {
  if (offset === 0) return spans;
  const out: SecretRedactionSpan[] = [];
  for (const span of spans) {
    if (span.end <= offset) continue;
    out.push({
      start: Math.max(0, span.start - offset),
      end: span.end - offset,
      label: span.label,
    });
  }
  return out;
}

function storedChunkEndsWithMarker(
  row:
    | {
        payload: unknown;
        version: (typeof schema.sessionEvents.$inferSelect)["payloadCodecVersion"];
      }
    | undefined,
): boolean {
  if (!row) return false;
  const chunk = (fromPostgresLosslessJson(row.payload, row.version) as { chunk?: unknown }).chunk;
  return typeof chunk === "string" && SECRET_REDACTION_MARKER_AT_END.test(chunk);
}

/**
 * The end of each stream's most recent stored output of this command, from
 * frames other than the ones being stored now.
 */
async function storedCommandOutputTails(
  tx: Database,
  input: SessionCommandOutputInput,
  chunkIds: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const prefix = commandOutputClientEventIdPrefix(input.commandId);
  // This command's chunks only (the command-output client id index), so
  // other commands streaming at the same time never push its previous frame
  // out of the window.
  const prefixBefore = `${prefix.slice(0, -1)};`;
  const rows = await tx
    .select({
      clientEventId: schema.sessionEvents.clientEventId,
      payload: schema.sessionEvents.payload,
      version: schema.sessionEvents.payloadCodecVersion,
    })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        sql`${schema.sessionEvents.type} = 'sandbox.command.output.delta'`,
        sql`${schema.sessionEvents.clientEventId} collate "C" >= ${prefix}`,
        sql`${schema.sessionEvents.clientEventId} collate "C" < ${prefixBefore}`,
      ),
    )
    .orderBy(desc(schema.sessionEvents.sequence))
    .limit(COMMAND_OUTPUT_TAIL_EVENTS);
  const tails = new Map<string, string>();
  for (const row of rows) {
    if (!row.clientEventId?.startsWith(prefix)) continue;
    const rest = row.clientEventId.slice(prefix.length);
    if ([...chunkIds].some((chunkId) => rest.startsWith(`${chunkId}:`))) continue;
    const payload = fromPostgresLosslessJson(row.payload, row.version) as {
      stream?: unknown;
      chunk?: unknown;
    };
    if (typeof payload.stream !== "string" || typeof payload.chunk !== "string") continue;
    if (!tails.has(payload.stream)) {
      tails.set(payload.stream, payload.chunk.slice(-COMMAND_OUTPUT_TAIL_CHARS));
    }
  }
  return tails;
}
