// Brings the news of tasks to the chats, as messages. A message of news may wait
// long before the chat reads it, so the turn that starts looks at the news again
// and replaces what has changed. Only then is it written down as told.
import { createHash } from "node:crypto";
import { stableJson } from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  type Database,
  rawRows,
  type SessionActivityDatabase,
  withWorkspaceRls,
} from "../database";
import {
  retrySessionActivityRls,
  withSessionActivitySavepoint,
} from "../database/session-activity-rls";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { turnHuman } from "../inbox-execution-context";
import * as schema from "../schema";
import { evaluateSessionControl } from "../session-control/effective-control";
import type { SessionCommandActor } from "../session-control/types";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { lockSessionEventWriteRows, type SequencedSessionRow } from "../session-control/write-lock";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import { stopHoldSequenceTx } from "../session-input-hold";
import {
  agentMessageAuthorityInTransaction,
  announceAgentMessagesInTransaction,
  insertAgentMessageInTransaction,
} from "../session-queue-commands/agent-messages";
import type { SessionEventInsertWithPayload } from "../sessions/row-types";
import { anyOf } from "../sql-arrays";
import { peopleWhoLeft } from "../sessions/system-update-batches";
import { AGENT_TASK_CHAT_FACTS, agentTaskChatFactsAsWaitEnds } from "./chat-facts";
import { type AgentTaskChatFacts, type AgentTaskScope, idList, toldCounts } from "./facts";
import { type AgentTaskNews, readAgentTaskNews } from "./news";
import { agentTaskNewsText } from "./news-text";
import { searchAgentTaskNews } from "./search";

/** A message of news has this in its payload: what it says, in short, to compare. */
const MARK = "taskNews";
const { sessionSystemUpdates: update } = schema;
export const isAgentTaskNewsSql = sql`(${update.kind} = 'agent_message'
  and ${update.payload} ? ${MARK}::text)`;

type Actor = Extract<SessionCommandActor, { type: "agent_attempt" }>;
type Turn = { sessionId: string; turnId: string };

/**
 * The turns whose words these are: for a task the one that wrote its newest part,
 * for a group the reader's own turn that asked for it, or that was given the task
 * it is under. The turn that reads the news runs for the same person.
 */
async function readWriters(
  tx: Database,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  chatId: string,
  news: AgentTaskNews,
): Promise<Map<string, Turn>> {
  const wrote = (task: ReturnType<typeof sql>) => sql`(
    select l.session_id, l.turn_id from agent_task_log l
    where l.workspace_id = ${scope.workspaceId} and l.task_id = ${task}
      and l.kind in ('created', 'changed', 'given', 'reopened')
    order by l.id desc limit 1)`;
  const rows = await rawRows<{ id: string; session_id: string | null; turn_id: string | null }>(
    tx,
    sql`select asked.id, wrote.session_id, wrote.turn_id
      from ${idList(news.assignments.map((item) => item.taskId))} asked (id)
      cross join lateral ${wrote(sql`asked.id`)} wrote
      union all
      select g.id, coalesce(own.session_id, wrote.session_id), coalesce(own.turn_id, wrote.turn_id)
      from ${idList(news.groups.map((group) => group.groupId))} asked (id)
      join agent_task_groups g on g.workspace_id = ${scope.workspaceId} and g.id = asked.id
      left join lateral (
        (select l.session_id, l.turn_id from agent_task_log l
          join agent_tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id
          where g.under_task_id is null and t.workspace_id = g.workspace_id and t.group_id = g.id
            and l.kind = 'created' and l.session_id = ${chatId}
          limit 1)
        union all
        (select told.session_id, told.turn_id from agent_task_told told
          where told.workspace_id = g.workspace_id and told.task_id = g.under_task_id
            and told.session_id = ${chatId} and told.kind = 'assignment' and ${toldCounts(facts)}
          order by told.id desc limit 1)) own on true
      left join lateral ${wrote(sql`g.under_task_id`)} wrote on true`,
  );
  return new Map(
    rows.flatMap(({ id, session_id, turn_id }) =>
      session_id && turn_id ? [[id, { sessionId: session_id, turnId: turn_id }] as const] : [],
    ),
  );
}

