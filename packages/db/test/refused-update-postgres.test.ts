import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
} from "@opengeni/contracts";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  addSessionSystemUpdate,
  addSessionSystemUpdateWithSourceMutation,
  appendSessionEvents,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimPendingSessionSystemUpdateOutbox,
  claimSessionWorkForAttempt,
  configureChildLifecycleNotices,
  createDb,
  createSession,
  deleteSessionQueueItemInTransaction,
  failSessionWorkBeforeAttemptClaim,
  getSession,
  getSessionHistoryItems,
  initializeSessionStartAtomically,
  listSessionEvents,
  markSessionSystemUpdateOutboxDeliveredInTransaction,
  markSessionWorkflowWakeDelivered,
  materializeGoalContinuation,
  peekSessionWork,
  refusedSystemUpdate,
  sendAgentMessageInTransaction,
  sessionSystemUpdateOutboxKindPayload,
  settleSessionIdleWithParentOutbox,
  steerAgentSessionInTransaction,
  stopSessionWorkstreamInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "../src";

// One pending update whose claim can never succeed is dropped alone, on real
// PostgreSQL under the restricted runtime role. `cycle` does what the session
// workflow does: peek, claim, and settle a claim that was refused for good.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("refused-update");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl, { searchPath: shared.schema });
  configureChildLifecycleNotices({ enabled: true });
}, 600_000);
afterAll(async () => {
  configureChildLifecycleNotices({ enabled: false });
  await client?.close();
  await shared?.release();
}, 60_000);

type Transaction = Parameters<typeof submitHumanPromptInTransaction>[0];
type Scope = { accountId: string; workspaceId: string; subjectId: string };
type Agent = {
  type: "agent_attempt";
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
};

class NeverAdmissibleError extends Error {}

/** Runs `run` while these updates carry accounts that cannot be read, which
 * refuses each of them for good. */
async function whileUnreadable<T>(ids: ReadonlySet<string>, run: () => Promise<T>): Promise<T> {
  if (ids.size === 0) return await run();
  const write = async (value: string | null) =>
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      return await tx<Array<{ id: string; accounts: string }>>`update session_system_updates
        set personal_connection_delegations =
          coalesce(${value}::text::jsonb, personal_connection_delegations)
        where id in ${tx([...ids])} returning id, personal_connection_delegations::text as accounts`;
    });
  const stored = await write(null);
  await write('[{"serverId":"broken"}]');
  try {
    return await run();
  } finally {
    await write(stored[0]?.accounts ?? "[]");
  }
}

