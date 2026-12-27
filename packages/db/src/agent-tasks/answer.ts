// A chat that was started for a task settles it with its final answer, in the
// transaction that freezes that answer for its parent.
import { sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import { agentTaskTold } from "../schema";
import { storedText } from "../stored-text";
import { AGENT_TASK_CHAT_FACTS as facts, asksPerson } from "./chat-facts";
import type { AgentTaskScope } from "./facts";
import { untoldResultsUnder } from "./news";
import { assignmentName, resultName } from "./rules";
import { agentTaskAssignmentKnownTo, close, lock, read } from "./write";

/** As much as the log of a task holds. */
const MAX_SAY = 16_000;

/** An answer as the task keeps it. A longer one is cut, and ends with where all of it is. */
export function agentTaskAnswerText(chatId: string, answer: { text: string; after: number }) {
  const text = storedText(answer.text, answer.text.length).trim();
  if (text.length <= MAX_SAY) return text;
  const args = JSON.stringify({ sessionId: chatId, view: "results", after: answer.after });
  const where = `\n\n[Cut here. The whole answer: session_events ${args}]`;
  return text.slice(0, MAX_SAY - where.length) + where;
}

type Chat = AgentTaskScope & { id: string; parentSessionId: string | null };

/** Whether an answer of this chat may settle a task. All that it costs a chat without one. */
export async function answersAgentTask(tx: Database, chat: Omit<Chat, "parentSessionId">) {
  const [row] = await rawRows<{ found: boolean }>(
    tx,
    sql`select exists (select 1 from workspaces w
        join agent_tasks t on t.workspace_id = w.id and t.owner_session_id = ${chat.id}
          and t.settled_by_answer and t.state <> 'done'
        where w.id = ${chat.workspaceId}
          and w.settings -> 'agentTasksEnabled' = 'true'::jsonb) as found`,
  );
  return row!.found;
}

/**
 * Settles what the chat was started for, unless the answer isn't a whole answer to
 * it: then the task stays open. A task it dropped in the turn of the answer is
 * told with the answer too. `toldWithGroup` says that its parent hears all of
 * this with the other tasks of the group, so the answer isn't sent on its own.
 */
export async function settleAgentTasksWithAnswer(
  tx: Database,
  chat: Chat,
  answer: {
    turnId: string;
    text: string;
    /** The chat neither paused its goal nor was refused its last input. */
    finished: boolean;
  },
): Promise<{ toldWithGroup: boolean }> {
  const scope = { accountId: chat.accountId, workspaceId: chat.workspaceId };
  const query = sql`select t.id, ${asksPerson} as asks, not exists (
          select 1 from agent_tasks other where other.workspace_id = t.workspace_id
            and other.group_id = t.group_id and other.id <> t.id) as alone
      from agent_tasks t
      join sessions s on s.workspace_id = t.workspace_id and s.id = t.owner_session_id
      where t.workspace_id = ${scope.workspaceId} and t.owner_session_id = ${chat.id}
        and t.settled_by_answer
        and (t.state = 'open' or t.state = 'dropped' and ${answer.turnId} = (
          select l.turn_id from agent_task_log l
          where l.workspace_id = t.workspace_id and l.task_id = t.id and l.kind = 'dropped'
          order by l.id desc limit 1))
      order by t.number`;
  const readIts = () => rawRows<{ id: string; asks: boolean; alone: boolean }>(tx, query);
  if ((await readIts()).length === 0) return { toldWithGroup: false };
  await lock(tx, scope, [chat.id]);
  const its = await readIts();
  const by = { sessionId: chat.id, turnId: answer.turnId, subjectId: null, authority: null };
  let toldWithGroup = its.length > 0;
  for (const { id, asks, alone } of its) {
    let task = (await read(tx, scope, id))!;
    if (task.state === "open") {
      const known = await agentTaskAssignmentKnownTo(tx, scope, facts, id, chat.id);
      const settles =
        answer.finished &&
        !asks &&
        task.openNeeds === 0 &&
        task.openUnder === 0 &&
        known === assignmentName(task) &&
        (await untoldResultsUnder(tx, scope, facts, id)).length === 0;
      if (!settles) {
        toldWithGroup = false;
        continue;
      }
      await close(tx, scope, by, task, "done", answer.text, task.needsRevision);
      task = { ...task, state: "done", settledRevision: task.settledRevision + 1 };
    }
    if (chat.parentSessionId === null || task.asker !== chat.parentSessionId) {
      toldWithGroup = false;
    } else if (alone) {
      // The answer tells it. This turn has ended well, so the line always counts.
      toldWithGroup = false;
      await tx.insert(agentTaskTold).values({
        ...scope,
        sessionId: chat.parentSessionId,
        turnId: answer.turnId,
        taskId: id,
        kind: "result",
        name: resultName(task),
        placeTaskId: task.above,
        placeEpoch: task.aboveEpoch,
        groupId: task.group,
        problem: task.state === "dropped",
      });
    }
  }
  return { toldWithGroup };
}
