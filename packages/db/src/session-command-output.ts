import { and, eq, inArray } from "drizzle-orm";
import type { SessionEvent } from "@opengeni/contracts";
import {
  isSecretRedactionInRange,
  isSecretRedactionOf,
  mergeSecretRedactionSpans,
  replaceSecretRedactionSpansInRange,
  SECRET_REDACTION_MARKER_AT_END,
  type SecretOutputRedactor,
  type SecretRedactionSpan,
} from "@opengeni/vaults";
import { createFrameRetryVerifier } from "./command-frame-retry";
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
    // Each frame is matched on its own, so a replay always recomputes the
    // same copy (a value split across two frames stays in both; the result
    // the agent gets is matched on the joined output). Read and scanned
    // before the session lock, so other writers never wait on it; entries
    // are stored before a value is delivered, so none is missed by reading
    // early.
    const redactor = storedCommandOutputRedactionEnabled()
      ? await sessionSecretRedactorInTransaction(tx, input)
      : null;
    // A provider page can hold megabytes. Read and write its parts a
    // statement at a time so the session event lock is held briefly.
    const parts: Array<{
      clientEventId: string;
      frameLength: number;
      chunk: string;
      raw: string;
      /** The whole chunk, its (unmerged) matches and this part's range in it (with a redactor). */
      redaction: {
        redactor: SecretOutputRedactor;
        text: string;
        matches: SecretRedactionSpan[];
        start: number;
        end: number;
      } | null;
      previousClientEventId: string | null;
      stream: "stdout" | "stderr";
      streamFidelity: "separate" | "merged";
    }> = [];
    for (const each of chunks) {
      // Older readers reject new spans that overlap saved values or cross
      // parts. Preserve the saved-only wire encoding until the rollback floor
      // supports format-aware retries. Settlement checks the joined result.
      const matches: SecretRedactionSpan[] = redactor ? redactor.matches(each.chunk, false) : [];
      const spans = mergeSecretRedactionSpans(matches);
      let firstSpan = 0;
      for (let offset = 0, part = 0; offset < each.chunk.length; part++) {
        let end = Math.min(offset + 16_384, each.chunk.length);
        if (end < each.chunk.length && /[\uD800-\uDBFF]/u.test(each.chunk[end - 1]!)) end -= 1;
        const raw = each.chunk.slice(offset, end);
        while (firstSpan < spans.length && spans[firstSpan]!.end <= offset) firstSpan++;
        let pastSpan = firstSpan;
        while (pastSpan < spans.length && spans[pastSpan]!.start < end) pastSpan++;
        const partId = `${commandOutputClientEventIdPrefix(each.commandId)}${each.chunkId}:${each.stream}:`;
        parts.push({
          clientEventId: `${partId}${part}`,
          frameLength: each.chunk.length,
          previousClientEventId: part > 0 ? `${partId}${part - 1}` : null,
          chunk:
            pastSpan > firstSpan
              ? replaceSecretRedactionSpansInRange(
                  each.chunk,
                  spans.slice(firstSpan, pastSpan),
                  offset,
                  end,
                )
              : raw,
          raw,
          redaction: redactor ? { redactor, text: each.chunk, matches, start: offset, end } : null,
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
    const verifiedRetry = createFrameRetryVerifier(input);
    const missing = parts.filter((part) => {
      const row = existing.get(part.clientEventId);
      const payload = row
        ? (fromPostgresLosslessJson(row.payload, row.version) as Record<string, unknown>)
        : undefined;
      if (verifiedRetry(part, payload)) return false;
      if (payload === undefined) return true;
      if (
        // A retry may know other secrets of the session than the first write
        // did (or one of them stored output unredacted): the stored copy is
        // then the same chunk with other matches replaced.
        (payload.chunk !== part.chunk &&
          (typeof payload.chunk !== "string" ||
            !isStoredRedactionOf(payload.chunk, part, () =>
              part.previousClientEventId
                ? storedChunkEndsWithMarker(existing.get(part.previousClientEventId))
                : false,
            ))) ||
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

/**
 * Whether a stored part is this part with some matches replaced. With this
 * session's entries, only text they match may differ, unless the stored
 * part carries a marker of entries this process doesn't know (another key)
 * that the raw output doesn't hold itself; then, as without entries, any
 * text a marker could stand for is accepted.
 */
function isStoredRedactionOf(
  stored: string,
  part: {
    raw: string;
    redaction: {
      redactor: SecretOutputRedactor;
      text: string;
      matches: SecretRedactionSpan[];
      start: number;
      end: number;
    } | null;
  },
  afterMarker: () => boolean,
): boolean {
  const { redaction } = part;
  if (
    redaction &&
    isSecretRedactionInRange(
      stored,
      redaction.text,
      redaction.matches,
      redaction.start,
      redaction.end,
    )
  ) {
    return true;
  }
  // Markers that were already in the raw output are text, not redactions.
  // With no readable entries (e.g. key rotation), a continuation can have
  // no marker of its own. Preserve the previous no-entries replay check.
  if (
    redaction &&
    redaction.redactor.size > 0 &&
    !redaction.redactor.foreignMarkers(stored).some((marker) => !part.raw.includes(marker))
  ) {
    return false;
  }
  return isSecretRedactionOf(stored, part.raw, { afterMarker: afterMarker() });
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
