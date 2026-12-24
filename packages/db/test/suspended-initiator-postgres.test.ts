import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  OPEN_SUFFIX_RUN_STATE_BLOB,
  type McpPersonalConnectionDelegation,
} from "@opengeni/contracts";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  acceptSessionApprovalDecision,
  addSessionSystemUpdate,
  appendSessionEvents,
  applySessionTurnSettlement,
  attachOpenSuffixToPendingToolCalls,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  failSessionWorkBeforeAttemptClaim,
  listSessionEvents,
  listSessionSystemUpdatesForTurn,
  materializeGoalContinuation,
  refusedSystemUpdate,
  registerPendingSessionToolCall,
  removeWorkspaceMember,
  sendAgentMessageInTransaction,
  steerAgentSessionInTransaction,
  submitHumanPromptInTransaction,
  updateOrganizationMember,
  upsertSessionGoal,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "../src";

// Suspending a person cancels what waits in their own chats. An agent's message
// or Steer sent for them is direction in their name, so it is refused. A child's
// result or a goal still runs, without their own connections. Real PostgreSQL
// under the restricted runtime role, through the real suspension.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("suspended-initiator");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  // Accepting a person's connection resolves its digest in the product schema.
  await shared.admin.unsafe(`alter extension pgcrypto set schema ${shared.schema}`);
  client = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Transaction = Parameters<typeof submitHumanPromptInTransaction>[0];
type GitHub = McpPersonalConnectionDelegation;
type Scope = { accountId: string; workspaceId: string };

const repository = {
  kind: "repository",
  provider: "github",
  connectionType: "github_personal",
  uri: "https://github.com/octocat/private-repository",
  ref: "main",
  access: "read",
  repositoryId: "1",
  credentialBindingId: crypto.randomUUID(),
};

async function addMember({ accountId, workspaceId }: Scope, role: "owner" | "member") {
  const subjectId = `user:${crypto.randomUUID()}`;
  const [personal] = await shared.admin`insert into workspaces (account_id, name)
    values (${accountId}, ${`personal-${subjectId}`}) returning id`;
  const [membership] = await shared.admin<Array<{ id: string }>>`insert into
      organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
    values (${accountId}, ${subjectId}, ${role}, 'active', ${personal!.id}, 1) returning id`;
  await shared.admin`insert into workspace_memberships
      (account_id, workspace_id, subject_id, role, permissions)
    values (${accountId}, ${workspaceId}, ${subjectId}, ${role},
      '["sessions:read","sessions:control","workspace:admin"]'::jsonb)`;
  return { subjectId, membershipId: membership!.id };
}