async function newWorkspace(): Promise<Scope> {
  const id = crypto.randomUUID();
  const subjectId = `user:${id}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "refused-update",
    accountExternalId: id,
    accountName: "Refused update",
    workspaceExternalSource: "refused-update",
    workspaceExternalId: id,
    workspaceName: "Refused update",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
}

async function openChat(options: { beside?: Scope; createdBy?: Agent; goal?: boolean } = {}) {
  const scope = options.beside ?? (await newWorkspace());
  const { accountId, workspaceId, subjectId } = scope;
  const { id: sessionId } = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "Start",
    createdBy: { kind: "subject", subjectId },
    resources: [],
    metadata: {},
    model: "default-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    ...(options.createdBy
      ? { parentSessionId: options.createdBy.sessionId, createdByActor: options.createdBy }
      : {}),
  });
  await initializeSessionStartAtomically(client.db, {
    accountId,
    workspaceId,
    sessionId,
    clientEventId: `initial:${sessionId}`,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: options.goal ? { text: "Finish the job", mutationPolicy: "preserve_intent" } : null,
  });
  const workflowId = `session-${sessionId}`;
  const transaction = async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
    await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, subjectId, (db) =>
      db.transaction((tx) => run(tx as unknown as Transaction)),
    );

  const claim = async (
    refused: ReadonlySet<string> = new Set(),
    claimOptions: Pick<
      Parameters<typeof claimSessionWorkForAttempt>[2],
      "validatePendingSystemUpdateAuthority"
    > = {},
  ) => {
    const attemptId = crypto.randomUUID();
    const result = await whileUnreadable(refused, () =>
      claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId,
        workflowId,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
        ...claimOptions,
      }),
    );
    if (result.action !== "claimed") return null;
    // Without the attempt this turn is no receiving context for later updates,
    // so each of them runs on the accounts it carries itself.
    await appendSessionEvents(client.db, workspaceId, sessionId, [
      { type: "turn.started", turnId: result.turn.id, payload: {} },
    ]);
    return { turn: result.turn, attemptId };
  };
  type Claimed = NonNullable<Awaited<ReturnType<typeof claim>>>;
  const finish = async ({ turn, attemptId }: Claimed, output = "Done") =>
    expect(
      await applySessionTurnSettlement(client.db, workspaceId, {
        sessionId,
        turnId: turn.id,
        triggerEventId: turn.triggerEventId,
        attemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [{ type: "turn.completed", payload: { output } }],
      }),
    ).toMatchObject({ action: "settled" });
  /** Records a permanent refusal; `error` names the update, or doesn't. */
  const settleRefusal = async (error: unknown) => {
    const refusedUpdate = refusedSystemUpdate(error);
    return await failSessionWorkBeforeAttemptClaim(client.db, workspaceId, {
      accountId,
      sessionId,
      workflowId,
      trigger: { kind: "next" },
      error: "Agent turn admission failed before attempt claim.",
      admissionFailure: {
        disposition: "permanent",
        code: "claim_invariant",
        errorClass: "NeverAdmissibleError",
      },
      ...(refusedUpdate ? { refusedUpdate } : {}),
    });
  };
  const claimError = async (refused: ReadonlySet<string>): Promise<unknown> => {
    let caught: unknown;
    try {
      await claim(refused);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    return caught;
  };
  const peek = async () => (await peekSessionWork(client.db, workspaceId, sessionId)).kind;
  /** One workflow cycle after another until nothing can run. */
  const runAll = async (refused: ReadonlySet<string> = new Set()) => {
    const seen: string[] = [];
    while ((await peek()) === "runnable") {
      if (seen.length >= 10) throw new Error(`The chat never rests: ${seen.join(", ")}`);
      try {
        const claimed = await claim(refused);
        if (!claimed) throw new Error("Runnable work was not claimed");
        seen.push(claimed.turn.id);
        await finish(claimed);
      } catch (error) {
        if (!refusedSystemUpdate(error)) throw error;
        seen.push((await settleRefusal(error)).action);
      }
    }
    return seen;
  };
  const send = async (text = "Hello") =>
    (
      await transaction((tx) =>
        submitHumanPromptInTransaction(tx, {
          accountId,
          workspaceId,
          sessionId,
          subjectId,
          actor: { type: "human", subjectId },
          personalConnectionDelegations: [],
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text,
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
        }),
      )
    ).turnId;
  /** A finished child's result, pending in this chat. */
  const childResult = async (childSessionId: string, summary = "Child finished") => {
    // As the producer freezes it: the turn that created the child.
    const [child] = await shared.admin<Array<{ parent_turn_id: string }>>`
      select id as parent_turn_id from session_turns
      where session_id = ${sessionId} order by created_at limit 1`;
    const added = await addSessionSystemUpdate(client.db, {
      accountId,
      workspaceId,
      sessionId,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `result:${crypto.randomUUID()}`,
      summary,
      payload: { type: "child_terminal_result", childSessionId, status: "idle" },
      lineage: {
        parentSessionId: sessionId,
        childSessionId,
        parentTurnId: child!.parent_turn_id,
      },
      personalConnectionDelegations: [],
      mcpAccountBindings: null,
      xaiProviderAccountAuthoritySnapshot: WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
      claudeProviderAccountAuthoritySnapshot:
        WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
    });
    if (added.reason !== "added") throw new Error("The result was not added");
    return added.update.id;
  };
  const steer = async (agent: Agent, instruction = "Go on") =>
    await transaction((tx) =>
      steerAgentSessionInTransaction(tx, {
        accountId,
        workspaceId,
        targetSessionId: sessionId,
        actor: agent,
        operationKey: crypto.randomUUID(),
        instruction,
      }),
    );
  const message = async (agent: Agent) =>
    (
      await transaction((tx) =>
        sendAgentMessageInTransaction(tx, {
          accountId,
          workspaceId,
          targetSessionId: sessionId,
          actor: agent,
          operationKey: crypto.randomUUID(),
          text: "For you",
        }),
      )
    ).updateId;
  const actor = { type: "human" as const, subjectId };
  const deleteQueued = async (turnId: string) =>
    await transaction((tx) =>
      deleteSessionQueueItemInTransaction(tx, {
        accountId,
        workspaceId,
        sessionId,
        turnId,
        expectedTurnVersion: 1,
        actor,
        operationKey: crypto.randomUUID(),
      }),
    );
  const stop = async () =>
    await transaction((tx) =>
      stopSessionWorkstreamInTransaction(tx, {
        accountId,
        workspaceId,
        sessionId,
        actor,
        operationKey: crypto.randomUUID(),
      }),
    );
  /** The next continuation of this chat's goal, pending. */
  const continueGoal = async () => {
    expect(
      await materializeGoalContinuation(client.db, {
        accountId,
        workspaceId,
        sessionId,
        workflowId,
        budgetBlocked: null,
        policy: {
          model: "default-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          tools: [],
          sandboxBackend: "none",
        },
        prompt: () => "Continue",
      }),
    ).toMatchObject({ action: "continue" });
    const [row] = await shared.admin<Array<{ id: string }>>`select id from session_system_updates
      where session_id = ${sessionId} and kind = 'goal_continuation' and state = 'pending'`;
    return row!.id;
  };
  const updates = async () =>
    Object.fromEntries(
      (
        await shared.admin<Array<{ id: string; state: string }>>`
          select id, state from session_system_updates where session_id = ${sessionId}
          order by created_at, id`
      ).map((row) => [row.id, row.state]),
    );
  /** Every update the model has been given, in order, once per delivery. */
  const delivered = async () => {
    const items = await getSessionHistoryItems(client.db, workspaceId, sessionId);
    return [
      ...JSON.stringify(items.map(({ item }) => item)).matchAll(/\\"id\\":\\"([0-9a-f-]{36})\\"/g),
    ].map((match) => match[1]!);
  };
  const cancelled = async () =>
    (await listSessionEvents(client.db, workspaceId, sessionId)).filter(
      (event) => event.type === "system.update.cancelled",
    );
  const status = async () => (await getSession(client.db, workspaceId, sessionId))!.status;
  const idle = async () =>
    await settleSessionIdleWithParentOutbox(client.db, workspaceId, sessionId);
  return {
    ...scope,
    sessionId,
    transaction,
    claim,
    claimError,
    settleRefusal,
    finish,
    peek,
    runAll,
    send,
    childResult,
    steer,
    message,
    deleteQueued,
    stop,
    continueGoal,
    updates,
    delivered,
    cancelled,
    status,
    idle,
  };
}
type Chat = Awaited<ReturnType<typeof openChat>>;

const agentOf = (
  chat: Chat,
  { turn, attemptId }: { turn: { id: string; executionGeneration: number }; attemptId: string },
): Agent => ({
  type: "agent_attempt",
  sessionId: chat.sessionId,
  turnId: turn.id,
  attemptId,
  executionGeneration: turn.executionGeneration,
});

/** An idle chat whose first turn created `count` child chats. */
async function parentWithChildren(count: number, options: { goal?: boolean } = {}) {
  const parent = await openChat(options);
  const first = (await parent.claim())!;
  const children: Chat[] = [];
  for (let index = 0; index < count; index += 1)
    children.push(await openChat({ beside: parent, createdBy: agentOf(parent, first) }));
  await parent.finish(first);
  return { parent, children };
}

/** Delivers a chat's committed notices to `parent`, as the worker's loop does. */
async function deliverNotices(parent: Chat) {
  const notices = [];
  for (const row of await claimPendingSessionSystemUpdateOutbox(client.db, 1_000)) {
    if (row.targetSessionId !== parent.sessionId) continue;
    await addSessionSystemUpdateWithSourceMutation(
      client.db,
      {
        accountId: row.accountId,
        workspaceId: row.workspaceId,
        sessionId: row.targetSessionId,
        ...sessionSystemUpdateOutboxKindPayload(row),
        classification: row.classification,
        sourceId: row.sourceId,
        dedupeKey: row.dedupeKey,
        summary: row.summary,
        lineage: row.lineage,
        personalConnectionDelegations: row.personalConnectionDelegations,
        xaiProviderAccountAuthoritySnapshot: row.xaiProviderAccountAuthoritySnapshot,
      },
      async (tx) => {
        await markSessionSystemUpdateOutboxDeliveredInTransaction(tx, row);
      },
    );
    notices.push(row);
  }
  return notices;
}

describe("one update refused for good", () => {
  test("two child results: the other is delivered once, and the timeline names the child", async () => {
    const { parent, children } = await parentWithChildren(2);
    const bad = await parent.childResult(children[0]!.sessionId);
    const good = await parent.childResult(children[1]!.sessionId);

    expect(await parent.runAll(new Set([bad]))).toEqual(["refused", expect.any(String)]);

    expect(await parent.updates()).toEqual({ [bad]: "failed", [good]: "delivered" });
    expect(await parent.delivered()).toEqual([good]);
    const [refusal, ...others] = await parent.cancelled();
    expect(others).toEqual([]);
    expect(refusal!.payload).toMatchObject({
      reason: "admission_refused",
      errorClass: "NeverAdmissibleError",
      updateIds: [bad],
      members: [{ id: bad, kind: "child_terminal_result", sourceId: children[0]!.sessionId }],
    });
    expect(await parent.status()).toBe("idle");
  });

  test("the middle of a batch: the rest arrives together, exactly as if it had never been there", async () => {
    const rest = async (withRefused: boolean) => {
      const { parent, children } = await parentWithChildren(3);
      const ids = [await parent.childResult(children[0]!.sessionId, "First")];
      const bad = withRefused ? await parent.childResult(children[1]!.sessionId, "Second") : null;
      ids.push(await parent.childResult(children[2]!.sessionId, "Third"));
      const before = await getSessionHistoryItems(client.db, parent.workspaceId, parent.sessionId);
      if (bad) {
        const error = await parent.claimError(new Set([bad]));
        expect(refusedSystemUpdate(error)).toEqual({ id: bad, kind: "child_terminal_result" });
        expect(await parent.settleRefusal(error)).toMatchObject({ action: "refused" });
      }
      const claimed = (await parent.claim(new Set(bad ? [bad] : [])))!;
      expect(await parent.delivered()).toEqual(ids);
      const items = await getSessionHistoryItems(client.db, parent.workspaceId, parent.sessionId);
      // What the model already had is untouched.
      expect(JSON.stringify(items.slice(0, before.length))).toBe(JSON.stringify(before));
      // The same chat in two databases differs only in generated ids and times.
      let text = JSON.stringify([
        items.map(({ item }) => item),
        claimed.turn.prompt,
        claimed.turn.model,
        claimed.turn.tools,
      ]);
      [parent.sessionId, ...children.map((child) => child.sessionId), ...ids].forEach(
        (id, index) => (text = text.replaceAll(id, `id-${index}`)),
      );
      return text
        .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "id")
        .replace(/[A-Z][a-z]+day \d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "time")
        .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "time");
    };
    expect(await rest(true)).toBe(await rest(false));
  });

  test("stored authority that cannot be read refuses only the update that carries it", async () => {
    const { parent, children } = await parentWithChildren(3);
    const [first, bad, last] = [
      await parent.childResult(children[0]!.sessionId),
      await parent.childResult(children[1]!.sessionId),
      await parent.childResult(children[2]!.sessionId),
    ];
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_system_updates
        set personal_connection_delegations = '[{"serverId":"broken"}]'::jsonb where id = ${bad!}`;
    });
    expect(await parent.runAll()).toContain("refused");
    expect(await parent.updates()).toEqual({
      [first!]: "delivered",
      [bad!]: "failed",
      [last!]: "delivered",
    });
    expect([...(await parent.delivered())].sort()).toEqual([first!, last!].sort());
  });

  test("a person's waiting message is kept and runs", async () => {
    const { parent, children } = await parentWithChildren(1);
    const bad = await parent.childResult(children[0]!.sessionId);
    const error = await parent.claimError(new Set([bad]));
    const turnId = await parent.send();
    expect(await parent.settleRefusal(error)).toMatchObject({ action: "refused" });
    expect((await parent.claim())!.turn.id).toBe(turnId);
    expect(await parent.delivered()).toEqual([]);
  });

  test("a refused goal continuation with nothing else to run fails the chat", async () => {
    const { parent } = await parentWithChildren(0, { goal: true });
    const continuation = await parent.continueGoal();
    const error = await parent.claimError(new Set([continuation]));
    expect(await parent.settleRefusal(error)).toMatchObject({ action: "failed" });
    expect(await parent.updates()).toEqual({ [continuation]: "failed" });
    expect(await parent.status()).toBe("failed");
    expect(await parent.peek()).toBe("idle");
  });
});

