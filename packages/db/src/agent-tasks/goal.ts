// The goal the server gives a chat that owns a task it can work on, so that the
// goal engine continues it. It is made when the chat would otherwise go idle,
// and ended when nothing is left that the chat's own work can move.
import type { SessionEvent, SessionEventType } from "@opengeni/contracts";
import { eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import {
  SESSION_GOAL_CONTINUATION_EPOCH_RESET,
  SESSION_GOAL_SUPPRESSION_CLEARED,
} from "../session-goal-pacing";
import { mapEvent } from "../sessions/event-rows";
import { enqueueSessionWorkflowWakeInTransaction } from "../sessions/workflow-wakes";
import { AGENT_TASK_CHAT_FACTS as facts, asksPerson } from "./chat-facts";
import { ownerHeard, readChats, readySql } from "./facts";

type Chat = Pick<
  typeof schema.sessions.$inferSelect,
  "accountId" | "workspaceId" | "id" | "temporalWorkflowId" | "awaitingConnectionSince"
>;
type Goal = Pick<typeof schema.sessionGoals.$inferSelect, "id" | "metadata" | "status">;

/** In a goal's metadata: the server made it for tasks, after this turn. */
const MARK = "agentTasks";
const FOR_TASKS =
  "Finish the work in the tasks you own, then settle each with task_set: done with the result, or dropped with the reason. task_read lists them.";
const FOR_ANSWER =
  "Finish the work you were started for and give the result in your final answer, which settles your task. If it can't be done, drop it with task_set and the reason.";

export const isAgentTasksGoal = (goal: Pick<Goal, "metadata">) => MARK in goal.metadata;

/** Whoever sets or changes the goal makes it the chat's own. */
export function withoutAgentTasksMark(metadata: Goal["metadata"]): Goal["metadata"] {
  const { [MARK]: _, ...own } = metadata;
  return own;
}

/** What the chat has to do with tasks. For a chat without any this is all it costs. */
export async function agentTaskDuties(tx: Database, chat: Pick<Chat, "workspaceId" | "id">) {
  const [row] = await rawRows<{
    /** An answer of the chat may settle a task. */
    answers: boolean;
    /** It owns a task that isn't settled. */
    open: boolean;
    /** It can work on one that its answer settles. */
    readyToAnswer: boolean;
    /** It can work on another. */
    ready: boolean;
  }>(
    tx,
    sql`select
        coalesce(bool_or(t.settled_by_answer and t.state <> 'done'), false) as answers,
        coalesce(bool_or(t.state = 'open'), false) as open,
        coalesce(bool_or(${readySql} and t.settled_by_answer), false) as "readyToAnswer",
        coalesce(bool_or(${readySql} and not t.settled_by_answer), false) as ready
      from workspaces w
      join agent_tasks t on t.workspace_id = w.id and t.owner_session_id = ${chat.id}
      where w.id = ${chat.workspaceId} and w.settings -> 'agentTasksEnabled' = 'true'::jsonb`,
  );
  return row!;
}

async function lastTurn(tx: Database, chat: Pick<Chat, "workspaceId" | "id">) {
  const [last] = await rawRows<{ id: string }>(
    tx,
    sql`select id from session_turns
      where workspace_id = ${chat.workspaceId} and session_id = ${chat.id}
        and finished_at is not null
      order by finished_at desc, position desc, created_at desc limit 1`,
  );
  return last?.id ?? null;
}

/** Whether the chat can take a turn, and whether something else will start one. */
async function stands(tx: Database, chat: Pick<Chat, "accountId" | "workspaceId" | "id">) {
  const [now] = await readChats(tx, chat, facts, [chat.id]);
  const [card] = await rawRows<{ open: boolean }>(
    tx,
    sql`select ${asksPerson} as open from sessions s
      where s.workspace_id = ${chat.workspaceId} and s.id = ${chat.id}`,
  );
  return {
    // Without a goal, `gave_up` says that a person stopped it.
    stopped: now!.stopped !== null || now!.gave_up !== null,
    waits: card!.open || now!.wait_turn_ids.length > 0,
  };
}

async function append(
  tx: Database,
  chat: Chat,
  sequence: number,
  type: SessionEventType,
  payload: Record<string, unknown>,
): Promise<SessionEvent> {
  const [event] = await tx
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        {
          accountId: chat.accountId,
          workspaceId: chat.workspaceId,
          sessionId: chat.id,
          sequence,
          type,
          payload,
          occurredAt: new Date(),
        },
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning();
  return mapEvent(event!);
}

/**
 * Gives an idle chat a goal if it owns a task it has heard of and can work on.
 * One with a goal of its own, one that waits and one that can't go on get none.
 * With `answered`, the tasks its answer has just left open count, otherwise the
 * others. The caller holds the chat's lock, and writes the event at `sequence`.
 */
export async function startAgentTasksGoal(
  tx: Database,
  chat: Chat,
  sequence: number,
  {
    answered,
    paused,
  }: {
    answered: boolean;
    /** The paused goal it replaces: it stays paused, so that nobody is told of that again. */
    paused?: Pick<typeof schema.sessionGoals.$inferSelect, "pausedReason" | "version">;
  },
): Promise<SessionEvent | null> {
  const goals = schema.sessionGoals;
  const [before] = await tx.select().from(goals).where(eq(goals.sessionId, chat.id)).for("update");
  if (before && before.status !== "completed") return null;
  const [task] = await rawRows<{ found: boolean }>(
    tx,
    sql`select exists (select 1 from agent_tasks t
      where t.workspace_id = ${chat.workspaceId} and t.owner_session_id = ${chat.id}
        and ${readySql} and t.settled_by_answer = ${answered} and ${ownerHeard(facts)}) as found`,
  );
  if (!task!.found || chat.awaitingConnectionSince !== null) return null;
  const { stopped, waits } = await stands(tx, chat);
  if (stopped || waits) return null;

  await tx.execute(sql`select set_config('opengeni.goal_change_actor', 'api', true)`);
  const values = {
    status: "active",
    text: answered ? FOR_ANSWER : FOR_TASKS,
    createdBy: "api",
    metadata: { [MARK]: { after: await lastTurn(tx, chat) } },
  };
  const [goal] = before
    ? await tx
        .update(goals)
        .set({
          ...values,
          successCriteria: null,
          maxAutoContinuations: null,
          evidence: null,
          rationale: null,
          pausedReason: null,
          version: before.version + 1,
          // The same work goes on, so its pauses between turns grow further.
          ...(isAgentTasksGoal(before) ? {} : SESSION_GOAL_CONTINUATION_EPOCH_RESET),
          ...SESSION_GOAL_SUPPRESSION_CLEARED,
          continuationWakeRevision: before.continuationWakeRevision + 1,
          updatedAt: new Date(),
        })
        .where(eq(goals.id, before.id))
        .returning()
    : await tx
        .insert(goals)
        .values({
          ...values,
          accountId: chat.accountId,
          workspaceId: chat.workspaceId,
          sessionId: chat.id,
          continuationWakeRevision: 1,
          ...(paused && {
            status: "paused",
            pausedReason: paused.pausedReason,
            version: paused.version,
            continuationObservedRevision: 1,
          }),
        })
        .returning();
  if (!paused)
    await enqueueSessionWorkflowWakeInTransaction(tx, {
      accountId: chat.accountId,
      workspaceId: chat.workspaceId,
      sessionId: chat.id,
      temporalWorkflowId: chat.temporalWorkflowId ?? `session-${chat.id}`,
      reason: "goal_set",
    });
  return await append(tx, chat, sequence, "goal.set", {
    goalId: goal!.id,
    text: goal!.text,
    version: goal!.version,
    objectiveRevision: goal!.objectiveRevision,
    mutationPolicy: goal!.mutationPolicy,
    actor: "api",
    replaced: before !== undefined,
  });
}

/**
 * Such a goal goes on after the chat paused it, when the turn that starts brings a
 * task the chat hadn't heard of. A pause by a person stays.
 */
export async function resumeAgentTasksGoal(
  tx: Database,
  chat: Chat,
  sequence: number,
): Promise<SessionEvent | null> {
  const goals = schema.sessionGoals;
  const [goal] = await tx.select().from(goals).where(eq(goals.sessionId, chat.id)).for("update");
  if (!goal || !isAgentTasksGoal(goal)) return null;
  if (goal.status !== "paused" || goal.pausedReason !== "agent") return null;
  const [resumed] = await tx
    .update(goals)
    .set({
      status: "active",
      rationale: null,
      pausedReason: null,
      version: goal.version + 1,
      continuationWakeRevision: goal.continuationWakeRevision + 1,
      ...SESSION_GOAL_CONTINUATION_EPOCH_RESET,
      ...SESSION_GOAL_SUPPRESSION_CLEARED,
      updatedAt: new Date(),
    })
    .where(eq(goals.id, goal.id))
    .returning();
  return await append(tx, chat, sequence, "goal.resumed", {
    goalId: goal.id,
    text: goal.text,
    version: resumed!.version,
    objectiveRevision: goal.objectiveRevision,
    mutationPolicy: goal.mutationPolicy,
    actor: "system",
    reason: "external_input",
    cause: { kind: "agent_message" },
  });
}

/**
 * Ends such a goal, at `sequence`, unless it still has something to continue.
 * A paused one stays while the chat owns an open task: it says that the chat gave up.
 * One made for a task that an answer settles ends at the next stop, so that the
 * answer is looked at again.
 */
export async function endAgentTasksGoal(
  tx: Database,
  chat: Chat,
  goal: Goal,
  sequence: number,
): Promise<SessionEvent | null> {
  if (!isAgentTasksGoal(goal) || goal.status === "completed") return null;
  const duties = await agentTaskDuties(tx, chat);
  if (goal.status === "paused") {
    if (duties.open) return null;
  } else if (duties.ready || duties.readyToAnswer) {
    const { after } = goal.metadata[MARK] as { after: string | null };
    const goesOn = duties.ready || after === (await lastTurn(tx, chat));
    if (goesOn && !(await stands(tx, chat)).waits) return null;
  }
  const [ended] = await tx
    .update(schema.sessionGoals)
    .set({
      status: "completed",
      evidence: null,
      rationale: null,
      pausedReason: null,
      version: sql`${schema.sessionGoals.version} + 1`,
      continuationObservedRevision: sql`${schema.sessionGoals.continuationWakeRevision}`,
      updatedAt: new Date(),
    })
    .where(eq(schema.sessionGoals.id, goal.id))
    .returning();
  return await append(tx, chat, sequence, "goal.completed", {
    goalId: ended!.id,
    evidence: "No task is left that this chat can work on now.",
    reportDeliveries: [],
    version: ended!.version,
  });
}
