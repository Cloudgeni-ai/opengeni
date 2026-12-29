// Brings the news of tasks to the chats, as messages. A message of news may wait
// long before the chat reads it, so the turn that starts looks at the news again
// and replaces what has changed. Only then is it written down as told.
import { createHash } from "node:crypto";
import { LIMITED_CREDENTIAL_CONTEXT_KEY, stableJson } from "@opengeni/contracts";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import {
  type Database,
  rawRows,
  type SessionActivityDatabase,
  withWorkspaceRls,
} from "../database";
import {
  withSessionActivitySavepoint,
  withWorkspaceSessionActivityRls,
} from "../database/session-activity-rls";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { inboxOrigin, turnHuman } from "../inbox-execution-context";
import { runIdempotentPersistenceTransaction } from "../persistence-errors";
import * as schema from "../schema";
import { evaluateSessionControl } from "../session-control/effective-control";
import { SessionControlInvariantError } from "../session-control/errors";
import type { SessionCommandActor } from "../session-control/types";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { lockSessionEventWriteRows, type SequencedSessionRow } from "../session-control/write-lock";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import {
  type SessionInputHold,
  sessionInputHoldTx,
  systemUpdatePastHoldSql,
} from "../session-input-hold";
import {
  type AgentMessageAuthority,
  agentMessageAuthorityInTransaction,
  announceAgentMessagesInTransaction,
  insertAgentMessageInTransaction,
} from "../session-queue-commands/agent-messages";
import type { SessionEventInsertWithPayload } from "../sessions/row-types";
import { anyOf } from "../sql-arrays";
import { peopleWhoLeft } from "../sessions/system-update-batches";
import { sentWithLimitedCredentialContext } from "../turn-initiator";
import { AGENT_TASK_CHAT_FACTS, agentTaskChatFactsAsWaitEnds } from "./chat-facts";
import { type AgentTaskChatFacts, type AgentTaskScope, idList, toldCounts } from "./facts";
import { resumeAgentTasksGoal } from "./goal";
import { type AgentTaskNews, readAgentTaskNews } from "./news";
import {
  AGENT_TASK_NEWS_ROOM,
  agentTaskNewsText,
  type LostAgentTask,
  lostAgentTasks,
} from "./news-text";
import { assignmentName } from "./rules";
import { searchAgentTaskNews } from "./search";
import { giveAgentTask, lock, read } from "./write";

/**
 * A message of news has this in its payload: `mark` is what it says, in short, to
 * compare, and `work` the tasks to work on that it holds.
 */
const MARK = "taskNews";
const workOf = (news: Pick<AgentTaskNews, "assignments">) =>
  news.assignments.map(({ taskId, name }) => `${taskId} ${name}`);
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

/** Of the results in this news, the tasks that a turn with a limited credential settled. */
async function readLimitedResults(
  tx: Database,
  scope: AgentTaskScope,
  news: AgentTaskNews,
): Promise<Set<string>> {
  const ids = news.groups.flatMap((group) =>
    group.items.flatMap((item) => (item.kind === "result" ? [item.taskId] : [])),
  );
  if (ids.length === 0) return new Set();
  const rows = await rawRows<{ id: string; context: Record<string, unknown> | null }>(
    tx,
    sql`select t.id, turn.initiator_context as context
      from ${idList(ids)} asked (id)
      join agent_tasks t on t.workspace_id = ${scope.workspaceId} and t.id = asked.id
      cross join lateral (
        select l.turn_id from agent_task_log l
        where l.workspace_id = t.workspace_id and l.task_id = t.id and l.kind = t.state
        order by l.id desc limit 1) settled
      join session_turns turn on turn.workspace_id = t.workspace_id and turn.id = settled.turn_id`,
  );
  return new Set(
    rows.flatMap((row) => (sentWithLimitedCredentialContext(row.context) ? [row.id] : [])),
  );
}

type Message = {
  mark: string;
  actor: Actor | null;
  /** It brings a result of work done with a limited credential, so its turn keeps the limit. */
  limited: boolean;
  summary: string;
  text: string;
  news: AgentTaskNews;
  /** The other input whose turn it comes with, when it says what the chat lost. */
  lead: Lead | null;
};

/**
 * The news as messages, one for each turn whose words it is. No turn runs for a
 * person who has left the workspace, or in a chat that is private to somebody else:
 * what the chat asked for comes without them, like other results, and the tasks in
 * their words come back as `refused`.
 */
