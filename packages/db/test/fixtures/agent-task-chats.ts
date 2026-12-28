// Real chats and turns that have tasks: a lead and a worker in a new workspace
// for each test, and what their workers do.
import { afterAll, beforeAll, beforeEach, expect } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  addSessionSystemUpdateWithSourceMutation,
  applySessionTurnSettlement,
  claimPendingSessionSystemUpdateOutbox,
  claimSessionWorkForAttempt,
  createDb,
  type Database,
  type DbClient,
  listSessionSystemUpdatesForTurn,
  markSessionAttemptQuiesced,
  markSessionSystemUpdateOutboxDeliveredInTransaction,
  materializeGoalContinuation,
  searchAndSendAgentTaskNews,
  sessionSystemUpdateOutboxKindPayload,
  settleSessionAttemptInterruptions,
  settleSessionIdleWithParentOutbox,
  settleSessionInputWait,
  stopSessionWorkstreamInTransaction,
  submitHumanPromptInTransaction,
  waitForSessionInputWithEvent,
  withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../../src";
import { rawRows } from "../../src/database";
import { AGENT_TASK_CHAT_FACTS } from "../../src/agent-tasks/chat-facts";
import { assignmentNameSql } from "../../src/agent-tasks/facts";
import { createAgentTasks, settleAgentTask } from "../../src/agent-tasks/write";
import { decisionCardFixture } from "./decision-cards";

export let shared: SharedTestDatabase | null = null;
export let client: DbClient;
export let world: Awaited<ReturnType<typeof decisionCardFixture>>;
export let lead: string;
export let worker: string;

export function useAgentTaskChats(name: string): void {
  beforeAll(async () => {
    shared = await acquireSharedTestDatabase(name);
    if (!shared) throw new Error("Real PostgreSQL is required");
    client = createDb(shared.appUrl, { max: 6 });
  }, 600_000);

  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 180_000);

  beforeEach(async () => {
    world = await decisionCardFixture(client.db, shared!.admin);
    await tasksOn(true);
    lead = await chat();
    worker = await chat();
  });
}

export const tasksOn = async (on: boolean) => {
  await shared!.admin`update workspaces
    set settings = settings || ${shared!.admin.json({ agentTasksEnabled: on })}
    where id = ${world.scope.workspaceId}`;
};
export const chat = async (visibility?: "user_private") => {
  const { id } = await world.chat(visibility);
  await shared!.admin`update sessions set temporal_workflow_id = ${`session-${id}`}
    where id = ${id}`;
  return id;
};

export type Turn = NonNullable<Awaited<ReturnType<typeof claim>>>;

/** The turn the chat's worker would start now, with the messages it reads. */
export async function claim(sessionId: string) {
  const { workspaceId } = world.scope;
  const input = {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" as const },
  };
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, input);
  if (claimed.action !== "claimed") return null;
  const updates = await listSessionSystemUpdatesForTurn(
    client.db,
    workspaceId,
    sessionId,
    claimed.turn.id,
  );
  const news = updates.flatMap(({ payload }) =>
    payload.type === "agent_message" && "taskNews" in payload ? [payload.text] : [],
  );
  const [row] = await shared!.admin<{ person: string | null }[]>`
    select initiating_human_subject_id as person from session_turns where id = ${claimed.turn.id}`;
  const kinds = updates.map((update) => update.kind);
  return { ...claimed.turn, input, sessionId, news, kinds, person: row!.person };
}

export async function write(sessionId: string, person: string, text = "Go on"): Promise<void> {
  const { workspaceId } = world.scope;
  await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, person, (tx) =>
    submitHumanPromptInTransaction(tx, {
      ...world.scope,
      sessionId,
      subjectId: person,
      actor: { type: "human", subjectId: person },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text,
      resources: [],
      reasoningEffortFallback: "low",
      source: "user",
    }),
  );
}

/** A person writes, and the turn starts. */
export async function begin(sessionId: string, person = world.ada): Promise<Turn> {
  await write(sessionId, person);
  return (await claim(sessionId))!;
}