async function connectGitHub(scope: Scope, ownerSubjectId: string): Promise<GitHub> {
  const connectionId = crypto.randomUUID();
  await shared.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${scope.accountId}, true),
      set_config('opengeni.workspace_id', ${scope.workspaceId}, true),
      set_config('opengeni.subject_id', ${ownerSubjectId}, true)`;
    await tx`insert into connections
      (id, account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted)
      values (${connectionId}, ${scope.accountId}, ${scope.workspaceId}, ${ownerSubjectId},
        'github.com', 'oauth2', 'test-only')`;
  });
  return {
    serverId: "github:personal",
    connectionId,
    originWorkspaceId: scope.workspaceId,
    ownerSubjectId,
    providerDomain: "github.com",
    kind: "oauth2",
    connectionType: "github_personal",
    personalGitHubRepositorySelection: {
      credentialBindingId: repository.credentialBindingId,
      connectionAuthorityGeneration: 1,
      selectionGeneration: 1,
      repositories: [
        {
          repositoryId: repository.repositoryId,
          fullName: "octocat/private-repository",
          canonicalUrl: repository.uri,
          ref: repository.ref,
          access: "read",
          selectionGeneration: 1,
        },
      ],
    },
  };
}

/** An idle chat of `whose`, with the person's repository, where the person wrote
 * last, `github` given or not. Without a `receiving` context, a result runs on
 * the connections it carries itself instead of those of that last message. */
async function idleChat(
  whose: "a colleague's" | "their own",
  github: "with" | "without",
  receiving = true,
) {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "suspended-initiator",
    accountExternalId: id,
    accountName: "Suspended initiator",
    workspaceExternalSource: "suspended-initiator",
    workspaceExternalId: id,
    workspaceName: "Suspended initiator",
    subjectId: `user:${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  await shared.admin`insert into session_tenancy_activations
      (account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${scope.accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  const owner = await addMember(scope, "owner");
  const person = await addMember(scope, "member");
  const { subjectId } = person;
  const own = await connectGitHub(scope, subjectId);
  const open = async (createdBy: string, given: GitHub | null, hasRepository: boolean) => {
    const { id: sessionId } = await createSession(client.db, {
      ...scope,
      initialMessage: "Start",
      createdBy: { kind: "subject", subjectId: createdBy },
      resources: [],
      metadata: {},
      model: "default-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    if (hasRepository)
      await shared.admin`update sessions set resources = ${shared.admin.json([repository])}
        where id = ${sessionId}`;
    const transaction = async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
      await withWorkspaceSubjectSessionActivityRls(client.db, scope.workspaceId, subjectId, (db) =>
        db.transaction((tx) => run(tx as unknown as Transaction)),
      );
    await transaction((tx) =>
      submitHumanPromptInTransaction(tx, {
        ...scope,
        sessionId,
        subjectId,
        actor: { type: "human", subjectId },
        personalConnectionDelegations: given ? [given] : [],
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text: "Look at the repository",
        resources: [],
        reasoningEffortFallback: "medium",
        source: "user",
      }),
    );
    const claim = async () => {
      const attemptId = crypto.randomUUID();
      const result = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
        sessionId,
        workflowId: `session-${sessionId}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (result.action !== "claimed") throw new Error(`Not claimed: ${result.reason}`);
      await appendSessionEvents(client.db, scope.workspaceId, sessionId, [
        {
          type: "turn.started",
          turnId: result.turn.id,
          ...(receiving ? { turnAttemptId: attemptId } : {}),
          payload: {},
        },
      ]);
      return { turn: result.turn, attemptId };
    };
    return { sessionId, transaction, claim, first: await claim() };
  };
  const chat = await open(
    whose === "their own" ? subjectId : owner.subjectId,
    github === "with" ? own : null,
    true,
  );
  await applySessionTurnSettlement(client.db, scope.workspaceId, {
    sessionId: chat.sessionId,
    turnId: chat.first.turn.id,
    triggerEventId: chat.first.turn.triggerEventId,
    attemptId: chat.first.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: {} }],
  });
  /** Another of the person's agents writes to the chat, or Steers it. */
  const direct = async (kind: "message" | "Steer") => {
    const caller = await open(subjectId, null, false);
    const input = {
      ...scope,
      targetSessionId: chat.sessionId,
      actor: {
        type: "agent_attempt" as const,
        sessionId: caller.sessionId,
        turnId: caller.first.turn.id,
        attemptId: caller.first.attemptId,
        executionGeneration: caller.first.turn.executionGeneration,
      },
      operationKey: crypto.randomUUID(),
    };
    const text = "Check the repository again";
    return await chat.transaction(async (tx) =>
      kind === "Steer"
        ? (await steerAgentSessionInTransaction(tx, { ...input, instruction: text })).updateId
        : (await sendAgentMessageInTransaction(tx, { ...input, text })).updateId,
    );
  };
  /** The next continuation of a goal the person set in the chat. */
  const continueGoal = async () => {
    await upsertSessionGoal(client.db, {
      ...scope,
      sessionId: chat.sessionId,
      text: "Finish the job",
      createdBy: "api",
      mutationPolicy: "preserve_intent",
    });
    expect(
      await materializeGoalContinuation(client.db, {
        ...scope,
        sessionId: chat.sessionId,
        workflowId: `session-${chat.sessionId}`,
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
  };
  /** A child chat that the person's turn in this chat created has ended. */
  const childResult = async (parent = chat.first.turn) => {
    const childSessionId = crypto.randomUUID();
    await addSessionSystemUpdate(client.db, {
      ...scope,
      sessionId: chat.sessionId,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `result:${childSessionId}`,
      summary: "Child finished",
      payload: { type: "child_terminal_result", childSessionId, status: "idle" },
      lineage: {
        parentSessionId: chat.sessionId,
        childSessionId,
        parentTurnId: parent.id,
      },
      personalConnectionDelegations: parent.personalConnectionDelegations,
    });
  };
  /** The colleague writes in their chat. */
  const colleagueWrites = async () =>
    await withWorkspaceSubjectSessionActivityRls(
      client.db,
      scope.workspaceId,
      owner.subjectId,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as Transaction, {
            ...scope,
            sessionId: chat.sessionId,
            subjectId: owner.subjectId,
            actor: { type: "human", subjectId: owner.subjectId },
            personalConnectionDelegations: [],
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "Prepare the release",
            resources: [],
            reasoningEffortFallback: "medium",
            source: "user",
          }),
        ),
    );
  /** The colleague's turn waits for an approval; `resume` approves and claims
   * it, and `attach` takes in what is pending, as the worker does once the
   * approved call has its result. */
  const colleagueTurnWaits = async () => {
    await colleagueWrites();
    const { turn, attemptId } = await chat.claim();
    const { sessionId } = chat;
    const callId = `call-${crypto.randomUUID()}`;
    const identity = { ...scope, sessionId, turnId: turn.id, attemptId };
    const callItem = {
      type: "function_call",
      name: "gated",
      callId,
      status: "completed",
      arguments: "{}",
    };
    await registerPendingSessionToolCall(client.db, {
      ...identity,
      executionGeneration: turn.executionGeneration,
      callId,
      callType: "function_call",
      callItem,
    });
    await attachOpenSuffixToPendingToolCalls(client.db, {
      ...identity,
      executionGeneration: turn.executionGeneration,
      members: [{ callId, interruptionKind: "approval", reasoningItems: [] }],
    });
    const approval = { id: callId, name: "gated", rawItem: callItem };
    await applySessionTurnSettlement(client.db, scope.workspaceId, {
      sessionId,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turn.id,
      events: [{ type: "session.requiresAction", payload: { approvals: [approval] } }],
      runState: { serializedRunState: OPEN_SUFFIX_RUN_STATE_BLOB, pendingApprovals: [approval] },
    });
    const resume = async () => {
      const accepted = await acceptSessionApprovalDecision(client.db, {
        ...scope,
        sessionId,
        subjectId: owner.subjectId,
        payload: { approvalId: callId, decision: "approve" },
      });
      if (accepted.action !== "accepted") throw new Error(`Not approved: ${accepted.action}`);
      const input = {
        sessionId,
        workflowId: `session-${sessionId}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "approval" as const, triggerEventId: accepted.event.id },
      };
      expect(await claimSessionWorkForAttempt(client.db, scope.workspaceId, input)).toMatchObject({
        action: "claimed",
        turn: { id: turn.id },
      });
      const attach = async () =>
        await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
          ...input,
          attachPendingUpdatesToRunningAttempt: true,
        });
      const received = async () =>
        (
          await listSessionSystemUpdatesForTurn(client.db, scope.workspaceId, sessionId, turn.id)
        ).map(({ kind }) => kind);
      return { turnId: turn.id, attach, received };
    };
    return { turn, resume };
  };
  const dropped = async () =>
    (await listSessionEvents(client.db, scope.workspaceId, chat.sessionId))
      .filter((event) => event.type === "system.update.cancelled")
      .map((event) => ({ payload: event.payload, turnId: event.turnId }));
  const suspend = async () =>
    expect(
      await updateOrganizationMember(client.db, {
        organizationId: scope.accountId,
        actorSubjectId: owner.subjectId,
        operationId: crypto.randomUUID(),
        membershipId: person.membershipId,
        transition: {
          kind: "suspend",
          expectedAuthorizationRevision: 1,
          operationId: crypto.randomUUID(),
        },
      }),
    ).toMatchObject({ status: "suspended" });
  const remove = async () =>
    expect(
      await removeWorkspaceMember(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        actorSubjectId: owner.subjectId,
        targetSubjectId: person.subjectId,
      }),
    ).toBe(true);
  const blocked = async () =>
    (await listSessionEvents(client.db, scope.workspaceId, chat.sessionId)).filter(
      (event) =>
        event.type === "session.status.changed" &&
        (event.payload as { status?: string }).status === "requires_action",
    );
  const updates = async () =>
    await shared.admin<Array<{ id: string; state: string }>>`
      select id, state from session_system_updates where session_id = ${chat.sessionId}
      order by created_at, id`;
  /** What the workflow does with a claim refused for good. */
  const settle = async (error: unknown) => {
    const refusedUpdate = refusedSystemUpdate(error);
    return await failSessionWorkBeforeAttemptClaim(client.db, scope.workspaceId, {
      accountId: scope.accountId,
      sessionId: chat.sessionId,
      workflowId: `session-${chat.sessionId}`,
      trigger: { kind: "next" },
      error: "Agent turn admission failed before attempt claim.",
      admissionFailure: {
        disposition: "permanent",
        code: "claim_invariant",
        errorClass: (error as Error).constructor.name,
      },
      ...(refusedUpdate ? { refusedUpdate } : {}),
    });
  };
  /** The chat fails while an agent's Steer waits, which holds the Steer until
   * a person has written. */
  const heldSteer = async () => {
    const steerId = await direct("Steer");
    expect(await settle(new Error("The chat can't be read"))).toMatchObject({ action: "failed" });
    return steerId;
  };
  return {
    ...chat,
    ...scope,
    owner,
    subjectId,
    github: own,
    direct,
    heldSteer,
    childResult,
    continueGoal,
    colleagueWrites,
    colleagueTurnWaits,
    dropped,
    suspend,
    remove,
    blocked,
    updates,
    settle,
  };
}

const failureOf = async (run: Promise<unknown>) =>
  await run.then(
    () => {
      throw new Error("The claim was not refused");
    },
    (error: unknown) => error,
  );

describe("machine input for a person who is then suspended", () => {
  for (const github of ["with", "without"] as const) {
    for (const kind of ["message", "Steer"] as const) {
      test(`an agent's ${kind} in a colleague's chat is refused, last used ${github} their GitHub`, async () => {
        const chat = await idleChat("a colleague's", github);
        const id = await chat.direct(kind);
        await chat.suspend();
        const error = await failureOf(chat.claim());
        expect(refusedSystemUpdate(error)?.id).toBe(id);
        expect(await chat.settle(error)).toMatchObject({ action: "refused" });
        expect((await chat.updates()).map((row) => [row.id, row.state])).toEqual([[id, "failed"]]);
        const events = await listSessionEvents(client.db, chat.workspaceId, chat.sessionId);
        expect(
          events.filter((event) => event.type === "system.update.cancelled").map((e) => e.payload),
        ).toMatchObject([
          {
            reason: "admission_refused",
            errorClass: "MessageSenderLeftWorkspaceError",
            updateIds: [id],
          },
        ]);
        expect(await chat.blocked()).toEqual([]);
        // The rest of the chat goes on.
        await chat.childResult();
        expect((await chat.claim()).turn.source).toBe("system");
      });
    }

    for (const whose of ["a colleague's", "their own"] as const) {
      test(`a child's result in ${whose} chat runs with nothing of theirs, last used ${github} their GitHub`, async () => {
        const chat = await idleChat(whose, github);
        // Suspending cancels what already waits in the person's own chats.
        if (whose === "a colleague's") await chat.childResult();
        await chat.suspend();
        if (whose === "their own") await chat.childResult();
        expect((await chat.claim()).turn).toMatchObject({
          source: "system",
          initiatingHumanSubjectId: chat.subjectId,
          personalConnectionDelegations: [],
        });
        expect(await chat.blocked()).toEqual([]);
      });
    }

    test(`a goal in a colleague's chat goes on with nothing of theirs, last used ${github} their GitHub`, async () => {
      const chat = await idleChat("a colleague's", github);
      await chat.continueGoal();
      await chat.suspend();
      expect((await chat.claim()).turn).toMatchObject({
        source: "goal",
        personalConnectionDelegations: [],
      });
      expect(await chat.blocked()).toEqual([]);
    });
  }

  for (const receiving of [true, false]) {
    test(`their own connector account is left out too, a shared one stays, ${receiving ? "after" : "without"} their last message`, async () => {
      const chat = await idleChat("a colleague's", "with", receiving);
      await chat.childResult();
      const account = (subjectScope: "subject" | "workspace", letter: string) => {
        const connectionId = crypto.randomUUID();
        return {
          serverId: `account-${letter.repeat(64)}`,
          canonicalServerId: `mail-${letter}`,
          connectionId,
          originWorkspaceId: chat.workspaceId,
          subjectScope,
          ownerSubjectId: subjectScope === "subject" ? chat.subjectId : null,
          accountLabel: "Accepted account",
          providerDomain: "mail.test",
          kind: "oauth2",
          connectionRef: {
            connectionId,
            subjectScope,
            providerDomain: "mail.test",
            kind: "oauth2",
          },
          connectionAuthorityGeneration: 1,
        };
      };
      const own = account("subject", "a");
      const sharedAccount = account("workspace", "b");
      const bindings = shared.admin.json([own, sharedAccount]);
      await shared.admin`insert into connections
        (id, account_id, workspace_id, provider_domain, kind, credential_encrypted)
      values (${sharedAccount.connectionId}, ${chat.accountId}, ${chat.workspaceId},
        'mail.test', 'oauth2', 'test-only')`;
      await shared.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update session_turns set mcp_account_bindings = ${bindings}
        where session_id = ${chat.sessionId}`;
        await tx`update session_system_updates set mcp_account_bindings = ${bindings}
        where session_id = ${chat.sessionId}`;
      });
      await chat.suspend();
      await chat.claim();
      const turns = await shared.admin<Array<{ bindings: Array<{ serverId: string }> }>>`
      select mcp_account_bindings as bindings from session_turns
      where session_id = ${chat.sessionId} order by created_at desc limit 1`;
      expect(turns[0]!.bindings.map(({ serverId }) => serverId)).toEqual([sharedAccount.serverId]);
    });
  }

  for (const kind of ["message", "Steer"] as const) {
    test(`an agent's ${kind} for a person who keeps their access runs with their GitHub`, async () => {
      const chat = await idleChat("a colleague's", "with");
      await chat.direct(kind);
      expect((await chat.claim()).turn.personalConnectionDelegations).toEqual([chat.github]);
    });
  }
});

