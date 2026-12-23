// Work a person left behind goes on in a colleague's chat without anything of
// theirs, also when the chat uses their own GitHub repository: resolving that
// repository for someone who has left refuses the whole resolution. Every
// account here comes from the real resolution and a complete GitHub connection,
// and the same chat with the person still there is the control.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  addSessionSystemUpdate,
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getPersonalGitHubRepositorySelectionState,
  getSessionTurnMcpAccountBindings,
  getSessionTurnPersonalConnectionDelegations,
  materializeGoalContinuation,
  persistProviderOAuthConnection,
  removeWorkspaceMember,
  replacePersonalGitHubRepositorySelections,
  requestSessionCompaction,
  updateOrganizationMember,
  upsertSessionGoal,
  type DbClient,
} from "@opengeni/db";
import { acceptSessionUserMessageWithOutcome } from "../src/domain/sessions/accept-message";
import { resolveContinuedConnectionAccounts } from "../src/domain/session-connection-accounts";

const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("core-person-left-connection-accounts");
  if (!shared) {
    if (realDb) throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const work = ["child result", "child result of a turn that never started", "goal", "compaction"];

/** A colleague's chat with the person's GitHub repository, their own mail
 * account and a shared wiki, where the person wrote last. */
async function chat() {
  const sql = shared!.admin;
  const db = client!.db;
  const row = async (query: Promise<readonly unknown[]>) => ((await query)[0] as { id: string }).id;
  const accountId = await row(
    sql`insert into managed_accounts (name) values ('person left') returning id`,
  );
  const workspace = async (name: string) => {
    const id = await row(
      sql`insert into workspaces (account_id, name) values (${accountId}, ${name}) returning id`,
    );
    await sql`insert into workspace_inference_controls (workspace_id, account_id)
      values (${id}, ${accountId})`;
    return id;
  };
  const workspaceId = await workspace("shared");
  const scope = { accountId, workspaceId };
  const member = async (role: "owner" | "member") => {
    const subjectId = `user:${crypto.randomUUID()}`;
    const personal = await workspace("personal");
    const membershipId = await row(sql`insert into organization_memberships
        (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
      values (${accountId}, ${subjectId}, ${role}, 'active', ${personal}, 1) returning id`);
    await sql`insert into workspace_memberships
        (account_id, workspace_id, subject_id, role, permissions)
      values (${accountId}, ${workspaceId}, ${subjectId}, ${role},
        '["sessions:read","sessions:control","workspace:admin"]'::jsonb)`;
    return { subjectId, membershipId };
  };
  const colleague = await member("owner");
  const person = await member("member");
  const { subjectId } = person;

  const now = new Date().toISOString();
  const credentialBindingId = crypto.randomUUID();
  const github = await persistProviderOAuthConnection(db, {
    ...scope,
    subjectId,
    visibleToSubjectId: subjectId,
    providerDomain: "github.com",
    kind: "oauth2",
    status: "active",
    credentialEncrypted: "test-ciphertext-never-resolved",
    grantedScopes: ["repo"],
    expiresAt: null,
    metadata: {
      credentialRole: "opengeni_github_personal",
      providerFamily: "github",
      providerPrincipalId: "1234567",
      githubUserId: "1234567",
      githubLogin: "octocat",
      oauthEnvironment: "test",
      oauthClientMarker: "a".repeat(32),
      credentialBindingId,
      connectedAt: now,
      lastVerifiedAt: now,
    },
    createdBySubjectId: subjectId,
    updatedBySubjectId: subjectId,
    credentialRole: "opengeni_github_personal",
    providerFamily: "github",
    providerPrincipalId: "1234567",
  });
  if (!github) throw new Error("GitHub was not connected");
  const connection = { accountId, originWorkspaceId: workspaceId, subjectId };
  const head = await getPersonalGitHubRepositorySelectionState(db, {
    ...connection,
    connectionId: github.id,
  });
  const repository = {
    repositoryId: "1",
    fullName: "octocat/private-repository",
    canonicalUrl: "https://github.com/octocat/private-repository",
    defaultBranch: "main",
    visibility: "private" as const,
    private: true,
    archived: false,
    disabled: false,
    permissions: { pull: true, push: true, admin: false, maintain: false, triage: false },
    selectedAccess: "write" as const,
    lastVerifiedAt: now,
  };
  await replacePersonalGitHubRepositorySelections(db, {
    ...connection,
    connectionId: github.id,
    expectedConnectionAuthorityGeneration: head!.connectionAuthorityGeneration,
    expectedSelectionGeneration: 0,
    idempotencyKey: crypto.randomUUID(),
    repositories: [repository],
  });
  const account = async (owner: string | null, providerDomain: string) =>
    await sql.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${accountId}, true),
        set_config('opengeni.workspace_id', ${workspaceId}, true),
        set_config('opengeni.subject_id', ${owner ?? ""}, true)`;
      return await row(tx`insert into connections
          (account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted)
        values (${accountId}, ${workspaceId}, ${owner}, ${providerDomain}, 'oauth2',
          'fixture-ciphertext') returning id`);
    });
  const mail = await account(subjectId, "mail.example.test");
  const wiki = await account(null, "wiki.example.test");
  const settings = testSettings({
    sandboxBackend: "none",
    githubPersonalOauthEnabled: true,
    mcpServers: [
      {
        id: "mail",
        url: "https://mail.example.test/mcp",
        cacheToolsList: false,
        connectionRef: { providerDomain: "mail.example.test", kind: "oauth2" },
      },
      {
        id: "wiki",
        url: "https://wiki.example.test/mcp",
        cacheToolsList: false,
        connectionRef: {
          providerDomain: "wiki.example.test",
          kind: "oauth2",
          connectionId: wiki,
          subjectScope: "workspace",
        },
      },
    ],
  });
  const { id: sessionId } = await createSession(db, {
    ...scope,
    subjectId: colleague.subjectId,
    initialMessage: "Start",
    resources: [
      {
        kind: "repository",
        uri: repository.canonicalUrl,
        ref: "main",
        provider: "github",
        connectionType: "github_personal",
        credentialBindingId,
        repositoryId: repository.repositoryId,
        access: "write",
      },
    ],
    tools: [
      { kind: "mcp", id: "mail" },
      { kind: "mcp", id: "wiki" },
    ],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const claim = async () => {
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
      resolveContinuedConnectionAccounts: async (tx, input) =>
        await resolveContinuedConnectionAccounts({
          db: tx,
          settings,
          ...scope,
          sessionId: input.sessionId,
          intent: input.intent,
          claimedSession: input.session,
        }),
    });
    if (claimed.action !== "claimed") throw new Error(`Not claimed: ${claimed.reason}`);
    return { turn: claimed.turn, attemptId };
  };
  const accounts = async (turnId: string) => ({
    own: (await getSessionTurnPersonalConnectionDelegations(db, workspaceId, sessionId, turnId))
      .map(({ connectionId }) => connectionId)
      .sort(),
    connectors: ((await getSessionTurnMcpAccountBindings(db, workspaceId, sessionId, turnId)) ?? [])
      .map(({ connectionId }) => connectionId)
      .sort(),
  });
  const { turn: sent } = await acceptSessionUserMessageWithOutcome(
    {
      settings,
      db,
      bus: new MemoryEventBus(),
      workflowClient: { wakeSessionWorkflow: async () => {} },
      objectStorage: null,
    },
    { ...scope, subjectId, permissions: ["admin"], principalKind: "human_session" },
    workspaceId,
    sessionId,
    { text: "Work", clientEventId: crypto.randomUUID(), delivery: "send" },
  );
  const first = await claim();
  const finish = async (started: boolean) => {
    for (const running of started ? [true, false] : [false])
      await applySessionTurnSettlement(db, workspaceId, {
        sessionId,
        turnId: first.turn.id,
        triggerEventId: first.turn.triggerEventId,
        attemptId: first.attemptId,
        turnStatus: running ? "running" : "completed",
        sessionStatus: running ? "running" : "idle",
        activeTurnId: running ? first.turn.id : null,
        events: running ? [{ type: "turn.started", payload: { turnId: first.turn.id } }] : [],
      });
  };
  const leaveBehind = async (kind: string) => {
    await finish(kind !== "child result of a turn that never started");
    if (kind === "compaction") return await requestSessionCompaction(db, workspaceId, sessionId);
    if (kind === "goal") {
      await upsertSessionGoal(db, {
        ...scope,
        sessionId,
        text: "Finish the job",
        createdBy: "api",
        mutationPolicy: "preserve_intent",
      });
      return await materializeGoalContinuation(db, {
        ...scope,
        sessionId,
        workflowId: `session-${sessionId}`,
        budgetBlocked: null,
        policy: {
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          tools: [],
          sandboxBackend: "none",
        },
        prompt: () => "Continue",
      });
    }
    const childSessionId = crypto.randomUUID();
    return await addSessionSystemUpdate(db, {
      ...scope,
      sessionId,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `child_terminal_result:${childSessionId}`,
      summary: "Child finished",
      lineage: { parentTurnId: sent.id, parentSessionId: sessionId, childSessionId },
      payload: { type: "child_terminal_result", childSessionId, status: "idle" },
      mcpAccountBindings: await getSessionTurnMcpAccountBindings(
        db,
        workspaceId,
        sessionId,
        sent.id,
      ),
      personalConnectionDelegations: await getSessionTurnPersonalConnectionDelegations(
        db,
        workspaceId,
        sessionId,
        sent.id,
      ),
    });
  };
  const suspend = async () =>
    expect(
      await updateOrganizationMember(db, {
        organizationId: accountId,
        actorSubjectId: colleague.subjectId,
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
      await removeWorkspaceMember(db, {
        ...scope,
        actorSubjectId: colleague.subjectId,
        targetSubjectId: subjectId,
      }),
    ).toBe(true);
  const leave = { suspended: suspend, "removed from the workspace": remove };
  return { subjectId, github: github.id, mail, wiki, first, claim, accounts, leaveBehind, leave };
}

describe.skipIf(!realDb)("work in a colleague's chat that uses a person's own repository", () => {
  for (const kind of work) {
    test(`${kind}: runs with their accounts while they are there`, async () => {
      const w = await chat();
      const theirs = {
        own: [w.github, w.mail].sort(),
        connectors: [w.mail, w.wiki].sort(),
      };
      expect(await w.accounts(w.first.turn.id)).toEqual(theirs);
      await w.leaveBehind(kind);
      const { turn } = await w.claim();
      expect(turn.initiatingHumanSubjectId).toBe(w.subjectId);
      expect(await w.accounts(turn.id)).toEqual(theirs);
    }, 120_000);

    for (const how of ["suspended", "removed from the workspace"] as const)
      test(`${kind}: runs with the shared accounts only once they are ${how}`, async () => {
        const w = await chat();
        await w.leaveBehind(kind);
        await w.leave[how]();
        const { turn } = await w.claim();
        expect(turn.initiatingHumanSubjectId).toBe(w.subjectId);
        expect(await w.accounts(turn.id)).toEqual({ own: [], connectors: [w.wiki] });
      }, 120_000);
  }
});