/** The attempts these turns ended with, and the person they ran for. A turn of a deleted chat is gone. */
async function readActors(
  tx: Database,
  scope: AgentTaskScope,
  turns: readonly Turn[],
): Promise<Map<string, { actor: Actor; person: string | null }>> {
  const ids = [...new Set(turns.map((turn) => turn.turnId))];
  if (ids.length === 0) return new Map();
  const { sessionTurns: turn, sessionTurnAttempts: attempt } = schema;
  const rows = await tx
    .selectDistinctOn([turn.id], {
      turnId: turn.id,
      sessionId: turn.sessionId,
      attemptId: attempt.id,
      executionGeneration: attempt.executionGeneration,
      initiatingHumanSubjectId: turn.initiatingHumanSubjectId,
      initiatorKind: turn.initiatorKind,
      initiatorSubjectId: turn.initiatorSubjectId,
    })
    .from(turn)
    .innerJoin(attempt, and(eq(attempt.workspaceId, turn.workspaceId), eq(attempt.turnId, turn.id)))
    .where(and(eq(turn.workspaceId, scope.workspaceId), inArray(turn.id, ids)))
    .orderBy(turn.id, sql`${attempt.executionGeneration} desc`);
  return new Map(
    rows.map((row) => [
      row.turnId,
      {
        actor: {
          type: "agent_attempt",
          sessionId: row.sessionId,
          turnId: row.turnId,
          attemptId: row.attemptId,
          executionGeneration: row.executionGeneration,
        },
        person: turnHuman(row),
      },
    ]),
  );
}

type Message = {
  mark: string;
  actor: Actor | null;
  summary: string;
  text: string;
  news: AgentTaskNews;
};

/** The news as messages, one for each turn whose words it is. */
async function writeMessages(
  tx: Database,
  session: SequencedSessionRow,
  facts: AgentTaskChatFacts,
  news: AgentTaskNews,
): Promise<Message[]> {
  const scope = { accountId: session.accountId, workspaceId: session.workspaceId };
  const writers = await readWriters(tx, scope, facts, session.id, news);
  const actors = await readActors(tx, scope, [...writers.values()]);
  const byWriter = new Map<string | null, AgentTaskNews>();
  const from = (id: string) => {
    const turnId = writers.get(id)?.turnId ?? null;
    const key = turnId !== null && actors.has(turnId) ? turnId : null;
    const part = byWriter.get(key) ?? { assignments: [], groups: [] };
    byWriter.set(key, part);
    return part;
  };
  for (const item of news.assignments) from(item.taskId).assignments.push(item);
  for (const group of news.groups) from(group.groupId).groups.push(group);

  const left = await peopleWhoLeft(
    tx,
    session,
    [...actors.values()].map(({ person }) => person),
  );
  const messages: Message[] = [];
  for (const [turnId, part] of byWriter) {
    const { actor, person } = (turnId === null ? null : actors.get(turnId)) ?? {
      actor: null,
      person: null,
    };
    // No turn runs for a person who has left the workspace.
    if (person !== null && left.has(person)) continue;
    const words = await agentTaskNewsText(tx, scope, person, part);
    if (!words) continue;
    const mark = createHash("sha256")
      .update(stableJson({ from: turnId, news: words.news, text: words.text }))
      .digest("hex")
      .slice(0, 16);
    messages.push({ mark, actor, ...words });
  }
  return messages;
}

async function insertMessage(
  tx: Database,
  session: SequencedSessionRow,
  message: Message,
): Promise<{ id: string; sourceId: string }> {
  const { accountId, workspaceId, id: targetSessionId } = session;
  const operationId = crypto.randomUUID();
  const sourceId = message.actor?.sessionId ?? targetSessionId;
  const chat = { accountId, workspaceId, targetSessionId };
  const id = await insertAgentMessageInTransaction(tx, {
    ...chat,
    sourceId,
    // What was told in a turn that was cut off is told again, so nothing about it is unique.
    dedupeKey: `agent-task-news:${operationId}`,
    summary: message.summary,
    payload: { type: "agent_message", text: message.text, operationId, [MARK]: message.mark },
    authority: await agentMessageAuthorityInTransaction(tx, { ...chat, actor: message.actor }),
  });
  return { id, sourceId };
}

