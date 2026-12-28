import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  addSessionSystemUpdate,
  AgentCommandAuthorityError,
  appendSessionEvents,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  convertSessionToPortableCompactionForModelSwitch,
  createDb,
  createSession,
  createSessionGoal,
  getComposerDraftInTransaction,
  getSessionHumanInputRequest,
  getSession,
  getSessionGoal,
  getSessionTurn,
  listSessionEvents,
  markSessionAttemptQuiesced,
  mutateSessionControlInTransaction,
  peekSessionWork,
  recordInternalConnectedMachineOperation,
  requestSessionArchive,
  requestSessionCompaction,
  SessionArchiveBlockedError,
  SESSION_STOPPED_REASON,
  settleSessionAttemptInterruptions,
  StopNeedsConfirmationError,
  stopSessionWorkstreamInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";
import * as schema from "../src/schema";
import { insertConnectedMachineSessionBackgroundCommandInTransaction } from "../src/session-background-commands/admission";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

/*
  A person's Stop (`stopSessionWorkstreamInTransaction`) against the real
  PostgreSQL control plane: the chat ends idle and active (never paused), and
  nothing the stopped work leaves behind starts a turn until a new message.
*/

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(30_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-stop");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Grant = { accountId: string; workspaceId: string; subjectId: string };

async function fixture(parentSessionId?: string, existing?: Grant) {
  let grant = existing;
  if (!grant) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Session stop test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Session stop test",
      subjectId: `subject-${suffix}`,
    });
    const workspaceGrant = access.workspaceGrants[0]!;
    grant = {
      accountId: workspaceGrant.accountId,
      workspaceId: workspaceGrant.workspaceId!,
      subjectId: workspaceGrant.subjectId,
    };
  }
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "Read the whole repository",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    ...(parentSessionId ? { parentSessionId } : {}),
  });
  return { grant, session };
}

async function send(grant: Grant, sessionId: string, text: string, surface: "agent" | null = null) {
  const accepted = await withWorkspaceSubjectSessionActivityRls(
    client.db,
    grant.workspaceId,
    grant.subjectId,
    (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId,
          subjectId: grant.subjectId,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: `send-${crypto.randomUUID()}`,
          delivery: "send",
          text,
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
          ...(surface ? { surface } : {}),
        }),
      ),
  );
  const turn = await getSessionTurn(client.db, grant.workspaceId, accepted.turnId);
  if (!turn) throw new Error(`Accepted turn missing: ${accepted.turnId}`);
  return turn;
}

/** Send a message and claim it: a running response. */
async function startRun(grant: Grant, sessionId: string, text = "Summarise every module") {
  await send(grant, sessionId, text);
  const run = await claim(grant, sessionId);
  if (!run.turn) throw new Error(`No turn started in ${sessionId}`);
  return { ...run, turn: run.turn };
}

type Run = {
  attemptId: string;
  workflowId: string;
  workflowRunId: string;
  dispatchId: string;
};

async function claim(grant: Grant, sessionId: string) {
  const run: Run = {
    attemptId: crypto.randomUUID(),
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: `dispatch-${crypto.randomUUID()}`,
  };
  const result = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId,
    workflowId: run.workflowId,
    workflowRunId: run.workflowRunId,
    attemptId: run.attemptId,
    dispatchId: run.dispatchId,
    trigger: { kind: "next" },
  });
  return { ...run, turn: result.action === "claimed" ? result.turn : null };
}

async function stop(
  grant: Grant,
  sessionId: string,
  operationKey = crypto.randomUUID(),
  options: { expectOnlyReply?: boolean } = {},
) {
  // Runs as the person, like the API route: drafts are per person.
  return await withWorkspaceSubjectSessionActivityRls(
    client.db,
    grant.workspaceId,
    grant.subjectId,
    (db) =>
      db.transaction((tx) =>
        stopSessionWorkstreamInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey,
          ...options,
        }),
      ),
  );
}

async function pause(grant: Grant, sessionId: string, action: "pause" | "cancel" = "pause") {
  return await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateSessionControlInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        action,
      }),
    ),
  );
}

async function draftOf(grant: Grant, sessionId: string) {
  return await withWorkspaceSubjectSessionActivityRls(
    client.db,
    grant.workspaceId,
    grant.subjectId,
    (db) =>
      getComposerDraftInTransaction(db as never, {
        workspaceId: grant.workspaceId,
        sessionId,
        subjectId: grant.subjectId,
      }),
  );
}

