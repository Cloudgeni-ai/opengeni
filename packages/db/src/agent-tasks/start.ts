// A chat that another chat starts gets a task: a new one with its first message, or
// one that exists. That happens in the transaction that queues its first turn.
import { and, eq, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { turnHuman } from "../inbox-execution-context";
import * as schema from "../schema";
import { Call, Refused } from "./call";
import type { AgentTaskScope } from "./facts";
import { type AgentTaskReach, askingWhoMayRead, type MayRead, unaskedIsNo } from "./reach";
import { assignmentName } from "./rules";

const TITLE_ROOM = 200;
const TEXT_ROOM = 16_000;

type Turn = { sessionId: string; turnId: string };

/** The person whose words the turn's are. */
async function personOf(tx: Database, scope: AgentTaskScope, turnId: string) {
  const { sessionTurns: turn } = schema;
  const [row] = await tx
    .select({
      initiatingHumanSubjectId: turn.initiatingHumanSubjectId,
      initiatorKind: turn.initiatorKind,
      initiatorSubjectId: turn.initiatorSubjectId,
    })
    .from(turn)
    .where(and(eq(turn.workspaceId, scope.workspaceId), eq(turn.id, turnId)));
  return turnHuman(row!);
}

export type AgentTaskToStart = { ref: string; number: number; title: string; mayRead: MayRead };

/** The task a chat names for a worker it is about to start, or why it can't. */
export async function agentTaskToStart(
  db: Database,
  scope: AgentTaskScope,
  parent: Turn,
  ref: string,
  reach: AgentTaskReach,
): Promise<AgentTaskToStart | { refused: string }> {
  return await askingWhoMayRead(reach, (mayRead) =>
    withWorkspaceRls(db, scope.workspaceId, (scoped) =>
      scoped.transaction(async (raw) => {
        const tx = raw as unknown as Database;
        const by = { ...parent, subjectId: await personOf(tx, scope, parent.turnId) };
        const call = new Call(tx, scope, { ...by, authority: null }, new Set(), mayRead, new Map());
        try {
          return { ref, ...(await call.find(ref)), mayRead: unaskedIsNo(mayRead) };
        } catch (error) {
          if (error instanceof Refused) return { refused: error.text };
          throw error;
        }
      }),
    ),
  );
}

/**
 * Gives a chat that is being started its task, which its final answer settles. A
 * new one holds its first message, and it has heard of that by its first turn; one
 * that exists comes with that turn as news. A refusal changes nothing. That the chat
 * can take a task is for the caller to know.
 */
export async function giveStartedChatItsTask(
  tx: Database,
  scope: AgentTaskScope,
  parent: Turn,
  child: Turn,
  its: AgentTaskToStart | { title: string | undefined; message: string },
): Promise<{ number: number } | { refused: string }> {
  const by = { ...parent, subjectId: await personOf(tx, scope, parent.turnId), authority: null };
  const exists = "ref" in its;
  const item = exists
    ? { task: its.ref }
    : { title: titleOf(its.title ?? its.message), text: its.message.slice(0, TEXT_ROOM) };
  try {
    return await tx.transaction(async (raw) => {
      const inner = raw as unknown as Database;
      const mayRead = exists ? its.mayRead : unaskedIsNo(new Map());
      const canTake = new Map([[child.sessionId, true]]);
      const call = new Call(inner, scope, by, new Set([child.sessionId]), mayRead, canTake);
      await call.make([{ ...item, to: child.sessionId }]);
      const [task] = await rawRows<{ id: string; number: number }>(
        inner,
        sql`update agent_tasks set settled_by_answer = true
          where workspace_id = ${scope.workspaceId} and owner_session_id = ${child.sessionId}
          returning id, number`,
      );
      if (!exists) {
        await inner.insert(schema.agentTaskTold).values({
          ...scope,
          ...child,
          taskId: task!.id,
          kind: "assignment",
          name: assignmentName({
            ownerEpoch: 1,
            textRevision: 1,
            settledRevision: 0,
            needsRevision: 0,
          }),
        });
      }
      return { number: task!.number };
    });
  } catch (error) {
    if (error instanceof Refused) return { refused: error.text };
    throw error;
  }
}

/** The first line of it that says something. */
function titleOf(text: string): string {
  const line =
    text
      .split("\n")
      .map((one) => one.trim())
      .find((one) => /[\p{L}\p{N}]/u.test(one)) ?? "Work for a new chat";
  return line.length <= TITLE_ROOM ? line : `${line.slice(0, TITLE_ROOM - 1).trimEnd()}…`;
}

/** The task a chat was started for, for a call that is repeated. */
export async function startedChatsTask(
  db: Database,
  scope: AgentTaskScope,
  child: string,
): Promise<number | null> {
  return await withWorkspaceRls(db, scope.workspaceId, async (tx) => {
    const [row] = await rawRows<{ number: number }>(
      tx,
      sql`select t.number from agent_task_log l
        join agent_tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id
        join sessions s on s.workspace_id = l.workspace_id and s.id = l.to_session_id
        where l.workspace_id = ${scope.workspaceId} and l.to_session_id = ${child}
          and l.session_id = s.parent_session_id and l.kind in ('created', 'given')
        order by l.id limit 1`,
    );
    return row?.number ?? null;
  });
}