test("a refused goal continuation never fails a chat where a person's message waits", async () => {
  const { parent } = await parentWithChildren(0, { goal: true });
  const continuation = await parent.continueGoal();
  const error = await parent.claimError(new Set([continuation]));
  expect(refusedSystemUpdate(error)?.id).toBe(continuation);
  const turnId = await parent.send();
  expect(await parent.settleRefusal(error)).toMatchObject({ action: "refused" });
  expect(await parent.status()).not.toBe("failed");
  expect((await parent.claim())!.turn.id).toBe(turnId);
});

describe("two workers and crashes", () => {
  test("two settlements at once drop the update once", async () => {
    const { parent, children } = await parentWithChildren(2);
    const bad = await parent.childResult(children[0]!.sessionId);
    const good = await parent.childResult(children[1]!.sessionId);
    const error = await parent.claimError(new Set([bad]));
    const results = await Promise.all([
      parent.settleRefusal(error),
      parent.settleRefusal(error),
      parent.settleRefusal(error),
    ]);
    expect(results.map((result) => result.action).sort()).toEqual(["refused", "stale", "stale"]);
    // A retried settlement, after its answer was lost, changes nothing either.
    expect(await parent.settleRefusal(error)).toMatchObject({ action: "stale" });
    expect(await parent.cancelled()).toHaveLength(1);
    expect(await parent.updates()).toEqual({ [bad]: "failed", [good]: "pending" });
    expect(await parent.runAll()).toHaveLength(1);
    expect(await parent.delivered()).toEqual([good]);
  });

  test("a worker that dies after dropping it leaves the rest pending for the next claim", async () => {
    const { parent, children } = await parentWithChildren(2);
    const bad = await parent.childResult(children[0]!.sessionId);
    const good = await parent.childResult(children[1]!.sessionId);
    await parent.settleRefusal(await parent.claimError(new Set([bad])));
    // Nothing more from that worker. The chat is still runnable, not idle.
    expect(await parent.status()).not.toBe("failed");
    expect(await parent.peek()).toBe("runnable");
    expect(await parent.runAll()).toHaveLength(1);
    expect(await parent.delivered()).toEqual([good]);
  });

  test("a refusal that arrives after another worker took the update changes nothing", async () => {
    const { parent, children } = await parentWithChildren(1);
    const update = await parent.childResult(children[0]!.sessionId);
    const error = await parent.claimError(new Set([update]));
    const claimed = (await parent.claim())!;
    expect(await parent.settleRefusal(error)).toMatchObject({ action: "stale" });
    await parent.finish(claimed);
    expect(await parent.settleRefusal(error)).toMatchObject({ action: "stale" });
    expect(await parent.updates()).toEqual({ [update]: "delivered" });
    expect(await parent.delivered()).toEqual([update]);
    expect(await parent.cancelled()).toEqual([]);
  });

  test("settling and claiming at the same time neither loses nor repeats a result", async () => {
    for (let round = 0; round < 8; round += 1) {
      const { parent, children } = await parentWithChildren(2);
      const bad = await parent.childResult(children[0]!.sessionId);
      const good = await parent.childResult(children[1]!.sessionId);
      const error = await parent.claimError(new Set([bad]));
      const [settled, claimed] = await Promise.all([
        parent.settleRefusal(error),
        parent.claim(new Set([bad])).catch((failure: unknown) => {
          expect(refusedSystemUpdate(failure)?.id).toBe(bad);
          return null;
        }),
      ]);
      expect(settled.action).toBe("refused");
      if (claimed) await parent.finish(claimed);
      await parent.runAll();
      expect(await parent.updates()).toEqual({ [bad]: "failed", [good]: "delivered" });
      expect(await parent.delivered()).toEqual([good]);
    }
  });
});