/** A second member of the same workspace. */
async function colleague(grant: Grant): Promise<Grant> {
  const subjectId = `colleague-${crypto.randomUUID()}`;
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role)
    values (${grant.accountId}, ${grant.workspaceId}, ${subjectId}, 'member')`;
  return { ...grant, subjectId };
}

async function stopMarkers(grant: Grant, sessionId: string) {
  return (await listSessionEvents(client.db, grant.workspaceId, sessionId)).filter(
    (event) =>
      event.type === "session.status.changed" &&
      (event.payload as { reason?: unknown }).reason === SESSION_STOPPED_REASON,
  );
}

/**
 * The worker's side of a Stop: the interrupted attempt settles its turn, then
 * its activity ends (quiescence), as the session workflow does.
 */
async function finish(grant: Grant, sessionId: string, run: Run) {
  const settled = await settleSessionAttemptInterruptions(
    client.db,
    grant.workspaceId,
    sessionId,
    run.attemptId,
  );
  await markSessionAttemptQuiesced(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    attemptId: run.attemptId,
    temporalWorkflowId: run.workflowId,
    temporalWorkflowRunId: run.workflowRunId,
    temporalActivityId: run.dispatchId,
  });
  return settled;
}

describe("a person's Stop", () => {
  test("a running turn ends cancelled as stopped; the chat is idle and active, not paused", async () => {
    const { grant, session } = await fixture();
    const run = await startRun(grant, session.id);

    const turn = run.turn;
    const stopped = await stop(grant, session.id);
    expect(stopped.outcome).toBe("changed");
    expect(stopped.interruptionCount).toBe(1);
    expect(stopped.control.state).toBe("active");
    expect(await stopMarkers(grant, session.id)).toHaveLength(1);

    await finish(grant, session.id, run);
    expect(await getSessionTurn(client.db, grant.workspaceId, turn!.id)).toMatchObject({
      status: "cancelled",
    });
    const cancelled = (await listSessionEvents(client.db, grant.workspaceId, session.id)).filter(
      (event) => event.type === "turn.cancelled" && event.turnId === turn!.id,
    );
    expect(cancelled.map((event) => (event.payload as { reason?: unknown }).reason)).toEqual([
      SESSION_STOPPED_REASON,
    ]);
    expect(await getSession(client.db, grant.workspaceId, session.id)).toMatchObject({
      status: "idle",
      activeTurnId: null,
    });
    // Nothing is left to run, and no control blocks the next message.
    expect((await peekSessionWork(client.db, grant.workspaceId, session.id)).kind).toBe("idle");
    expect((await claim(grant, session.id)).turn).toBeNull();
  });

  test("the next message after a Stop starts a fresh turn normally", async () => {
    const { grant, session } = await fixture();
    const run = await startRun(grant, session.id);
    await stop(grant, session.id);
    await finish(grant, session.id, run);

    const next = await send(grant, session.id, "which module is the entry point?");
    const claimed = await claim(grant, session.id);
    expect(claimed.turn?.id).toBe(next.id);
    expect(claimed.turn?.status).toBe("running");
  });

  test("pending work the stopped run left behind does not restart the chat", async () => {
    const { grant, session } = await fixture();
    const run = await startRun(grant, session.id);
    // A continuation of the stopped work, pending at the Stop: retired.
    const continuation = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      kind: "session_wait_timeout",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `wait-${crypto.randomUUID()}`,
      summary: "Wait ended",
      payload: {
        type: "session_wait_timeout",
        waitTurnId: crypto.randomUUID(),
        deadlineAt: new Date().toISOString(),
        reason: "waiting on CI",
      },
    });
    await stop(grant, session.id);
    await finish(grant, session.id, run);
    if (continuation.added) {
      const [row] = await withWorkspaceRls(client.db, grant.workspaceId, (db) =>
        db
          .select({ state: schema.sessionSystemUpdates.state })
          .from(schema.sessionSystemUpdates)
          .where(eq(schema.sessionSystemUpdates.id, continuation.update.id)),
      );
      expect(row?.state).toBe("cancelled");
    }

    // A consequence of the stopped work that arrives after the Stop (a
    // sub-chat's result): held, not a reason to start a turn.
    const late = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-${crypto.randomUUID()}`,
      summary: "Child completed",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
    });
    expect(late.added).toBe(true);
    expect((await claim(grant, session.id)).turn).toBeNull();

    // New intent after the Stop (another agent writing in) may run.
    const intent = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `agent-${crypto.randomUUID()}`,
      summary: "Please look again",
      payload: {
        type: "agent_message",
        text: "Please look again",
        operationId: crypto.randomUUID(),
      },
    });
    expect(intent.added).toBe(true);
    expect((await claim(grant, session.id)).turn).not.toBeNull();
  });

  test("the agent still hears that its decision card closed by itself, on its next turn", async () => {
    const { grant, session } = await fixture();
    const run = await startRun(grant, session.id);
    const cardId = crypto.randomUUID();
    const closed = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      kind: "session_wait_timeout",
      classification: "info",
      sourceId: cardId,
      dedupeKey: `decision-card-assumed:${cardId}:1`,
      summary: "Nobody answered your decision card",
      lineage: { causalTurnId: run.turn.id },
      payload: {
        type: "session_wait_timeout",
        waitTurnId: run.turn.id,
        deadlineAt: new Date().toISOString(),
        reason: "Which box?",
        decisionCard: { cardId, key: "box", revision: 1, pick: "The small box", choiceId: null },
      },
    });
    if (!closed.added) throw new Error("The update was not accepted");
    const state = async () => {
      const [row] = await withWorkspaceRls(client.db, grant.workspaceId, (db) =>
        db
          .select({ state: schema.sessionSystemUpdates.state })
          .from(schema.sessionSystemUpdates)
          .where(eq(schema.sessionSystemUpdates.id, closed.update.id)),
      );
      return row?.state;
    };
    await stop(grant, session.id);
    await finish(grant, session.id, run);
    // It doesn't start the chat again, and it isn't lost.
    expect((await claim(grant, session.id)).turn).toBeNull();
    expect(await state()).toBe("pending");
    await send(grant, session.id, "Go on");
    expect((await claim(grant, session.id)).turn).not.toBeNull();
    expect(await state()).not.toBe("pending");
    expect(await state()).not.toBe("cancelled");
  });

  test("new intent that arrived between two Stops waits after the second", async () => {
    const { grant, session } = await fixture();
    const run = await startRun(grant, session.id);
    await stop(grant, session.id);
    await finish(grant, session.id, run);
    const agentMessage = async (text: string) =>
      await addSessionSystemUpdate(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        kind: "agent_message",
        classification: "info",
        sourceId: crypto.randomUUID(),
        dedupeKey: `agent-${crypto.randomUUID()}`,
        summary: text,
        payload: { type: "agent_message", text, operationId: crypto.randomUUID() },
      });
    // Another agent writes in after the first Stop; no turn has started yet.
    expect((await agentMessage("Please look again")).added).toBe(true);
    await stop(grant, session.id);
    // The second Stop holds it: it rides along with the next turn.
    expect((await claim(grant, session.id)).turn).toBeNull();
    // New intent after the second Stop still runs.
    expect((await agentMessage("One more thing")).added).toBe(true);
    expect((await claim(grant, session.id)).turn).not.toBeNull();
  });

  test("a /compact asked for before the Stop does not run after it; a new one does", async () => {
    const { grant, session } = await fixture();
    const compactRequested = async () => {
      const [row] = await withWorkspaceRls(client.db, grant.workspaceId, (db) =>
        db
          .select({
            requested: schema.sessions.compactRequested,
            trigger: schema.sessions.compactRequestTrigger,
          })
          .from(schema.sessions)
          .where(eq(schema.sessions.id, session.id)),
      );
      return row;
    };
    const run = await startRun(grant, session.id);
    await requestSessionCompaction(client.db, grant.workspaceId, session.id);
    expect(await compactRequested()).toEqual({ requested: true, trigger: "operator" });
    await stop(grant, session.id);
    await finish(grant, session.id, run);
    expect(await compactRequested()).toEqual({ requested: false, trigger: null });
    expect((await peekSessionWork(client.db, grant.workspaceId, session.id)).kind).toBe("idle");
    expect((await claim(grant, session.id)).turn).toBeNull();

    await requestSessionCompaction(client.db, grant.workspaceId, session.id);
    expect(await compactRequested()).toEqual({ requested: true, trigger: "operator" });
    expect((await peekSessionWork(client.db, grant.workspaceId, session.id)).kind).not.toBe("idle");
  });

  test("new intent sent before the stopped run settles still runs", async () => {
    const { grant, session } = await fixture();
    const run = await startRun(grant, session.id);
    await stop(grant, session.id);
    // Another agent writes in before the interrupted attempt settles; the
    // settlement then records a `stopped` status of its own.
    const intent = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `agent-${crypto.randomUUID()}`,
      summary: "Please look again",
      payload: {
        type: "agent_message",
        text: "Please look again",
        operationId: crypto.randomUUID(),
      },
    });
    expect(intent.added).toBe(true);
    await finish(grant, session.id, run);
    expect((await claim(grant, session.id)).turn).not.toBeNull();
  });

  test("a model switch's rebuild request dropped by Stop is asked for again", async () => {
    const { grant, session } = await fixture();
    const run = await startRun(grant, session.id);
    // A Codex chat with an opaque checkpoint switches to another model: the
    // conversion keeps it remote_v2 and requests the rebuild.
    await shared.admin`
      update sessions set codex_compaction_mode = 'remote_v2' where id = ${session.id}`;
    await shared.admin`
      insert into session_history_items (account_id, workspace_id, session_id, position, item_ordered)
      values (${grant.accountId}, ${grant.workspaceId}, ${session.id}, 1000000,
        ${shared.admin.json({ type: "compaction", encrypted_content: "opaque" })})`;
    const requested = await convertSessionToPortableCompactionForModelSwitch(
      client.db,
      grant.workspaceId,
      session.id,
    );
    expect(requested).toEqual({ codexCompactionMode: "remote_v2", compactRequested: true });
    await stop(grant, session.id);
    await finish(grant, session.id, run);
    const [row] = await shared.admin<{ compact_requested: boolean; mode: string }[]>`
      select compact_requested, codex_compaction_mode as mode from sessions
      where id = ${session.id}`;
    expect(row).toEqual({ compact_requested: false, mode: "remote_v2" });
    // The next turn on another model converts again and asks for the rebuild.
    expect(
      await convertSessionToPortableCompactionForModelSwitch(
        client.db,
        grant.workspaceId,
        session.id,
      ),
    ).toEqual({ codexCompactionMode: "remote_v2", compactRequested: true });
  });

  test("the stopper's queued messages go back to their composer", async () => {
    const { grant, session } = await fixture();
    const run = await startRun(grant, session.id);
    const first = await send(grant, session.id, "also list the tests");
    const second = await send(grant, session.id, "and the scripts");
    expect(first.status).toBe("queued");

    const stopped = await stop(grant, session.id);
    await finish(grant, session.id, run);

    for (const queued of [first, second]) {
      expect(await getSessionTurn(client.db, grant.workspaceId, queued.id)).toMatchObject({
        status: "withdrawn_for_edit",
        cancelReason: SESSION_STOPPED_REASON,
      });
    }
    const draft = await withWorkspaceSubjectSessionActivityRls(
      client.db,
      grant.workspaceId,
      grant.subjectId,
      (db) =>
        getComposerDraftInTransaction(db as never, {
          workspaceId: grant.workspaceId,
          sessionId: session.id,
          subjectId: grant.subjectId,
        }),
    );
    const text = JSON.stringify(draft);
    expect(text).toContain("also list the tests");
    expect(text).toContain("and the scripts");
    expect(stopped.receipt.result).toMatchObject({ restoredPromptCount: 2 });
    // Nothing queued is left to send on its own.
    expect((await claim(grant, session.id)).turn).toBeNull();
  });

  test("an active goal is paused and does not continue", async () => {
    const { grant, session } = await fixture();
    const goal = await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      text: "Summarise every module",
      createdBy: "api",
    });
    const run = await startRun(grant, session.id);
    await stop(grant, session.id);
    await finish(grant, session.id, run);

    expect(await getSessionGoal(client.db, grant.workspaceId, session.id)).toMatchObject({
      id: goal.id,
      status: "paused",
    });
    expect(
      (await listSessionEvents(client.db, grant.workspaceId, session.id)).some(
        (event) => event.type === "goal.paused",
      ),
    ).toBe(true);
    expect((await claim(grant, session.id)).turn).toBeNull();
  });

  test("sub-chats are stopped and running background commands are asked to stop", async () => {
    const { grant, session: parent } = await fixture();
    const { session: child } = await fixture(parent.id, grant);
    const parentRun = await startRun(grant, parent.id);
    const childRun = await startRun(grant, child.id);
    const [command] = await shared.admin<Array<{ id: string }>>`
      insert into session_background_commands
        (account_id, workspace_id, session_id, provider, state, command_preview,
         control_workspace_id, enrollment_id, connection_instance_id, op_id)
      values
        (${grant.accountId}, ${grant.workspaceId}, ${child.id}, 'connected_machine', 'running',
         'sleep 600', ${grant.workspaceId}, ${crypto.randomUUID()}, 'instance-1', 'op-1')
      returning id`;

    const stopped = await stop(grant, parent.id);
    expect(stopped.interruptionCount).toBe(2);
    expect(stopped.backgroundCommandCount).toBe(1);
    const [commandRow] = await shared.admin<Array<{ state: string }>>`
      select state from session_background_commands where id = ${command!.id}`;
    expect(commandRow?.state).toBe("stopping");

    await finish(grant, parent.id, parentRun);
    await finish(grant, child.id, childRun);
    expect(await getSessionTurn(client.db, grant.workspaceId, childRun.turn!.id)).toMatchObject({
      status: "cancelled",
    });
    // The Stop's marker, then the settlement saying the child is idle.
    expect((await stopMarkers(grant, child.id)).length).toBeGreaterThanOrEqual(1);
    expect(await getSession(client.db, grant.workspaceId, child.id)).toMatchObject({
      status: "idle",
    });
    expect((await claim(grant, child.id)).turn).toBeNull();
  });

  test("a Stop meant only for the reply stops a lone reply in one request", async () => {
    const { grant, session } = await fixture();
    // A sub-chat with nothing to do does not count as more than the reply.
    await fixture(session.id, grant);
    const run = await startRun(grant, session.id);
    const stopped = await stop(grant, session.id, crypto.randomUUID(), {
      expectOnlyReply: true,
    });
    expect(stopped.interruptionCount).toBe(1);
    await finish(grant, session.id, run);
    expect(await getSessionTurn(client.db, grant.workspaceId, run.turn.id)).toMatchObject({
      status: "cancelled",
    });
  });

  test("a Stop meant only for the reply stops nothing in a working tree and names what it would end", async () => {
    const { grant, session: parent } = await fixture();
    const { session: child } = await fixture(parent.id, grant);
    const { session: goalChild } = await fixture(parent.id, grant);
    await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: goalChild.id,
      text: "Keep the docs current",
      createdBy: "api",
    });
    const parentRun = await startRun(grant, parent.id);
    const childRun = await startRun(grant, child.id);
    const insertCommand = (opId: string) => shared.admin<Array<{ id: string }>>`
      insert into session_background_commands
        (account_id, workspace_id, session_id, provider, state, command_preview,
         control_workspace_id, enrollment_id, connection_instance_id, op_id)
      values
        (${grant.accountId}, ${grant.workspaceId}, ${child.id}, 'connected_machine', 'running',
         'sleep 600', ${grant.workspaceId}, ${crypto.randomUUID()}, 'instance-1', ${opId})
      returning id`;
    const [running] = await insertCommand("op-running-1");
    await insertCommand("op-running-2");

    let refused: unknown;
    try {
      await stop(grant, parent.id, crypto.randomUUID(), { expectOnlyReply: true });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(StopNeedsConfirmationError);
    expect(refused).toMatchObject({
      code: "stop_needs_confirmation",
      // The running sub-chat and the one whose goal would continue.
      subSessionCount: 2,
      backgroundCommandCount: 2,
    });
    // Nothing was stopped: the turns still run and the command still runs.
    expect(await getSessionTurn(client.db, grant.workspaceId, parentRun.turn.id)).toMatchObject({
      status: "running",
    });
    expect(await getSessionTurn(client.db, grant.workspaceId, childRun.turn.id)).toMatchObject({
      status: "running",
    });
    const [commandRow] = await shared.admin<Array<{ state: string }>>`
      select state from session_background_commands where id = ${running!.id}`;
    expect(commandRow?.state).toBe("running");
    expect(await getSessionGoal(client.db, grant.workspaceId, goalChild.id)).toMatchObject({
      status: "active",
    });

    // Confirming is an ordinary Stop: it ends the whole tree.
    const stopped = await stop(grant, parent.id);
    expect(stopped.interruptionCount).toBe(2);
    expect(stopped.backgroundCommandCount).toBe(2);
    await finish(grant, parent.id, parentRun);
    await finish(grant, child.id, childRun);
    expect(await getSessionTurn(client.db, grant.workspaceId, childRun.turn.id)).toMatchObject({
      status: "cancelled",
    });
    expect(await getSessionGoal(client.db, grant.workspaceId, goalChild.id)).toMatchObject({
      status: "paused",
    });
  });

  test("a second Stop, or the same Stop retried, changes nothing more", async () => {
    const { grant, session } = await fixture();
    const run = await startRun(grant, session.id);
    const operationKey = crypto.randomUUID();
    const [first, concurrent] = await Promise.all([
      stop(grant, session.id, operationKey),
      stop(grant, session.id),
    ]);
    expect([first.outcome, concurrent.outcome].sort()).toEqual(["changed", "changed"]);
    // Both serialize on the control prefix. Each names the running attempt
    // under its own operation; the worker settles the turn once.
    expect(first.interruptionCount).toBe(1);
    expect(concurrent.interruptionCount).toBe(1);

    const retried = await stop(grant, session.id, operationKey);
    expect(retried.replay).toBe(true);
    expect(retried.receipt.id).toBe(first.receipt.id);

    await finish(grant, session.id, run);
    expect(await getSession(client.db, grant.workspaceId, session.id)).toMatchObject({
      status: "idle",
    });
    const cancelled = (await listSessionEvents(client.db, grant.workspaceId, session.id)).filter(
      (event) => event.type === "turn.cancelled",
    );
    expect(cancelled).toHaveLength(1);
    expect((await claim(grant, session.id)).turn).toBeNull();
  });

  test("a Stop racing a turn that is just starting leaves nothing running", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { grant, session } = await fixture();
      await send(grant, session.id, "Summarise every module");
      const [claimed] = await Promise.all([claim(grant, session.id), stop(grant, session.id)]);
      if (claimed.turn) {
        // The claim won: the Stop interrupted it, and settling ends it stopped.
        await finish(grant, session.id, claimed);
        expect((await getSessionTurn(client.db, grant.workspaceId, claimed.turn.id))?.status).toBe(
          "cancelled",
        );
      }
      // Either way the chat ends idle with nothing to start.
      expect(await getSession(client.db, grant.workspaceId, session.id)).toMatchObject({
        status: "idle",
      });
      expect((await claim(grant, session.id)).turn).toBeNull();
      const started = (await listSessionEvents(client.db, grant.workspaceId, session.id)).filter(
        (event) => event.type === "turn.started",
      );
      const [marker] = await stopMarkers(grant, session.id);
      expect(marker).toBeDefined();
      // No turn records its start after the Stop.
      expect(started.every((event) => event.sequence < marker!.sequence)).toBe(true);
    }
  });

  test("a chat paused elsewhere stays paused; Stop never resumes or pauses", async () => {
    const { grant, session } = await fixture();
    await pause(grant, session.id);
    const stopped = await stop(grant, session.id);
    expect(stopped.control.state).toBe("paused");

    const { session: other } = await fixture(undefined, grant);
    const otherStopped = await stop(grant, other.id);
    expect(otherStopped.control.state).toBe("active");
    const [row] = await withWorkspaceRls(client.db, grant.workspaceId, (db) =>
      db
        .select({ status: schema.sessions.status })
        .from(schema.sessions)
        .where(
          and(eq(schema.sessions.workspaceId, grant.workspaceId), eq(schema.sessions.id, other.id)),
        ),
    );
    expect(row?.status).toBe("idle");
  });

  test("a sub-chat cancelled mid-run keeps its running turn for its worker to settle", async () => {
    const { grant, session: parent } = await fixture();
    const { session: child } = await fixture(parent.id, grant);
    const parentRun = await startRun(grant, parent.id);
    const childRun = await startRun(grant, child.id);
    await pause(grant, child.id, "cancel");

    await stop(grant, parent.id);
    // Stop leaves the cancelled sub-chat's turn alone: still owned by its attempt.
    expect(await getSessionTurn(client.db, grant.workspaceId, childRun.turn.id)).toMatchObject({
      activeAttemptId: childRun.attemptId,
    });
    // Its worker settles it as Cancel left it, without losing ownership.
    await finish(grant, child.id, childRun);
    expect((await getSessionTurn(client.db, grant.workspaceId, childRun.turn.id))?.status).toBe(
      "cancelled",
    );
    expect(await getSession(client.db, grant.workspaceId, child.id)).toMatchObject({
      status: "cancelled",
      activeTurnId: null,
    });
    await finish(grant, parent.id, parentRun);
    expect(await getSession(client.db, grant.workspaceId, parent.id)).toMatchObject({
      status: "idle",
    });
  });

  test("a chat held for access goes idle: Stop took the message it was holding back", async () => {
    const { grant, session } = await fixture();
    await claim(grant, session.id).then((run) => run.turn && finish(grant, session.id, run));
    const blocked = await send(grant, session.id, "use my personal key");
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set status = 'requires_action', admission_block = ${tx.json({
        reason: "personal_resource_grant_required",
        sqlState: null,
        retryPolicy: "explicit_recheck",
        blockedAt: new Date().toISOString(),
        attemptId: crypto.randomUUID(),
        fence: { lastSequence: 1, controlVersion: 1 },
        previousStatus: "queued",
      })} where id = ${session.id}`;
    });

    await stop(grant, session.id);
    expect(await getSessionTurn(client.db, grant.workspaceId, blocked.id)).toMatchObject({
      status: "withdrawn_for_edit",
    });
    expect(JSON.stringify(await draftOf(grant, session.id))).toContain("use my personal key");
    const [row] = await shared.admin<Array<{ status: string; admission_block: unknown }>>`
      select status, admission_block from sessions where id = ${session.id}`;
    expect(row).toMatchObject({ status: "idle", admission_block: null });
  });

  test("someone else's waiting message goes back to their own composer", async () => {
    const { grant, session } = await fixture();
    const other = await colleague(grant);
    const run = await startRun(grant, session.id);
    const theirs = await send(other, session.id, "and check the docs folder");
    const mine = await send(grant, session.id, "also list the tests");

    const stopped = await stop(grant, session.id);
    await finish(grant, session.id, run);

    for (const queued of [theirs, mine]) {
      expect((await getSessionTurn(client.db, grant.workspaceId, queued.id))?.status).toBe(
        "withdrawn_for_edit",
      );
    }
    // Each text lands in its own sender's composer, and only there.
    const myDraft = JSON.stringify(await draftOf(grant, session.id));
    const theirDraft = JSON.stringify(await draftOf(other, session.id));
    expect(myDraft).toContain("also list the tests");
    expect(myDraft).not.toContain("docs folder");
    expect(theirDraft).toContain("and check the docs folder");
    expect(theirDraft).not.toContain("list the tests");
    expect(stopped.receipt.result).toMatchObject({ restoredPromptCount: 2 });
  });

  test("a turn waiting on a question ends; the question closes and nothing restarts", async () => {
    const { grant, session } = await fixture();
    const run = await startRun(grant, session.id);
    const requestId = crypto.randomUUID();
    const questions = [
      {
        id: "environment",
        kind: "single_select" as const,
        prompt: "Which environment?",
        options: [
          { id: "staging", label: "Staging" },
          { id: "production", label: "Production" },
        ],
        required: true,
        allowOther: false,
      },
    ];
    const parked = await applySessionTurnSettlement(client.db, grant.workspaceId, {
      sessionId: session.id,
      turnId: run.turn.id,
      triggerEventId: run.turn.triggerEventId,
      attemptId: run.attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: run.turn.id,
      runState: {
        serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
        pendingApprovals: [],
        humanInputRequests: [
          {
            id: requestId,
            toolCallId: "human-call-1",
            questions,
            allowSkip: false,
            expiresAt: null,
          },
        ],
      },
      events: [
        {
          type: "session.humanInput.requested" as const,
          payload: {
            request: { id: requestId, questions, allowSkip: false, expiresAt: null },
          },
        },
        { type: "session.status.changed", payload: { status: "requires_action" } },
      ],
    });
    expect(parked.action).toBe("settled");

    const stopped = await stop(grant, session.id);
    expect(stopped.cancelledTurnCount).toBe(1);
    expect(await getSessionTurn(client.db, grant.workspaceId, run.turn.id)).toMatchObject({
      status: "cancelled",
      cancelReason: SESSION_STOPPED_REASON,
    });
    expect(
      await getSessionHumanInputRequest(client.db, grant.workspaceId, session.id, requestId),
    ).toMatchObject({ status: "cancelled" });
    expect(await getSession(client.db, grant.workspaceId, session.id)).toMatchObject({
      status: "idle",
      activeTurnId: null,
    });
    expect((await claim(grant, session.id)).turn).toBeNull();
  });
});

type AgentCaller = {
  type: "agent_attempt";
  attemptId: string;
  sessionId: string;
  turnId: string;
  executionGeneration: number;
};

/** A parent chat whose agent is mid-turn: the caller of session_pause. */
async function runningAgent(grant: Grant, sessionId: string): Promise<AgentCaller> {
  const run = await startRun(grant, sessionId, "Delegate the work");
  return {
    type: "agent_attempt",
    attemptId: run.attemptId,
    sessionId,
    turnId: run.turn.id,
    executionGeneration: run.turn.executionGeneration,
  };
}

/** session_pause with stop from an agent: as the core command, without a subject. */
async function agentStop(grant: Grant, sessionId: string, actor: AgentCaller) {
  return await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      stopSessionWorkstreamInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        actor,
        operationKey: crypto.randomUUID(),
      }),
    ),
  );
}

/** A sub-chat the parent agent started; nothing a person typed into it. */
async function agentStartedChild(grant: Grant, parentSessionId: string) {
  const { session: child } = await fixture(parentSessionId, grant);
  const goal = await createSessionGoal(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: child.id,
    text: "Verify the redesign on the real stack",
    createdBy: "api",
  });
  await send(grant, child.id, "Verify the redesign on the real stack", "agent");
  const claimed = await claim(grant, child.id);
  if (!claimed.turn) throw new Error(`No turn started in ${child.id}`);
  return { child, goal, run: { ...claimed, turn: claimed.turn } };
}

/** Pause the sub-chat mid-turn and let its worker park the turn for Resume. */
async function pauseAndHold(grant: Grant, sessionId: string, run: Run, by?: AgentCaller) {
  if (by) await agentPause(grant, sessionId, by);
  else await pause(grant, sessionId);
  await finish(grant, sessionId, run);
}

/** session_pause from an agent, as the core command. */
async function agentPause(grant: Grant, sessionId: string, actor: AgentCaller) {
  return await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateSessionControlInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        actor,
        operationKey: crypto.randomUUID(),
        action: "pause",
      }),
    ),
  );
}

async function archive(grant: Grant, sessionId: string) {
  return await requestSessionArchive(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    subjectId: grant.subjectId,
  });
}

describe("an agent's Stop", () => {
  test("ends a sub-chat it started: turn cancelled, goal paused, idle with no active turn", async () => {
    const { grant, session: parent } = await fixture();
    const caller = await runningAgent(grant, parent.id);
    const { child, goal, run } = await agentStartedChild(grant, parent.id);

    const stopped = await agentStop(grant, child.id, caller);
    expect(stopped.outcome).toBe("changed");
    expect(stopped.interruptionCount).toBe(1);
    expect(stopped.control.state).toBe("active");
    await finish(grant, child.id, run);

    expect(await getSession(client.db, grant.workspaceId, child.id)).toMatchObject({
      status: "idle",
      activeTurnId: null,
    });
    expect(await getSessionTurn(client.db, grant.workspaceId, run.turn.id)).toMatchObject({
      status: "cancelled",
    });
    expect(await getSessionGoal(client.db, grant.workspaceId, child.id)).toMatchObject({
      id: goal.id,
      status: "paused",
    });
    expect((await claim(grant, child.id)).turn).toBeNull();
    // The caller keeps working, and the receipt and audit name its attempt.
    expect(await getSessionTurn(client.db, grant.workspaceId, caller.turnId)).toMatchObject({
      status: "running",
    });
    const [audit] = await shared.admin<Array<{ subject_id: string; metadata: unknown }>>`
      select subject_id, metadata from audit_events
      where workspace_id = ${grant.workspaceId} and action = 'session.control.stop'
        and target_id = ${child.id}`;
    expect(audit?.subject_id).toBe(`attempt:${caller.attemptId}`);
    expect(audit?.metadata).toMatchObject({ callerSessionId: parent.id });
  });

  test("ends a sub-chat whose turn a Pause holds: nothing stays parked", async () => {
    const { grant, session: parent } = await fixture();
    const caller = await runningAgent(grant, parent.id);
    const { child, run } = await agentStartedChild(grant, parent.id);
    await pauseAndHold(grant, child.id, run);
    // Paused and held: idle, with the turn still current for Resume.
    expect(await getSession(client.db, grant.workspaceId, child.id)).toMatchObject({
      status: "idle",
      activeTurnId: run.turn.id,
    });

    await agentStop(grant, child.id, caller);
    expect(await getSession(client.db, grant.workspaceId, child.id)).toMatchObject({
      status: "idle",
      activeTurnId: null,
    });
    expect(await getSessionTurn(client.db, grant.workspaceId, run.turn.id)).toMatchObject({
      status: "cancelled",
      cancelReason: SESSION_STOPPED_REASON,
    });
    expect((await getSessionGoal(client.db, grant.workspaceId, child.id))?.status).toBe("paused");
    // Stopped work holds nothing, so its parent archives without asking.
    const archived = await archive(grant, parent.id);
    expect(archived?.sessionIds.sort()).toEqual([parent.id, child.id].sort());
  });

  test("withdraws the connection cards of a sub-chat it stops", async () => {
    const { grant, session: parent } = await fixture();
    const caller = await runningAgent(grant, parent.id);
    const { session: child } = await fixture(parent.id, grant);
    for (const key of ["connection-card:00000000000000aa", "connection-card:00000000000000bb"])
      await appendSessionEvents(client.db, grant.workspaceId, child.id, [
        { type: "session.notification.posted", payload: { key, title: "Connect Mail" } },
      ]);
    expect(
      (await getSession(client.db, grant.workspaceId, child.id))?.awaitingConnectionSince,
    ).toBeDefined();

    await agentStop(grant, child.id, caller);
    const after = await getSession(client.db, grant.workspaceId, child.id);
    expect(after?.awaitingConnectionSince).toBeUndefined();
    expect(after?.status).toBe("idle");
    const open = await shared.admin<Array<{ status: string }>>`
      select status from opengeni_private.inbox_items
      where session_id = ${child.id}::uuid and kind = 'notification' and status = 'open'`;
    expect(open.length).toBe(0);
  });

  test("a caller that no longer owns its turn cannot stop anything", async () => {
    const { grant, session: parent } = await fixture();
    const caller = await runningAgent(grant, parent.id);
    const { child } = await agentStartedChild(grant, parent.id);
    const error = await agentStop(grant, child.id, {
      ...caller,
      executionGeneration: caller.executionGeneration + 1,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentCommandAuthorityError);
    expect(await getSession(client.db, grant.workspaceId, child.id)).toMatchObject({
      status: "running",
    });
    expect(await stopMarkers(grant, child.id)).toHaveLength(0);
  });
});

describe("Stop with an archived sub-chat", () => {
  /** The content-archive end state, as the archive workflow leaves it. */
  async function markContentArchived(sessionId: string) {
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set content_archive_state = 'archived',
          content_archive_started_at = now(), content_archived_at = now(),
          content_archive = ${tx.json({ sha256: "0".repeat(64) })}
        where id = ${sessionId}`;
    });
  }

  test("stops the chat and its live sub-chats, leaving the archived one untouched", async () => {
    const { grant, session: parent } = await fixture();
    const { session: archivedChild } = await fixture(parent.id, grant);
    const { session: liveChild } = await fixture(parent.id, grant);
    await markContentArchived(archivedChild.id);
    const parentRun = await startRun(grant, parent.id);
    const childRun = await startRun(grant, liveChild.id);
    const archivedEventsBefore = (
      await listSessionEvents(client.db, grant.workspaceId, archivedChild.id)
    ).length;

    const stopped = await stop(grant, parent.id);
    expect(stopped.outcome).toBe("changed");
    expect(stopped.interruptionCount).toBe(2);
    expect(stopped.affectedSessionEvents.map((entry) => entry.sessionId).sort()).toEqual(
      [parent.id, liveChild.id].sort(),
    );
    expect(await stopMarkers(grant, parent.id)).toHaveLength(1);
    expect(await stopMarkers(grant, liveChild.id)).toHaveLength(1);
    expect((await listSessionEvents(client.db, grant.workspaceId, archivedChild.id)).length).toBe(
      archivedEventsBefore,
    );

    await finish(grant, parent.id, parentRun);
    await finish(grant, liveChild.id, childRun);
    expect(await getSessionTurn(client.db, grant.workspaceId, childRun.turn.id)).toMatchObject({
      status: "cancelled",
    });
    expect(await getSession(client.db, grant.workspaceId, parent.id)).toMatchObject({
      status: "idle",
    });
  });

  test("an archived chat itself still answers that it is read-only", async () => {
    const { grant, session } = await fixture();
    await markContentArchived(session.id);
    const error = await stop(grant, session.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const messages: string[] = [];
    for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
      messages.push(cause.message);
    }
    expect(messages).toContain("SESSION_ARCHIVED_READ_ONLY");
  });
});