/** The chat's messages of news that are unread, or that a turn could not take in. */
async function readUnread(tx: Database, workspaceId: string, chats: readonly string[]) {
  return await tx
    .select({
      id: update.id,
      chat: update.sessionId,
      state: update.state,
      mark: sql<string>`${update.payload} ->> ${MARK}::text`,
    })
    .from(update)
    .where(
      and(
        eq(update.workspaceId, workspaceId),
        anyOf(update.sessionId, [...chats]),
        inArray(update.state, ["pending", "failed"]),
        isAgentTaskNewsSql,
      ),
    );
}

/** Searches a workspace for chats that must hear of a task, and sends them the news. */
export async function searchAndSendAgentTaskNews(
  db: Database,
  scope: AgentTaskScope,
  onError: (chatId: string, error: unknown) => void,
): Promise<Awaited<ReturnType<typeof searchAgentTaskNews>>> {
  return await searchAgentTaskNews(db, scope, AGENT_TASK_CHAT_FACTS, (news) =>
    sendAgentTaskNews(db, scope, news, onError),
  );
}

/**
 * Sends chats the news a search found. A chat that already has some unread gets no
 * more: the turn that reads it brings all there is by then. Safe to repeat.
 */
export async function sendAgentTaskNews(
  db: Database,
  scope: AgentTaskScope,
  news: ReadonlyMap<string, AgentTaskNews>,
  onError: (chatId: string, error: unknown) => void,
): Promise<void> {
  const { workspaceId } = scope;
  const unread = await withWorkspaceRls(db, workspaceId, (tx) =>
    readUnread(tx, workspaceId, [...news.keys()]),
  );
  const waiting = new Set(unread.filter((row) => row.state === "pending").map((row) => row.chat));
  let failed: unknown = null;
  for (const [chatId, its] of news) {
    if (waiting.has(chatId)) continue;
    try {
      await retrySessionActivityRls(
        db,
        workspaceId,
        { stage: "agent_tasks.send_news", eventTypes: ["system.update.pending"] },
        async (scoped) =>
          await withSessionActivitySavepoint(scoped, (tx) => sendTo(tx, scope, chatId, its)),
      );
    } catch (error) {
      // One chat's trouble must not hold back the others.
      onError(chatId, error);
      failed ??= error;
    }
  }
  // What the search has seen is then not written down, and the next one tries again.
  if (failed !== null) throw failed;
}

async function sendTo(
  tx: SessionActivityDatabase,
  scope: AgentTaskScope,
  chatId: string,
  news: AgentTaskNews,
): Promise<void> {
  const { workspaceId } = scope;
  const workspaceControl = await lockWorkspaceInferenceControl(tx, workspaceId, "share");
  const { sessions } = await lockSessionEventWriteRows(tx, {
    workspaceId,
    controlLock: "already_locked",
    sessionIds: [chatId],
  });
  const session = sessions[0];
  if (
    !session ||
    session.archivedAt ||
    session.contentArchiveState ||
    session.status === "cancelled"
  )
    return;
  if (session.importedArchiveImportId) return;
  const unread = await readUnread(tx, workspaceId, [chatId]);
  if (unread.some((row) => row.state === "pending")) return;
  // Refused for good, so the same again would be too.
  const refused = new Set(unread.map((row) => row.mark));
  // What their chat asked for doesn't start it after a person's Stop. It comes
  // along with the next turn, and new work starts one, as a message does.
  const stopped =
    news.groups.length > 0 && (await stopHoldSequenceTx(tx, workspaceId, chatId)) !== null;
  const its = stopped ? { ...news, groups: [] } : news;
  const updates = [];
  for (const message of await writeMessages(tx, session, AGENT_TASK_CHAT_FACTS, its)) {
    if (!refused.has(message.mark)) updates.push(await insertMessage(tx, session, message));
  }
  const [first, ...others] = updates;
  if (!first) return;
  const control = await evaluateSessionControl(tx, workspaceId, chatId, { workspaceControl });
  await announceAgentMessagesInTransaction(tx, {
    session,
    updates: [first, ...others],
    active: control.state === "active",
  });
}