/** What a worker that signalled the chat's newest wake is told. */
async function acknowledgeWake(chat: Chat) {
  const [wake] = await shared.admin<Array<{ wake_revision: string }>>`
    select wake_revision from session_workflow_wake_outbox where session_id = ${chat.sessionId}`;
  return await markSessionWorkflowWakeDelivered(client.db, {
    accountId: chat.accountId,
    workspaceId: chat.workspaceId,
    sessionId: chat.sessionId,
    temporalWorkflowId: `session-${chat.sessionId}`,
    wakeRevision: Number(wake!.wake_revision),
  });
}

describe("a refusal the claim cannot name", () => {
  const unnamed = new NeverAdmissibleError("no update named");

  test("the chat fails, its updates stay pending, and nothing repeats the claim", async () => {
    const { parent, children } = await parentWithChildren(2);
    const ids = [
      await parent.childResult(children[0]!.sessionId),
      await parent.childResult(children[1]!.sessionId),
    ];
    expect(await parent.settleRefusal(unnamed)).toMatchObject({ action: "failed" });
    expect(await parent.status()).toBe("failed");
    expect(await parent.updates()).toEqual({ [ids[0]!]: "pending", [ids[1]!]: "pending" });
    expect(await parent.cancelled()).toEqual([]);
    expect(await parent.peek()).toBe("idle");

    // The person writes: their message runs, and the results are not lost.
    const turnId = await parent.send();
    expect((await parent.runAll())[0]).toBe(turnId);
    expect([...(await parent.delivered())].sort()).toEqual([...ids].sort());
  });

  test("newer input makes one attempt, and an Agent Steer that was already waiting makes none", async () => {
    const { parent, children } = await parentWithChildren(1);
    const caller = await openChat({ beside: parent });
    const agent = agentOf(caller, (await caller.claim())!);
    await parent.steer(agent);
    const waiting = { action: "pending_admission", blocker: "pending_agent_steer" };
    expect(await acknowledgeWake(parent)).toMatchObject(waiting);
    expect(await parent.settleRefusal(unnamed)).toMatchObject({ action: "failed" });
    expect(await parent.peek()).toBe("idle");
    // Nor does it keep the wake open, which would signal the chat forever.
    expect(await acknowledgeWake(parent)).toEqual({ action: "acknowledged" });

    await parent.childResult(children[0]!.sessionId);
    expect(await parent.peek()).toBe("runnable");
    expect(await parent.settleRefusal(unnamed)).toMatchObject({ action: "terminal" });

    await parent.steer(agent, "Go on again");
    expect(await parent.peek()).toBe("runnable");
    expect(await acknowledgeWake(parent)).toMatchObject(waiting);
    await parent.runAll();
    // The newer Steer replaced the waiting one, as it always does.
    expect(Object.values(await parent.updates())).toEqual(["superseded", "delivered", "delivered"]);
  });

  for (const when of ["after the failure", "before the failure"] as const) {
    test(`a person's message sent ${when} runs, and then the Agent Steer that waited`, async () => {
      const { parent } = await parentWithChildren(0);
      const caller = await openChat({ beside: parent });
      await parent.steer(agentOf(caller, (await caller.claim())!));
      const early = when === "before the failure" ? await parent.send() : null;
      expect(await parent.settleRefusal(unnamed)).toMatchObject({ action: "failed" });
      const turnId = early ?? (await parent.send());
      expect(await parent.peek()).toBe("runnable");
      const claimed = (await parent.claim())!;
      expect(claimed.turn.id).toBe(turnId);
      await parent.finish(claimed);
      expect(await parent.runAll()).toHaveLength(1);
      expect(Object.values(await parent.updates())).toEqual(["delivered"]);
    });
  }

  test("a message that cannot be claimed either fails, instead of being tried forever", async () => {
    const { parent } = await parentWithChildren(0);
    const caller = await openChat({ beside: parent });
    await parent.steer(agentOf(caller, (await caller.claim())!));
    await parent.settleRefusal(unnamed);
    const turnId = await parent.send();
    expect(await parent.settleRefusal(unnamed)).toMatchObject({ action: "failed", turnId });
    expect(await parent.peek()).toBe("idle");
  });

  test("a chat whose waiting Agent Steer is held rests once the person deletes their message", async () => {
    const { parent } = await parentWithChildren(0);
    const caller = await openChat({ beside: parent });
    await parent.steer(agentOf(caller, (await caller.claim())!));
    await parent.settleRefusal(unnamed);
    await parent.deleteQueued(await parent.send());
    expect(await parent.peek()).toBe("idle");
    expect(await parent.idle()).toMatchObject({ action: "settled" });
  });

  test("after a Stop, a later failure also holds what arrived in between", async () => {
    const { parent } = await parentWithChildren(0);
    const caller = await openChat({ beside: parent });
    const agent = agentOf(caller, (await caller.claim())!);
    await parent.stop();
    await parent.message(agent);
    expect(await parent.peek()).toBe("runnable");
    expect(await parent.settleRefusal(unnamed)).toMatchObject({ action: "failed" });
    expect(await parent.peek()).toBe("idle");
    await parent.message(agent);
    expect(await parent.peek()).toBe("runnable");
  });

  test("a chat that only holds input after a Stop is not failed", async () => {
    const { parent, children } = await parentWithChildren(1);
    await parent.stop();
    await parent.childResult(children[0]!.sessionId);
    expect(await parent.peek()).toBe("idle");
    expect(await parent.settleRefusal(unnamed)).toMatchObject({ action: "stale" });
    expect(await parent.status()).toBe("idle");
  });

  test("a refusal in a chat that had already failed drops only its update", async () => {
    const { parent, children } = await parentWithChildren(1);
    expect(await parent.childResult(children[0]!.sessionId)).toBeString();
    await parent.settleRefusal(unnamed);
    const bad = await parent.childResult(children[0]!.sessionId, "Newer");
    const error = await parent.claimError(new Set([bad]));
    expect(await parent.settleRefusal(error)).toMatchObject({ action: "refused" });
    expect((await parent.updates())[bad]).toBe("failed");
  });
});

