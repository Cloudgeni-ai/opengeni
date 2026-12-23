import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { McpPersonalConnectionDelegation } from "@opengeni/contracts";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  addSessionSystemUpdate,
  appendSessionEvents,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  listSessionEvents,
  steerAgentSessionInTransaction,
  submitHumanPromptInTransaction,
  updateOrganizationMember,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "../src";

// Suspending a person cancels what waits in their own chats. Machine input for
// them in someone else's chat, or that arrives in theirs afterwards, still
// starts, without their own connections. Real PostgreSQL under the restricted
// runtime role, through the real suspension.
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
      '["sessions:read","sessions:control"]'::jsonb)`;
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
 * last, `github` given or not. */
async function idleChat(whose: "a colleague's" | "their own", github: "with" | "without") {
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
        { type: "turn.started", turnId: result.turn.id, payload: {} },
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
  /** Another of the person's agents Steers the chat. */
  const steer = async () => {
    const caller = await open(subjectId, null, false);
    await chat.transaction((tx) =>
      steerAgentSessionInTransaction(tx, {
        ...scope,
        targetSessionId: chat.sessionId,
        actor: {
          type: "agent_attempt",
          sessionId: caller.sessionId,
          turnId: caller.first.turn.id,
          attemptId: caller.first.attemptId,
          executionGeneration: caller.first.turn.executionGeneration,
        },
        operationKey: crypto.randomUUID(),
        instruction: "Check the repository again",
      }),
    );
  };
  /** A child chat that the person's turn in this chat created has ended. */
  const childResult = async () => {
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
        parentTurnId: chat.first.turn.id,
      },
      personalConnectionDelegations: chat.first.turn.personalConnectionDelegations,
    });
  };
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
  const blocked = async () =>
    (await listSessionEvents(client.db, scope.workspaceId, chat.sessionId)).filter(
      (event) =>
        event.type === "session.status.changed" &&
        (event.payload as { status?: string }).status === "requires_action",
    );
  return { ...chat, subjectId, github: own, steer, childResult, suspend, blocked };
}

describe("machine input for a person who is then suspended", () => {
  for (const github of ["with", "without"] as const) {
    test(`an Agent Steer in a colleague's chat starts, last used ${github} their GitHub`, async () => {
      const chat = await idleChat("a colleague's", github);
      await chat.steer();
      await chat.suspend();
      const { turn } = await chat.claim();
      expect(turn).toMatchObject({
        source: "system",
        initiatingHumanSubjectId: chat.subjectId,
        personalConnectionDelegations: [],
      });
      expect(await chat.blocked()).toEqual([]);
    });

    test(`a child's result in a colleague's chat starts, last used ${github} their GitHub`, async () => {
      const chat = await idleChat("a colleague's", github);
      await chat.childResult();
      await chat.suspend();
      const { turn } = await chat.claim();
      expect(turn).toMatchObject({ source: "system", initiatingHumanSubjectId: chat.subjectId });
      expect(await chat.blocked()).toEqual([]);
    });

    test(`a child's result after the suspension starts in their own chat, last used ${github} their GitHub`, async () => {
      const chat = await idleChat("their own", github);
      await chat.suspend();
      await chat.childResult();
      const { turn } = await chat.claim();
      expect(turn).toMatchObject({ source: "system", initiatingHumanSubjectId: chat.subjectId });
      expect(await chat.blocked()).toEqual([]);
    });
  }

  test("a person who keeps their access keeps their GitHub", async () => {
    const chat = await idleChat("a colleague's", "with");
    await chat.steer();
    expect((await chat.claim()).turn.personalConnectionDelegations).toEqual([chat.github]);
  });
});
