import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  type SessionActivityDatabase,
  withRlsContext,
  withSessionActivityRlsContext,
} from "../database";
import { fromPostgresLosslessJson, fromPostgresLosslessText } from "../lossless-json";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { sessionSecretRedactorInTransaction } from "../session-secret-output-redactions";
import { visibleBackgroundCommand } from "./commands";
import type { SessionCommandIdentity } from "./identity";
import {
  BACKGROUND_COMMAND_RESULT_OMITTED_ROWS_COUNT_LIMIT,
  BACKGROUND_COMMAND_RESULT_OUTPUT_BYTES,
  BACKGROUND_COMMAND_RESULT_OUTPUT_MAX_TEXT_BYTES,
  BACKGROUND_COMMAND_RESULT_OUTPUT_ROWS,
  commandOutputWindowText,
  readCommandOutputWindowInTransaction,
} from "./output-pages";

/**
 * The bounded start and end of a settling command's retained output, read in
 * the settlement transaction. A failed read rolls back only its savepoint and
 * returns null, so output can never block the settlement itself.
 */
export async function backgroundCommandResultOutputInTransaction(
  tx: SessionActivityDatabase,
  input: SessionCommandIdentity,
): Promise<string | null> {
  try {
    const text = await tx.transaction(async (savepoint) => {
      const window = commandOutputWindowText(
        await readCommandOutputWindowInTransaction(
          savepoint,
          {
            ...input,
            headAndTail: true,
            maxOutputBytes: BACKGROUND_COMMAND_RESULT_OUTPUT_BYTES,
            pageRows: BACKGROUND_COMMAND_RESULT_OUTPUT_ROWS,
            omittedRowsCountLimit: BACKGROUND_COMMAND_RESULT_OMITTED_ROWS_COUNT_LIMIT,
          },
          { sequence: 0, offset: 0 },
        ),
      );
      // Stored parts hide whole matches; a value split across two stored
      // chunks is only whole once they are joined here.
      const redactor = await sessionSecretRedactorInTransaction(savepoint, input);
      return redactor ? redactor.redactText(window) : window;
    });
    return Buffer.byteLength(text, "utf8") <= BACKGROUND_COMMAND_RESULT_OUTPUT_MAX_TEXT_BYTES
      ? text
      : null;
  } catch {
    return null;
  }
}

/** A pending background command result taken for delivery inside a running turn. */
export type ClaimedBackgroundCommandResult = {
  updateId: string;
  commandId: string;
  summary: string;
  state: "exited" | "lost";
  exitCode: number | null;
  /** Bounded output text, or null when the result predates output in results. */
  output: string | null;
  notice: string | null;
};

const BACKGROUND_COMMAND_RESULT_CLAIM_ROWS = 16;

/** Bytes a delivered result's framing (label, command ID, separators) adds to its text. */
const BACKGROUND_COMMAND_RESULT_NOTICE_OVERHEAD_BYTES = 128;

/**
 * Take this session's pending background command results for delivery with
 * the tool result the model receives next. Each taken command is observed and
 * its pending result superseded in one transaction, exactly as a terminal
 * `command_read` observes it, so the same result is never delivered again by
 * the inbox. Results are taken oldest first, each one whose text (with its
 * framing) still fits `maxBytes`. A cheap unlocked probe skips the session
 * fence when nothing is pending.
 */
export async function claimPendingBackgroundCommandResults(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; maxBytes: number },
): Promise<ClaimedBackgroundCommandResult[]> {
  const updates = schema.sessionSystemUpdates;
  const pendingResults = and(
    eq(updates.accountId, input.accountId),
    eq(updates.workspaceId, input.workspaceId),
    eq(updates.sessionId, input.sessionId),
    eq(updates.state, "pending"),
    eq(updates.kind, "background_command_result"),
    // Only well-formed results: a malformed row skipped in the loop would
    // otherwise hold a claim slot (and the session fence) forever.
    sql`${updates.dedupeKey} = 'background-command-result:' || ${updates.sourceId}`,
  );
  const probe = await withRlsContext(db, input, async (tx) =>
    tx.select({ id: updates.id }).from(updates).where(pendingResults).limit(1),
  );
  if (probe.length === 0) return [];
  return await withSessionActivityRlsContext(db, input, async (tx) => {
    const locks = await lockSessionEventWriteRows(tx, {
      rowProjection: "event",
      workspaceId: input.workspaceId,
      controlLock: "share",
      sessionIds: [input.sessionId],
    });
    if (locks.sessions[0]?.accountId !== input.accountId) return [];
    const rows = await tx
      .select()
      .from(updates)
      .where(pendingResults)
      .orderBy(asc(updates.createdAt), asc(updates.id))
      .limit(BACKGROUND_COMMAND_RESULT_CLAIM_ROWS)
      .for("update");
    const claimed: ClaimedBackgroundCommandResult[] = [];
    let bytes = 0;
    for (const row of rows) {
      const commandId = row.sourceId;
      const identity = and(
        eq(schema.sessionBackgroundCommands.accountId, input.accountId),
        eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
        eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
        eq(schema.sessionBackgroundCommands.id, commandId),
        visibleBackgroundCommand,
      );
      const [command] = await tx
        .select()
        .from(schema.sessionBackgroundCommands)
        .where(identity)
        .for("update")
        .limit(1);
      if (!command || (command.state !== "exited" && command.state !== "lost")) continue;
      const payload = fromPostgresLosslessJson(row.payload, row.payloadCodecVersion) as Record<
        string,
        unknown
      > | null;
      const summary = fromPostgresLosslessText(row.summary, row.summaryCodecVersion);
      const output = typeof payload?.output === "string" ? payload.output : null;
      const notice = typeof payload?.notice === "string" ? payload.notice : null;
      const size =
        BACKGROUND_COMMAND_RESULT_NOTICE_OVERHEAD_BYTES +
        Buffer.byteLength(summary, "utf8") +
        Buffer.byteLength(output ?? "", "utf8") +
        Buffer.byteLength(notice ?? "", "utf8");
      // One that does not fit stays pending for a result with more room, or
      // arrives as input; smaller later ones may still go now.
      if (bytes + size > input.maxBytes) continue;
      bytes += size;
      await tx
        .update(schema.sessionBackgroundCommands)
        .set({ completionObservedAt: command.completionObservedAt ?? new Date() })
        .where(identity);
      await tx.update(updates).set({ state: "superseded" }).where(eq(updates.id, row.id));
      claimed.push({
        updateId: row.id,
        commandId,
        summary,
        state: command.state,
        exitCode: command.exitCode ?? null,
        output,
        notice,
      });
    }
    return claimed;
  });
}
