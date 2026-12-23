import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { visibleBackgroundCommand } from "./commands";
import type { ConnectedCommandOutputIdentity } from "./connected-claims";
import type { SessionCommandIdentity } from "./identity";

/** The immutable machine locator of one of this session's RUNNING connected
 * commands, copied at adoption: what any attempt of the session reads its
 * output from, whichever machine the session uses now. Null for any other
 * command. */
export async function runningConnectedCommandLocator(
  db: Database,
  input: SessionCommandIdentity,
): Promise<{
  controlWorkspaceId: string;
  enrollmentId: string;
  connectionInstanceId: string;
  opId: string;
} | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select({
          controlWorkspaceId: schema.sessionBackgroundCommands.controlWorkspaceId,
          enrollmentId: schema.sessionBackgroundCommands.enrollmentId,
          connectionInstanceId: schema.sessionBackgroundCommands.connectionInstanceId,
          opId: schema.sessionBackgroundCommands.opId,
        })
        .from(schema.sessionBackgroundCommands)
        .where(
          and(
            eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
            eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
            eq(schema.sessionBackgroundCommands.id, input.commandId),
            eq(schema.sessionBackgroundCommands.provider, "connected_machine"),
            eq(schema.sessionBackgroundCommands.state, "running"),
            visibleBackgroundCommand,
          ),
        )
        .limit(1);
      if (!row?.controlWorkspaceId || !row.enrollmentId || !row.connectionInstanceId || !row.opId)
        return null;
      return {
        controlWorkspaceId: row.controlWorkspaceId,
        enrollmentId: row.enrollmentId,
        connectionInstanceId: row.connectionInstanceId,
        opId: row.opId,
      };
    },
  );
}

/** Internal exact-identity discovery for an authenticated machine event. This
 * returns only a locator; settlement must revalidate it under the session fence. */
export async function locateConnectedCommandCompletion(
  db: Database,
  input: {
    controlWorkspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    opId: string;
  },
): Promise<(SessionCommandIdentity & { terminal: boolean }) | null> {
  const rows = await db.execute<SessionCommandIdentity & { terminal: boolean }>(sql`
    select account_id as "accountId", workspace_id as "workspaceId",
      session_id as "sessionId", command_id as "commandId", terminal
    from opengeni_private.locate_connected_command_completion(
      ${input.controlWorkspaceId}::uuid, ${input.enrollmentId}::uuid,
      ${input.connectionInstanceId}::text, ${input.opId}::text
    )`);
  return rows[0] ?? null;
}

/** The most operations one inventory classification reads. */
export const CONNECTED_COMMAND_CLASSIFY_LIMIT = 1_000;

/** A command row of an operation a runner reports, with its output custody. */
export type ConnectedCommandInventoryRow = ConnectedCommandOutputIdentity & {
  state: "running" | "stopping" | "exited" | "lost";
  outputExitSeq: string | null;
  /** Opengeni stored all of its output (`output_consumed_at`). */
  outputConsumed: boolean;
  outputReleased: boolean;
  outputUnavailable: boolean;
};

/**
 * For the operations a runner process reports it still runs or retains, the
 * command rows of that exact enrollment and connection instance, with their
 * state and output custody. Operations without a row (foreground work, or
 * commands deleted with their chat) are absent. Read-only.
 */
export async function classifyConnectedCommandOps(
  db: Database,
  input: {
    controlWorkspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    opIds: readonly string[];
  },
): Promise<Map<string, ConnectedCommandInventoryRow[]>> {
  if (input.opIds.length > CONNECTED_COMMAND_CLASSIFY_LIMIT) {
    throw new Error(
      `At most ${CONNECTED_COMMAND_CLASSIFY_LIMIT} operations are classified at once`,
    );
  }
  const classified = new Map<string, ConnectedCommandInventoryRow[]>();
  if (input.opIds.length === 0) return classified;
  type Row = Omit<
    ConnectedCommandInventoryRow,
    "controlWorkspaceId" | "enrollmentId" | "connectionInstanceId"
  >;
  const rows = await db.execute<Row>(sql`
    select op_id as "opId", account_id as "accountId", workspace_id as "workspaceId",
      session_id as "sessionId", command_id as "commandId", state,
      output_exit_seq as "outputExitSeq", output_consumed as "outputConsumed",
      output_released as "outputReleased", output_unavailable as "outputUnavailable"
    from opengeni_private.classify_connected_command_ops(
      ${input.controlWorkspaceId}::uuid, ${input.enrollmentId}::uuid,
      ${input.connectionInstanceId}::text,
      array(select jsonb_array_elements_text(${JSON.stringify(input.opIds)}::jsonb))
    )`);
  for (const row of rows as Row[]) {
    if (!["running", "stopping", "exited", "lost"].includes(row.state))
      throw new Error("Connected command inventory row has an unknown state");
    const entry: ConnectedCommandInventoryRow = {
      ...row,
      controlWorkspaceId: input.controlWorkspaceId,
      enrollmentId: input.enrollmentId,
      connectionInstanceId: input.connectionInstanceId,
    };
    const group = classified.get(row.opId);
    if (group) group.push(entry);
    else classified.set(row.opId, [entry]);
  }
  return classified;
}

/**
 * Make the running commands one exact runner process did not answer for
 * (left to it as `provider_unanswered`) due again, while it reports its
 * inventory. A runner reports only operations it knows, so one whose start
 * never reached it would otherwise stay running forever. The next reconciler
 * pass asks the runner, which is talking now: an unknown operation answers
 * lost and settles. Returns how many commands were made due.
 */
export async function rearmUnansweredConnectedCommands(
  db: Database,
  input: { controlWorkspaceId: string; enrollmentId: string; connectionInstanceId: string },
): Promise<number> {
  const rows = await db.execute<{ rearmed: number }>(sql`
    select opengeni_private.rearm_unanswered_connected_commands(
      ${input.controlWorkspaceId}::uuid, ${input.enrollmentId}::uuid,
      ${input.connectionInstanceId}::text
    ) as rearmed`);
  return Number((rows as Array<{ rearmed: number }>)[0]?.rearmed ?? 0);
}