test.each(["message", "Steer"] as const)(
  "an agent's %s for a person removed from only the workspace is refused, and the chat goes on",
  async (kind) => {
    const chat = await idleChat("a colleague's", "without");
    const id = await chat.direct(kind);
    await chat.remove();
    const error = await failureOf(chat.claim());
    expect(refusedSystemUpdate(error)?.id).toBe(id);
    expect(await chat.settle(error)).toMatchObject({ action: "refused" });
    await chat.childResult();
    expect((await chat.claim()).turn.source).toBe("system");
  },
);

describe("an agent's message for a suspended person reaches a colleague's turn", () => {
  const refusal = (id: string) => ({
    payload: {
      reason: "admission_refused",
      errorClass: "MessageSenderLeftWorkspaceError",
      updateIds: [id],
    },
    turnId: null,
  });

  for (const kind of ["message", "Steer"] as const) {
    test(`a turn that already runs drops the ${kind}, takes in the rest and goes on`, async () => {
      const chat = await idleChat("a colleague's", "without");
      // A Steer ends a waiting turn, so only one held since before is still
      // pending when that turn goes on.
      const held = kind === "Steer" ? await chat.heldSteer() : null;
      const { turn, resume } = await chat.colleagueTurnWaits();
      const id = held ?? (await chat.direct(kind));
      await chat.childResult(turn);
      await chat.suspend();
      const running = await resume();
      const refused = {
        id,
        kind: kind === "Steer" ? "agent_steer_instruction" : "agent_message",
        errorClass: "MessageSenderLeftWorkspaceError",
      };
      expect(await running.attach()).toMatchObject({
        action: "claimed",
        turn: { id: running.turnId },
        refusedUpdates: [refused],
      });
      expect(await running.received()).toEqual(["child_terminal_result"]);
      expect(await chat.dropped()).toMatchObject([refusal(id)]);
      // The same attempt again changes nothing.
      const again = await running.attach();
      expect(again).toMatchObject({ action: "claimed", turn: { id: running.turnId } });
      expect(again).not.toHaveProperty("refusedUpdates");
      expect(await running.received()).toEqual(["child_terminal_result"]);
      expect(await chat.dropped()).toHaveLength(1);
      expect(await chat.blocked()).toEqual([]);
    });
  }

  test("a turn that already runs drops a held Steer when nothing else is pending", async () => {
    const chat = await idleChat("a colleague's", "without");
    const id = await chat.heldSteer();
    const { resume } = await chat.colleagueTurnWaits();
    await chat.suspend();
    const running = await resume();
    expect(await running.attach()).toMatchObject({
      action: "claimed",
      turn: { id: running.turnId },
      refusedUpdates: [{ id, kind: "agent_steer_instruction" }],
    });
    expect(await running.received()).toEqual([]);
    expect(await chat.dropped()).toMatchObject([refusal(id)]);
    expect(await chat.blocked()).toEqual([]);
  });

  test("the sender's update ends the same way whether or not the turn already runs", async () => {
    const endings: unknown[] = [];
    for (const runs of [true, false]) {
      const chat = await idleChat("a colleague's", "without");
      const waiting = runs ? await chat.colleagueTurnWaits() : null;
      const id = await chat.direct("message");
      await chat.suspend();
      if (waiting) await (await waiting.resume()).attach();
      else await chat.settle(await failureOf(chat.claim()));
      const [ending] = await chat.dropped();
      const { members, updateIds, ...rest } = ending!.payload as {
        members: Array<Record<string, unknown>>;
        updateIds: string[];
      };
      expect(updateIds).toEqual([id]);
      endings.push({
        ...rest,
        turnId: ending!.turnId,
        member: Object.keys(members[0]!).sort(),
        states: (await chat.updates()).map(({ state }) => state),
      });
    }
    expect(endings[0]).toEqual(endings[1]);
  });

  test("a colleague's queued message runs once the claim has dropped it", async () => {
    const chat = await idleChat("a colleague's", "without");
    const id = await chat.direct("message");
    await chat.colleagueWrites();
    await chat.suspend();
    const error = await failureOf(chat.claim());
    expect(await chat.settle(error)).toMatchObject({ action: "refused" });
    expect((await chat.claim()).turn).toMatchObject({
      source: "user",
      initiatingHumanSubjectId: chat.owner.subjectId,
    });
    expect(await chat.dropped()).toMatchObject([refusal(id)]);
    expect(await chat.blocked()).toEqual([]);
  });
});