async function writeMessages(
  tx: Database,
  session: SequencedSessionRow,
  facts: AgentTaskChatFacts,
  news: AgentTaskNews,
  /**
   * The tasks it lost, and the turn whose person the next turn runs for. The server
   * says these, so they run for whoever that is and don't wait for anybody.
   */
  loss: { tasks: LostAgentTask[]; reader: Turn | null; lead: Lead | null } = {
    tasks: [],
    reader: null,
    lead: null,
  },
): Promise<{ messages: Message[]; refused: AgentTaskNews["assignments"] }> {
  const scope = { accountId: session.accountId, workspaceId: session.workspaceId };
  const writers = await readWriters(tx, scope, facts, session.id, news);
  const actors = await readActors(tx, scope, [
    ...writers.values(),
    ...(loss.reader ? [loss.reader] : []),
  ]);
  const left = await peopleWhoLeft(
    tx,
    session,
    [...actors.values()].map(({ person }) => person),
  );
  const isOut = (turnId: string | undefined) => {
    const person = turnId && actors.get(turnId)?.person;
    if (!person) return false;
    const isPrivate = session.visibility === "user_private";
    return left.has(person) || (isPrivate && session.ownerSubjectId !== person);
  };
  const byWriter = new Map<string | null, AgentTaskNews>();
  const from = (turnId: string | undefined) => {
    const key = turnId && actors.has(turnId) && !isOut(turnId) ? turnId : null;
    const part = byWriter.get(key) ?? { assignments: [], groups: [] };
    byWriter.set(key, part);
    return part;
  };
  const refused: AgentTaskNews["assignments"] = [];
  const reader = loss.tasks.length > 0 && loss.reader ? from(loss.reader.turnId) : null;
  for (const item of news.assignments) {
    const turnId = writers.get(item.taskId)?.turnId;
    (isOut(turnId) ? refused : from(turnId).assignments).push(item);
  }
  for (const group of news.groups) {
    from(writers.get(group.groupId)?.turnId).groups.push(group);
  }

  // With nobody else's input the first of these messages starts the turn.
  const withLoss =
    loss.tasks.length > 0 ? (reader ?? byWriter.values().next().value ?? from(undefined)) : null;

  const limitedResults = await readLimitedResults(tx, scope, news);
  const messages: Message[] = [];
  let room = AGENT_TASK_NEWS_ROOM;
  for (const [turnId, part] of byWriter) {
    const { actor, person } = (turnId === null ? null : actors.get(turnId)) ?? {
      actor: null,
      person: null,
    };
    const words = await agentTaskNewsText(
      tx,
      scope,
      { chat: session.id, person, facts },
      part,
      room,
      part === withLoss ? loss.tasks : [],
    );
    if (!words) continue;
    room = Math.max(0, room - words.text.length);
    const limited = words.news.groups.some((group) =>
      group.items.some((item) => item.kind === "result" && limitedResults.has(item.taskId)),
    );
    const mark = createHash("sha256")
      .update(
        stableJson({
          from: turnId,
          news: words.news,
          text: words.text,
          ...(limited ? { limited } : {}),
        }),
      )
      .digest("hex")
      .slice(0, 16);
    const lead = actor && part === reader ? loss.lead : null;
    messages.push({ mark, actor, limited, lead, ...words });
  }
  return { messages, refused };
}

/** Only input with the same accounts shares a turn, and what waits keeps those it came with. */
function withAccountsOf(lead: Lead | null, own: AgentMessageAuthority): AgentMessageAuthority {
  if (!lead) return own;
  const { kind: _, lineage, ...accounts } = lead;
  const subjects = [
    "connectionAuthoritySubjectId",
    "xaiAuthoritySubjectId",
    "claudeAuthoritySubjectId",
    LIMITED_CREDENTIAL_CONTEXT_KEY,
  ].flatMap((key) => (key in lineage ? [[key, lineage[key]]] : []));
  return { ...own, ...accounts, lineage: { ...own.lineage, ...Object.fromEntries(subjects) } };
}