test("a database failure while admitting an update drops nothing", async () => {
  const { parent, children } = await parentWithChildren(1);
  const id = await parent.childResult(children[0]!.sessionId);
  await expect(
    claimSessionWorkForAttempt(client.db, parent.workspaceId, {
      sessionId: parent.sessionId,
      workflowId: `session-${parent.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
      validatePendingSystemUpdateAuthority: async (tx) => {
        await tx.execute("do $$ begin raise exception 'busy' using errcode = '55P03'; end $$");
        return { action: "accept" };
      },
    }),
  ).rejects.toThrow();
  expect(await parent.updates()).toEqual({ [id]: "pending" });
  expect(await parent.runAll()).toHaveLength(1);
  expect(await parent.delivered()).toEqual([id]);
});

/** What the claim says when something other than the update is wrong. */
async function expectUnnamed(chat: Chat, ids: string[], run: () => Promise<unknown>) {
  const error = await run().then(
    () => null,
    (failure: unknown) => failure,
  );
  expect(error).not.toBeNull();
  expect(refusedSystemUpdate(error)).toBeNull();
  expect(await chat.settleRefusal(error)).toMatchObject({ action: "failed" });
  expect(await chat.updates()).toEqual(Object.fromEntries(ids.map((id) => [id, "pending"])));
}

describe("a problem that is not the update's never drops it", () => {
  for (const [name, cause] of [
    ["an aborted read", new DOMException("The operation was aborted", "AbortError")],
    ["a timeout", new DOMException("The operation timed out", "TimeoutError")],
    ["a lost connection", new TypeError("fetch failed")],
    ["a chat that is not found", new Error("Session not found")],
  ] as const) {
    test(`${name} while its authority is checked`, async () => {
      const { parent, children } = await parentWithChildren(1);
      const id = await parent.childResult(children[0]!.sessionId);
      await expectUnnamed(parent, [id], () =>
        parent.claim(new Set(), {
          validatePendingSystemUpdateAuthority: async () => {
            throw new Error("The update could not be checked", { cause });
          },
        }),
      );
    });
  }

  /** Changes rows as only a defect or an outside write could. */
  const corrupt = async (write: (tx: typeof shared.admin) => Promise<unknown>) =>
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await write(tx as unknown as typeof shared.admin);
    });

  for (const [kind, column] of [
    ["a child's result", "personal_connection_delegations"],
    ["a child's result", "mcp_account_bindings"],
    ["a goal continuation", "personal_connection_delegations"],
  ] as const) {
    test(`the chat's own stored accounts cannot be read (${column}), ${kind}`, async () => {
      const { parent, children } = await parentWithChildren(1, { goal: true });
      const id =
        kind === "a child's result"
          ? await parent.childResult(children[0]!.sessionId)
          : await parent.continueGoal();
      await corrupt(
        (tx) => tx`update session_turns
          set ${tx(column)} = '[{"serverId":"broken"}]'::jsonb
          where session_id = ${parent.sessionId}`,
      );
      await corrupt(
        (tx) => tx`update sessions set execution_context_turn_id =
            (select id from session_turns where session_id = ${parent.sessionId} limit 1)
          where id = ${parent.sessionId}`,
      );
      await expectUnnamed(parent, [id], () => parent.claim());
    });
  }

  test("two updates read together contradict each other", async () => {
    const { parent, children } = await parentWithChildren(1);
    const caller = await openChat({ beside: parent });
    const agent = agentOf(caller, (await caller.claim())!);
    // Someone else wrote last here, so neither continues that person's work.
    const [first] = await shared.admin<Array<{ id: string }>>`
      select id from session_turns where session_id = ${parent.sessionId}`;
    await parent.message(agent);
    const claimed = (await parent.claim())!;
    await parent.finish(claimed);
    await corrupt(
      (tx) => tx`update session_turns set initiating_human_subject_id = 'user:someone-else',
        initiator_subject_id = 'user:someone-else' where id = ${first!.id}`,
    );
    const lead = await parent.message(agent);
    const result = await parent.childResult(children[0]!.sessionId);
    await corrupt(async (tx) => {
      await tx`update session_system_updates
        set lineage = lineage || '{"connectionAuthoritySubjectId":"user:another"}'::jsonb
        where id = ${lead}`;
      await tx`update session_system_updates
        set lineage = session_system_updates.lineage || ${tx.json({ parentTurnId: claimed.turn.id })},
          subscription_authority = first.subscription_authority,
          mcp_account_bindings = first.mcp_account_bindings
        from session_system_updates first
        where session_system_updates.id = ${result} and first.id = ${lead}`;
    });
    const error = await parent.claim().then(
      () => null,
      (failure: unknown) => failure,
    );
    expect(String((error as Error | null)?.message)).toContain("does not match turn provenance");
    expect(refusedSystemUpdate(error)).toBeNull();
  });
});