/**
 * Whether tasks are on here and this chat has or asked for some, and whether news
 * is unread, which it can be after tasks were turned off. All that a turn in a
 * workspace without tasks costs.
 */
async function hasTasks(tx: Database, session: SequencedSessionRow) {
  const [row] = await rawRows<{ on: boolean; unread: boolean }>(
    tx,
    sql`select coalesce(w.settings -> 'agentTasksEnabled' = 'true'::jsonb and (
        exists (select 1 from agent_tasks t
          where t.workspace_id = w.id and t.owner_session_id = ${session.id})
        or exists (select 1 from agent_task_groups g
          where g.workspace_id = w.id and g.asker_session_id = ${session.id})), false) as "on",
        exists (select 1 from ${update} where ${update.workspaceId} = w.id
          and ${update.sessionId} = ${session.id} and ${update.state} = 'pending'
          and ${isAgentTaskNewsSql}) as unread
      from workspaces w where w.id = ${session.workspaceId}`,
  );
  return row!;
}

/**
 * Makes a chat's unread news match the records, just before a turn of it takes
 * its messages in. Gives what each message tells, to write down for that turn.
 * `events` are written, from `firstSequence` on.
 */
export async function refreshAgentTaskNews(
  tx: Database,
  session: SequencedSessionRow,
  /** The turn ends the wait the chat chose, so it hears again what it waited with. */
  waitEnds: boolean,
  firstSequence: number,
): Promise<{ events: number; news: Map<string, AgentTaskNews> }> {
  const news = new Map<string, AgentTaskNews>();
  const scope = { accountId: session.accountId, workspaceId: session.workspaceId };
  const { on, unread: any } = await hasTasks(tx, session);
  if (!on && !any) return { events: 0, news };
  const unread = (await readUnread(tx, scope.workspaceId, [session.id])).filter(
    (row) => row.state === "pending",
  );
  const facts = waitEnds ? agentTaskChatFactsAsWaitEnds(session.id) : AGENT_TASK_CHAT_FACTS;
  const now = new Date();
  const its = on
    ? (await readAgentTaskNews(tx, scope, facts, now, { chat: session.id })).chats.get(session.id)
    : undefined;
  const messages = its ? await writeMessages(tx, session, facts, its) : [];
  const old = new Map(unread.map((row) => [row.mark, row.id]));
  const added: { id: string; sourceId: string }[] = [];
  for (const message of messages) {
    const kept = old.get(message.mark);
    old.delete(message.mark);
    if (kept) news.set(kept, message.news);
    else {
      const sent = await insertMessage(tx, session, message);
      added.push(sent);
      news.set(sent.id, message.news);
    }
  }
  const stale = unread.filter((row) => !news.has(row.id)).map((row) => row.id);
  const event = { ...scope, sessionId: session.id, occurredAt: now };
  const events: SessionEventInsertWithPayload[] = [];
  if (stale.length > 0) {
    await tx.update(update).set({ state: "superseded" }).where(inArray(update.id, stale));
    events.push({
      ...event,
      sequence: firstSequence,
      type: "system.update.cancelled",
      payload: { updateIds: stale, count: stale.length, reason: "stale_task_news" },
    });
  }
  for (const { id, sourceId } of added) {
    events.push({
      ...event,
      sequence: firstSequence + events.length,
      type: "system.update.pending",
      payload: { updateId: id, kind: "agent_message", sourceSessionId: sourceId },
    });
  }
  if (events.length > 0) {
    await tx
      .insert(schema.sessionEvents)
      .values(
        withLosslessContentWriteVersion(
          withBoundSessionEventPayloads(events),
          "payload",
          "payloadCodecVersion",
        ),
      );
  }
  return { events: events.length, news };
}