describe("archiving with a paused sub-chat", () => {
  test("a sub-chat its agent paused, turn held, asks as paused, not running", async () => {
    const { grant, session: parent } = await fixture();
    const caller = await runningAgent(grant, parent.id);
    const { child, run } = await agentStartedChild(grant, parent.id);
    await pauseAndHold(grant, child.id, run, caller);

    const error = await archive(grant, parent.id).catch((caught: unknown) => caught);
    expect((error as SessionArchiveBlockedError).blockers).toEqual([
      expect.objectContaining({ sessionId: child.id, reason: "paused" }),
    ]);
    const archived = await requestSessionArchive(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: parent.id,
      subjectId: grant.subjectId,
      confirmActiveSubChats: [child.id],
    });
    expect(archived?.sessionIds.sort()).toEqual([parent.id, child.id].sort());
  });

  test("work a person paused and holds asks first, as paused", async () => {
    const { grant, session: parent } = await fixture();
    const { child, run } = await agentStartedChild(grant, parent.id);
    await pauseAndHold(grant, child.id, run);
    const error = await archive(grant, parent.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SessionArchiveBlockedError);
    expect((error as SessionArchiveBlockedError).blockers).toEqual([
      expect.objectContaining({ kind: "active_sub_chat", sessionId: child.id, reason: "paused" }),
    ]);
  });

  test("a goal a person paused between turns asks first, as paused", async () => {
    const { grant, session: parent } = await fixture();
    const { session: child } = await fixture(parent.id, grant);
    await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.id,
      text: "Keep the build green",
      createdBy: "api",
    });
    await pause(grant, child.id);
    const error = await archive(grant, parent.id).catch((caught: unknown) => caught);
    expect((error as SessionArchiveBlockedError).blockers).toEqual([
      expect.objectContaining({ sessionId: child.id, reason: "paused" }),
    ]);
  });

  test("an internal transfer job in a sub-chat is no running work, while a command it ran is", async () => {
    const { grant, session: parent } = await fixture();
    const { session: child } = await fixture(parent.id, grant);
    const machine = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.id,
      controlWorkspaceId: grant.workspaceId,
      enrollmentId: crypto.randomUUID(),
      connectionInstanceId: crypto.randomUUID(),
    };
    // A file transfer the platform runs for itself, still running.
    await recordInternalConnectedMachineOperation(client.db, {
      ...machine,
      commandId: crypto.randomUUID(),
      opId: crypto.randomUUID(),
      command: "exec bash /tmp/opengeni-private/workspace-transfers/import-x/run.sh",
      purpose: "workspace_transfer",
    });
    const archived = await archive(grant, parent.id);
    expect(archived?.sessionIds.sort()).toEqual([parent.id, child.id].sort());

    // A command the sub-chat's agent started still asks first, as running.
    const { grant: other, session: otherParent } = await fixture();
    const { session: otherChild } = await fixture(otherParent.id, other);
    await withWorkspaceSessionActivityRls(client.db, other.workspaceId, (db) =>
      insertConnectedMachineSessionBackgroundCommandInTransaction(db, {
        accountId: other.accountId,
        workspaceId: other.workspaceId,
        sessionId: otherChild.id,
        commandId: crypto.randomUUID(),
        controlWorkspaceId: other.workspaceId,
        enrollmentId: crypto.randomUUID(),
        connectionInstanceId: crypto.randomUUID(),
        opId: crypto.randomUUID(),
        command: "bun run watch",
      }),
    );
    const error = await archive(other, otherParent.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SessionArchiveBlockedError);
    expect((error as SessionArchiveBlockedError).blockers).toEqual([
      expect.objectContaining({
        kind: "active_sub_chat",
        sessionId: otherChild.id,
        reason: "running",
      }),
    ]);
  });

  test("a running sub-chat still asks for confirmation", async () => {
    const { grant, session: parent } = await fixture();
    const { child } = await agentStartedChild(grant, parent.id);
    const error = await archive(grant, parent.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SessionArchiveBlockedError);
    expect((error as SessionArchiveBlockedError).blockers).toEqual([
      expect.objectContaining({ kind: "active_sub_chat", sessionId: child.id, reason: "running" }),
    ]);
  });

  test("a sub-chat whose prompt an access block holds asks as blocked, not waiting", async () => {
    const { grant, session: parent } = await fixture();
    const { session: child } = await fixture(parent.id, grant);
    await send(grant, child.id, "use my personal key", "agent");
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set status = 'requires_action', admission_block = ${tx.json({
        reason: "personal_resource_grant_required",
        sqlState: null,
        retryPolicy: "explicit_recheck",
        blockedAt: new Date().toISOString(),
        attemptId: crypto.randomUUID(),
        fence: { lastSequence: 1, controlVersion: 1 },
        previousStatus: "queued",
      })} where id = ${child.id}`;
    });
    const error = await archive(grant, parent.id).catch((caught: unknown) => caught);
    expect((error as SessionArchiveBlockedError).blockers).toEqual([
      expect.objectContaining({ sessionId: child.id, reason: "blocked" }),
    ]);
  });

  test("a paused sub-chat holding nothing still asks if a person messaged it", async () => {
    const { grant, session: parent } = await fixture();
    const caller = await runningAgent(grant, parent.id);
    const { session: child } = await fixture(parent.id, grant);
    const run = await startRun(grant, child.id, "Check the build");
    await stop(grant, child.id);
    await finish(grant, child.id, run);
    await agentPause(grant, child.id, caller);
    const error = await archive(grant, parent.id).catch((caught: unknown) => caught);
    expect((error as SessionArchiveBlockedError).blockers).toEqual([
      expect.objectContaining({ sessionId: child.id, reason: "messaged" }),
    ]);
  });
});