export async function end(
  turn: Turn,
  how: "completed" | "failed" = "completed",
  output?: string,
): Promise<void> {
  const settled = await applySessionTurnSettlement(client.db, world.scope.workspaceId, {
    sessionId: turn.sessionId,
    turnId: turn.id,
    triggerEventId: turn.triggerEventId,
    attemptId: turn.activeAttemptId!,
    turnStatus: how,
    sessionStatus: "idle",
    activeTurnId: null,
    events: [
      how === "completed"
        ? { type: "turn.completed", payload: output === undefined ? {} : { output } }
        : { type: "turn.failed", payload: { code: "model_error", error: "It broke" } },
    ],
  });
  expect(settled.action).toBe("settled");
}

export const actorOf = (turn: Turn) =>
  ({
    type: "agent_attempt",
    sessionId: turn.sessionId,
    turnId: turn.id,
    attemptId: turn.activeAttemptId!,
    executionGeneration: turn.executionGeneration,
  }) as const;

export const waits = (turn: Turn) =>
  waitForSessionInputWithEvent(client.db, world.scope.workspaceId, turn.sessionId, {
    reason: "The build",
    timeoutSeconds: 3600,
    command: { ...world.scope, actor: actorOf(turn), operationKey: crypto.randomUUID() },
  });

/** The time comes that the chat chose to wait until, in this turn. */
export async function waitEnds(turn: Turn): Promise<void> {
  await shared!.admin`update sessions
    set input_wait_until = now() - interval '1 second', input_wait_set_at = now() - interval '1 hour',
      updated_at = clock_timestamp()
    where id = ${turn.sessionId}`;
  const ended = await settleSessionInputWait(client.db, {
    ...world.scope,
    sessionId: turn.sessionId,
    waitTurnId: turn.id,
    disposition: "timeout",
  });
  expect(ended.action).toBe("timeout");
}

export const run = <T>(act: (tx: Database) => Promise<T>) =>
  withWorkspaceRls(client.db, world.scope.workspaceId, async (scoped) =>
    scoped.transaction((tx) => act(tx as unknown as Database)),
  );
export const by = (turn: Turn) => ({
  sessionId: turn.sessionId,
  turnId: turn.id,
  subjectId: turn.person,
  authority: null,
});

export type Task = {
  title: string;
  body?: string;
  owner: string | null;
  settledByAnswer?: boolean;
};
export async function give(
  turn: Turn,
  tasks: Task[],
  under: string | null = null,
): Promise<string[]> {
  const created = await run((tx) =>
    createAgentTasks(
      tx,
      world.scope,
      by(turn),
      under,
      tasks.map((task) => ({ body: "", ...task })),
    ),
  );
  if (!created.ok) throw new Error(created.why);
  return created.tasks.map((task) => task.id);
}

export const nameOf = async (tx: Database, taskId: string) =>
  (
    await rawRows<{ known: string }>(
      tx,
      sql`select ${assignmentNameSql} as known from agent_tasks t where t.id = ${taskId}`,
    )
  )[0]!.known;

export const settle = (turn: Turn, taskId: string, say: string) =>
  run(async (tx) => {
    const word = { taskId, state: "done" as const, say, known: await nameOf(tx, taskId) };
    const settled = await settleAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(turn), word);
    expect(settled).toMatchObject({ ok: true });
  });

/**
 * Searches that have rested, until nothing is new. A long transaction anywhere on the
 * server keeps something new, so after the third there is nothing left to find.
 */
export async function search(): Promise<void> {
  const deadline = Date.now() + 60_000;
  let searches = 0;
  for (;;) {
    await shared!.admin`update agent_task_searches set rest_until = '-infinity'
      where workspace_id = ${world.scope.workspaceId}`;
    const came = await searchAndSendAgentTaskNews(client.db, world.scope, (chatId, error) => {
      throw new Error(`News for ${chatId} failed`, { cause: error });
    });
    if (came === "nothing new" || (came === "searched" && ++searches === 3)) return;
    if (Date.now() > deadline) throw new Error("Something is always new");
    await Bun.sleep(20);
  }
}

/** The states of the chat's messages of news, oldest first. */
export const messages = async (sessionId: string) =>
  (
    await shared!.admin<{ state: string }[]>`select state from session_system_updates
      where session_id = ${sessionId} and payload ? 'taskNews' order by created_at, id`
  ).map((row) => row.state);