/** Null if the chat, being private to somebody else, refuses it. */
async function insertMessage(
  tx: Database,
  session: SequencedSessionRow,
  message: Message,
): Promise<{ id: string; sourceId: string } | null> {
  const { accountId, workspaceId, id: targetSessionId } = session;
  const operationId = crypto.randomUUID();
  const chat = { accountId, workspaceId, targetSessionId };
  let { actor } = message;
  let authority: AgentMessageAuthority;
  try {
    authority = await agentMessageAuthorityInTransaction(tx, { ...chat, actor });
  } catch (error) {
    if (actor === null || !(error instanceof SessionControlInvariantError)) throw error;
    // Its chat was deleted since it was found. The news goes without it, as if that was earlier.
    actor = null;
    authority = await agentMessageAuthorityInTransaction(tx, { ...chat, actor });
  }
  if (message.limited)
    authority = {
      ...authority,
      lineage: { ...authority.lineage, [LIMITED_CREDENTIAL_CONTEXT_KEY]: true },
    };
  const sourceId = actor?.sessionId ?? targetSessionId;
  const { id, state } = await insertAgentMessageInTransaction(tx, {
    ...chat,
    sourceId,
    // What was told in a turn that was cut off is told again, so nothing about it is unique.
    dedupeKey: `agent-task-news:${operationId}`,
    summary: message.summary,
    payload: {
      type: "agent_message",
      text: message.text,
      operationId,
      [MARK]: { mark: message.mark, work: workOf(message.news) },
    },
    authority: withAccountsOf(message.lead, authority),
  });
  return state === "pending" ? { id, sourceId } : null;
}

/**
 * The chat's messages of news that are unread, or that it refused for good: it
 * couldn't take them in, or is private to somebody else. `starts` says of an
 * unread one that no hold keeps it from starting a turn.
 */
async function readUnread(
  tx: Database,
  workspaceId: string,
  chat: string,
  hold: SessionInputHold | null,
) {
  const rows = await tx
    .select({
      id: update.id,
      state: update.state,
      mark: sql<string>`${update.payload} -> ${MARK}::text ->> 'mark'`,
      work: sql<string[]>`${update.payload} -> ${MARK}::text -> 'work'`,
      starts: hold
        ? sql<boolean>`${systemUpdatePastHoldSql(tx, workspaceId, chat, hold)}`
        : sql<boolean>`true`,
    })
    .from(update)
    .where(
      and(
        eq(update.workspaceId, workspaceId),
        eq(update.sessionId, chat),
        inArray(update.state, ["pending", "failed", "cancelled"]),
        isAgentTaskNewsSql,
      ),
    );
  return {
    unread: rows.filter((row) => row.state === "pending"),
    refused: new Set(rows.filter((row) => row.state !== "pending").map((row) => row.mark)),
  };
}

/**
 * What this chat was sent or told before a person stopped it. That doesn't start it
 * again, also when some of it is gone or the turn that heard it was cut off.
 */
async function readHeldWork(
  tx: Database,
  workspaceId: string,
  chat: string,
  unread: readonly { starts: boolean; work: string[] }[],
  assignments: AgentTaskNews["assignments"],
): Promise<Set<string>> {
  const { agentTaskTold: told } = schema;
  const ids = assignments.map((item) => item.taskId);
  const rows = ids.length
    ? await tx
        .select({ taskId: told.taskId, name: told.name })
        .from(told)
        .where(
          and(
            eq(told.workspaceId, workspaceId),
            eq(told.sessionId, chat),
            eq(told.kind, "assignment"),
            anyOf(told.taskId, ids),
          ),
        )
    : [];
  return new Set([
    ...unread.flatMap((row) => (row.starts ? [] : row.work)),
    ...workOf({ assignments: rows }),
  ]);
}

/** What it hasn't heard of comes first, so that old work can't take all the room. */
const unheardFirst = (news: AgentTaskNews, heard: ReadonlySet<string>): AgentTaskNews => {
  const old = (item: AgentTaskNews["assignments"][number]) =>
    heard.has(workOf({ assignments: [item] })[0]!);
  const { assignments } = news;
  return {
    ...news,
    assignments: [...assignments.filter((item) => !old(item)), ...assignments.filter(old)],
  };
};