test.each([
  ["after", true],
  ["without", false],
] as const)(
  "a private chat's owner who is not the person an update names doesn't blame the update, %s their last message",
  async (_, receiving) => {
    const chat = await idleChat("a colleague's", "without", receiving);
    await chat.childResult();
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set visibility = 'user_private',
        owner_subject_id = ${chat.owner.subjectId},
        owner_organization_membership_id = ${chat.owner.membershipId}
      where id = ${chat.sessionId}`;
    });
    const error = await failureOf(chat.claim());
    expect(String((error as Error).message)).toContain("does not match the session owner");
    expect(refusedSystemUpdate(error)).toBeNull();
  },
);

// A migration with a later number may have changed the function first.
test.each(["as it is", "with another rule"] as const)(
  "migration 2136 only adds its own rule to the claim's function, %s",
  async (before) => {
    const migration = await readFile(
      new URL("../drizzle/2136_removed_person_work_goes_on.sql", import.meta.url),
      "utf8",
    );
    const rolledBack = new Error("rolled back");
    await shared.admin
      .begin(async (tx) => {
        const definition = async () => {
          const [row] = await tx<Array<{ definition: string }>>`select pg_get_functiondef(
            'prepare_session_attempt_personal_document_reads(uuid,uuid,uuid,uuid)'::regprocedure
          ) as definition`;
          return row!.definition;
        };
        const once = (text: string, part: string | RegExp, by: string) => {
          expect(text.split(part)).toHaveLength(2);
          return text.replace(part, () => by);
        };
        let expected = await definition();
        if (before === "with another rule") {
          const place =
            "      IF member_row.personal_workspace_id IS DISTINCT FROM p_workspace_id THEN\n";
          expected = once(expected, place, `      -- Another rule.\n${place}`);
        }
        const without = once(
          expected,
          / {10}-- Work that was left goes on[^]*?\n {10}END IF;\n/,
          "",
        );
        expect(without).not.toContain("'compaction'");
        await tx.unsafe(without);
        expect(await definition()).toBe(without);
        await tx.unsafe(migration);
        expect(await definition()).toBe(expected);
        throw rolledBack;
      })
      .catch((error: unknown) => {
        if (error !== rolledBack) throw error;
      });
  },
);