export const cancel = (sessionId: string) => shared!.admin`update sessions
  set status = 'cancelled', updated_at = clock_timestamp() where id = ${sessionId}`;

export const childOf = (parent: string, child: string, startedIn: string | null = null) =>
  shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set parent_session_id = ${parent}, parent_turn_id = ${startedIn}
      where id = ${child}`;
  });

/** What the chat's worker does when it finds nothing else: `next` is the turn it starts. */
export async function goOn(pauseMs = 0, sessionId = worker, meanwhile = async () => {}) {
  const { action } = await materializeGoalContinuation(client.db, {
    ...world.scope,
    sessionId,
    workflowId: `session-${sessionId}`,
    idleBackoff: { scheduleMs: [pauseMs], maxMs: pauseMs },
    policy: {
      model: "test-model",
      reasoningEffort: "low",
      latencyMode: "standard",
      tools: [],
      sandboxBackend: "none",
    },
    prompt: () => "Go on.",
  });
  await meanwhile();
  return { action, next: action === "continue" ? await claim(sessionId) : null };
}

/** The chat's worker finds nothing more to do. */
export async function idle(sessionId: string) {
  const settled = await settleSessionIdleWithParentOutbox(
    client.db,
    world.scope.workspaceId,
    sessionId,
  );
  expect(settled.action).toBe("settled");
}

/** The person stops the chat. */
export const stop = (sessionId: string, person = world.ada) =>
  withWorkspaceSubjectSessionActivityRls(client.db, world.scope.workspaceId, person, (tx) =>
    stopSessionWorkstreamInTransaction(tx, {
      ...world.scope,
      sessionId,
      actor: { type: "human", subjectId: person },
      operationKey: crypto.randomUUID(),
    }),
  );
/** The worker sees that its turn was stopped, and ends it. */
export async function interrupted({ sessionId, input }: Turn): Promise<void> {
  const { attemptId, workflowId, workflowRunId, dispatchId } = input;
  const { workspaceId } = world.scope;
  await settleSessionAttemptInterruptions(client.db, workspaceId, sessionId, attemptId);
  await markSessionAttemptQuiesced(client.db, {
    ...world.scope,
    sessionId,
    attemptId,
    temporalWorkflowId: workflowId,
    temporalWorkflowRunId: workflowRunId,
    temporalActivityId: dispatchId,
  });
}

export const states = async () =>
  (
    await shared!.admin<{ state: string }[]>`select state from agent_tasks
      where workspace_id = ${world.scope.workspaceId} order by number`
  ).map((row) => row.state);

/** What is sent to the parent about its children's answers. */
export const notices = async () =>
  (
    await shared!.admin<{ status: string }[]>`select status from session_system_update_outbox
      where workspace_id = ${world.scope.workspaceId} and kind = 'child_terminal_result'
        and not lineage ? 'duplicateOfIdleEpisode' order by created_at, id`
  ).map((row) => row.status);

/** Brings the notices that wait to the parents, as the worker's loop does. */
export async function deliverNotices(): Promise<void> {
  for (const row of await claimPendingSessionSystemUpdateOutbox(client.db, 1_000)) {
    if (row.workspaceId !== world.scope.workspaceId) continue;
    await addSessionSystemUpdateWithSourceMutation(
      client.db,
      {
        ...world.scope,
        sessionId: row.targetSessionId,
        ...sessionSystemUpdateOutboxKindPayload(row),
        classification: row.classification,
        sourceId: row.sourceId,
        dedupeKey: row.dedupeKey,
        summary: row.summary,
        lineage: row.lineage,
        personalConnectionDelegations: row.personalConnectionDelegations,
        mcpAccountBindings: row.mcpAccountBindings,
        xaiProviderAccountAuthoritySnapshot: row.xaiProviderAccountAuthoritySnapshot,
        claudeProviderAccountAuthoritySnapshot: row.claudeProviderAccountAuthoritySnapshot,
        subscriptionAuthority: row.subscriptionAuthority,
      },
      async (tx) => {
        await markSessionSystemUpdateOutboxDeliveredInTransaction(tx, row);
      },
    );
  }
}