/** Those of these chats that will read their news in a turn that runs or is due. */
async function readWillRead(tx: Database, workspaceId: string, chats: readonly string[]) {
  const rows = await tx
    .selectDistinct({ chat: update.sessionId })
    .from(update)
    .innerJoin(
      schema.sessions,
      and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, update.sessionId)),
    )
    .where(
      and(
        eq(update.workspaceId, workspaceId),
        anyOf(update.sessionId, [...chats]),
        eq(update.state, "pending"),
        notInArray(schema.sessions.status, ["idle", "failed"]),
        isAgentTaskNewsSql,
      ),
    );
  return new Set(rows.map((row) => row.chat));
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
 * Sends chats the news a search found. A chat that already has some that starts a
 * turn gets no more: that turn brings all there is by then. Safe to repeat, also
 * by two at once.
 */
export async function sendAgentTaskNews(
  db: Database,
  scope: AgentTaskScope,
  news: ReadonlyMap<string, AgentTaskNews>,
  onError: (chatId: string, error: unknown) => void,
): Promise<void> {
  const { workspaceId } = scope;
  const willRead = await withWorkspaceRls(db, workspaceId, (tx) =>
    readWillRead(tx, workspaceId, [...news.keys()]),
  );
  let failed: unknown = null;
  for (const [chatId, its] of news) {
    if (willRead.has(chatId)) continue;
    try {
      await runIdempotentPersistenceTransaction(
        { stage: "agent_tasks.send_news", eventTypes: ["system.update.pending"] },
        () =>
          withWorkspaceSessionActivityRls(
            db,
            workspaceId,
            (scoped) =>
              withSessionActivitySavepoint(scoped, (tx) => sendTo(tx, scope, chatId, its)),
            { planFamily: "agent-tasks" },
          ),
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
  const hold = await sessionInputHoldTx(tx, workspaceId, chatId);
  const { unread, refused } = await readUnread(tx, workspaceId, chatId, hold);
  if (unread.some((row) => row.starts)) return;
  // What a chat asked for doesn't start it after a person's Stop. It comes
  // along with the next turn, and new work starts one, as a message does.
  const stopped = hold?.kind === "stop";
  const held = stopped
    ? await readHeldWork(tx, workspaceId, chatId, unread, news.assignments)
    : null;
  const its = held ? unheardFirst({ ...news, groups: [] }, held) : news;
  const written = await writeMessages(tx, session, AGENT_TASK_CHAT_FACTS, its);
  const updates = [];
  const back = [...written.refused];
  for (const message of written.messages) {
    if (held && workOf(message.news).every((work) => held.has(work))) continue;
    if (unread.some((row) => row.mark === message.mark)) continue;
    const sent = refused.has(message.mark) ? null : await insertMessage(tx, session, message);
    if (sent) updates.push(sent);
    else back.push(...message.news.assignments);
  }
  for (const { taskId, name } of back) await takeBack(tx, scope, chatId, taskId, name);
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
 * The owner can't get these words: whoever wrote them has left, or the chat is
 * private to somebody else. Nobody owns the task then, so the chat that asked is
 * told, and can stand behind the words or give it to another.
 */
async function takeBack(
  tx: Database,
  scope: AgentTaskScope,
  owner: string,
  taskId: string,
  name: string,
): Promise<void> {
  await lock(tx, scope, []);
  const task = await read(tx, scope, taskId);
  if (task?.owner !== owner || task.state !== "open" || assignmentName(task) !== name) return;
  const by = { sessionId: null, turnId: null, subjectId: null, authority: null };
  await giveAgentTask(tx, scope, AGENT_TASK_CHAT_FACTS, by, { taskId, owner: null });
}

type Lead = Pick<typeof update.$inferSelect, "kind" | "lineage"> &
  Omit<AgentMessageAuthority, "lineage">;

/** What starts the next turn here if it is something else than news of tasks, or null. */
async function readLead(
  tx: Database,
  session: SequencedSessionRow,
  hold: SessionInputHold | null,
): Promise<Lead | null> {
  const [lead] = await tx
    .select({
      kind: update.kind,
      lineage: update.lineage,
      personalConnectionDelegations: update.personalConnectionDelegations,
      mcpAccountBindings: update.mcpAccountBindings,
      xaiProviderAccountAuthoritySnapshot: update.xaiProviderAccountAuthoritySnapshot,
      claudeProviderAccountAuthoritySnapshot: update.claudeProviderAccountAuthoritySnapshot,
      subscriptionAuthority: update.subscriptionAuthority,
    })
    .from(update)
    .where(
      and(
        eq(update.workspaceId, session.workspaceId),
        eq(update.sessionId, session.id),
        eq(update.state, "pending"),
        sql`not ${isAgentTaskNewsSql}`,
        hold ? systemUpdatePastHoldSql(tx, session.workspaceId, session.id, hold) : undefined,
      ),
    )
    .orderBy(
      sql`case ${update.kind} when 'agent_steer_instruction' then 0
        when 'background_command_result' then 2 else 1 end`,
      asc(update.createdAt),
      asc(update.id),
    )
    .limit(1);
  return lead ?? null;
}

/**
 * Whether tasks are on here and this chat has, had or asked for some, and whether news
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
          where g.workspace_id = w.id and g.asker_session_id = ${session.id})
        or exists (select 1 from agent_task_told told
          where told.workspace_id = w.id and told.session_id = ${session.id})), false) as "on",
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
  /**
   * The person's turn that takes them in. Null if they start one themselves: that ends
   * the wait the chat chose, so it hears again what it waited with.
   */
  into: string | null,
  firstSequence: number,
): Promise<{
  events: number;
  news: Map<string, AgentTaskNews>;
  /** The message that says which tasks it lost. */
  loss: string | null;
  /** A person's Stop holds all that is unread, so no turn starts. */
  held: boolean;
}> {
  const news = new Map<string, AgentTaskNews>();
  const waitEnds = into === null;
  const scope = { accountId: session.accountId, workspaceId: session.workspaceId };
  const { on, unread: any } = await hasTasks(tx, session);
  if (!on && !any) return { events: 0, news, loss: null, held: false };
  const hold = waitEnds ? await sessionInputHoldTx(tx, scope.workspaceId, session.id) : null;
  const { unread, refused } = await readUnread(tx, scope.workspaceId, session.id, hold);
  const facts = waitEnds ? agentTaskChatFactsAsWaitEnds(session.id) : AGENT_TASK_CHAT_FACTS;
  const now = new Date();
  let its = on
    ? (await readAgentTaskNews(tx, scope, facts, now, { chat: session.id })).chats.get(session.id)
    : undefined;
  const heard =
    hold?.kind === "stop"
      ? await readHeldWork(tx, scope.workspaceId, session.id, unread, its?.assignments ?? [])
      : null;
  if (its && heard) its = unheardFirst(its, heard);
  const lead = waitEnds ? await readLead(tx, session, hold) : null;
  const origin = lead && inboxOrigin(lead, session.id);
  const contextTurnId = into ?? (lead && session.executionContextTurnId);
  const reader =
    origin ?? (contextTurnId ? { sessionId: session.id, turnId: contextTurnId } : null);
  // An automation's run takes in no other messages, so the tasks it lost wait.
  const hearsLoss = on && lead?.kind !== "scheduled_occurrence";
  // What the chat refuses stays news, and the next search takes the task back.
  let { messages } = await writeMessages(
    tx,
    session,
    facts,
    its ?? { assignments: [], groups: [] },
    {
      tasks: hearsLoss ? await lostAgentTasks(tx, scope, facts, session.id) : [],
      reader,
      // The other input's accounts go only with that input's own person.
      lead: origin ? lead : null,
    },
  );
  let old = unread;
  let held = false;
  if (waitEnds) {
    const work = messages.flatMap((message) => message.news.assignments);
    held = !lead && heard !== null && workOf({ assignments: work }).every((w) => heard.has(w));
    // The new work that was to start it after a person's Stop is gone again. What
    // the Stop holds stays unread.
    if (held) old = unread.filter((row) => row.starts);
    // Tasks it lost never start a turn.
    const starts =
      lead !== null || work.length > 0 || messages.some((one) => one.news.groups.length > 0);
    if (held || !starts) messages = [];
  }
  const added: { id: string; sourceId: string }[] = [];
  for (const message of messages) {
    const kept = old.find((row) => row.mark === message.mark);
    if (kept) news.set(kept.id, message.news);
    else {
      const sent = refused.has(message.mark) ? null : await insertMessage(tx, session, message);
      if (!sent) continue;
      added.push(sent);
      news.set(sent.id, message.news);
    }
  }
  const stale = old.filter((row) => !news.has(row.id)).map((row) => row.id);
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
  let written = events.length;
  if ([...news.values()].some((told) => told.assignments.length > 0)) {
    if (await resumeAgentTasksGoal(tx, session, firstSequence + written)) written += 1;
  }
  const loss = [...news].find(([, told]) => told.lost)?.[0] ?? null;
  return { events: written, news, loss, held };
}