describe("a child with nothing left tells its parent once", () => {
  async function childWithRefusedWork(options: { reported: boolean; output?: string }) {
    const { parent, children } = await parentWithChildren(1);
    const child = children[0]!;
    const first = (await child.claim())!;
    const grandchild = await openChat({ beside: child, createdBy: agentOf(child, first) });
    await child.finish(first, options.output);
    if (options.reported) {
      await child.idle();
      expect((await deliverNotices(parent)).map((row) => row.classification)).toEqual(["success"]);
    }
    const bad = await child.childResult(grandchild.sessionId);
    expect(await child.runAll(new Set([bad]))).toEqual(["refused"]);
    return { parent, child };
  }

  test("an answer it had not reported yet reaches the parent, once", async () => {
    const { parent, child } = await childWithRefusedWork({ reported: false });
    await child.idle();
    await child.idle();
    const notices = await deliverNotices(parent);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: "child_terminal_result",
      classification: "success",
      payload: { childSessionId: child.sessionId, status: "idle", finalAnswer: { text: "Done" } },
    });
    await child.idle();
    expect(await deliverNotices(parent)).toEqual([]);
  });

  for (const nothing of ["its answer was reported before", "it ended without an answer"] as const) {
    test(`it failed, when ${nothing}`, async () => {
      const { parent, child } = await childWithRefusedWork(
        nothing === "it ended without an answer"
          ? { reported: false, output: "" }
          : { reported: true },
      );
      await child.idle();
      await child.idle();
      const notices = await deliverNotices(parent);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        kind: "child_terminal_result",
        classification: "failure",
        payload: { childSessionId: child.sessionId, status: "failed" },
      });
      await child.idle();
      expect(await deliverNotices(parent)).toEqual([]);
    });
  }

  test("work it still completes afterwards is an ordinary result", async () => {
    const { parent, child } = await childWithRefusedWork({ reported: false });
    await child.send();
    await child.runAll();
    await child.idle();
    expect((await deliverNotices(parent)).map((row) => row.classification)).toEqual(["success"]);
  });
});
