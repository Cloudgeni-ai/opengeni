import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";
import {
  resolveContinuedConnectionAccounts,
  type ApiRouteDeps,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  activateSessionRealtimeConnectionInTransaction,
  appendSessionEvents,
  applySessionTurnSettlement,
  claimSessionRealtimeConnectionInTransaction,
  claimSessionWorkForAttempt,
  completeSessionRealtimeConnectionInTransaction,
  createDb,
  editQueuedTurnInTransaction,
  encryptEnvironmentValue,
  ensureManagedAccessForUserWithOrganizationMemberships,
  getPersonalGitHubRepositorySelectionState,
  getSessionTurn,
  materializeGoalContinuation,
  persistProviderOAuthConnection,
  replacePersonalGitHubRepositorySelections,
  stagedRealtimeConnectionAccountIntent,
  syncSessionRealtimeLedgerInTransaction,
  withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";

import { registerSessionRoutes } from "../src/routes/sessions";
import { registerWorkspaceRoutes } from "../src/routes/workspaces";

/**
 * Starting voice from the new-chat composer with a Your GitHub repository
 * selected. The composer sends the github:personal account pick with the
 * repository; the voice-first create must accept it with the same checks as a
 * typed create, and the creator's voice call must carry it so voice work
 * mounts the repository as the person (real PostgreSQL, no GitHub calls).
 */

const DELEGATION_SECRET = "realtime-personal-github-voice-start-secret-32b";
const authSessionByCookie = new Map<
  string,
  { authSessionId: string; userId: string; email: string }
>();
const listed = {
  repositoryId: "9007199254740993",
  fullName: "Cloudgeni-ai/opengeni",
  canonicalUrl: "https://github.com/Cloudgeni-ai/opengeni",
};

let shared: SharedTestDatabase;
let dbClient: DbClient;

setDefaultTimeout(120_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("api-realtime-personal-github-voice-start");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  dbClient = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await dbClient?.close();
  await shared?.release();
}, 60_000);

async function personWithYourGitHub() {
  const db = dbClient.db;
  // A real managed (cookie) login: the composer's path. Delegated bearer
  // tokens never carry personal authority.
  const userId = `voice-personal-${crypto.randomUUID()}`;
  const subjectId = `user:${userId}`;
  const email = `${userId}@example.test`;
  const authSessionId = `session-${crypto.randomUUID()}`;
  const cookie = `session=${authSessionId}`;
  await shared.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, 'Voice owner', ${email}, true)`;
  await shared.admin`
    insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  await ensureManagedAccessForUserWithOrganizationMemberships(db, {
    userId,
    email,
    name: "Voice owner",
    emailVerified: true,
  });
  const identity = await synchronizeCanonicalHumanLoginBindings(db, userId);
  await shared.admin`
    insert into auth_sessions (
      id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
    )`;
  authSessionByCookie.set(cookie, { authSessionId, userId, email });
  const settings: Settings = testSettings({
    productAccessMode: "managed",
    delegationSecret: DELEGATION_SECRET,
    sandboxBackend: "none",
    githubPersonalOauthEnabled: true,
    githubPersonalOauthClientId: "Ov23voice-client",
    githubPersonalOauthClientSecret: "voice-client-secret",
    integrationsEnabled: true,
    integrationsStateSecret: "voice-personal-github-state-secret",
    environmentsEncryptionKey: Buffer.alloc(32, 23).toString("base64"),
  });
  const noop = async () => undefined;
  const deps = {
    settings,
    db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    githubStateSecret: "test",
    objectStorage: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
    managedAuth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const record = authSessionByCookie.get(headers.get("cookie") ?? "");
          if (!record) return { headers: new Headers(), response: null };
          return {
            headers: new Headers(),
            response: {
              session: { id: record.authSessionId },
              user: { id: record.userId, email: record.email, name: "Voice owner" },
            },
          };
        },
      },
    } as never,
  } as unknown as ApiRouteDeps;
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof HTTPException) return c.json({ message: error.message }, error.status);
    const status = (error as { status?: number }).status;
    if (typeof status === "number") return c.json({ message: error.message }, status as 400);
    throw error;
  });
  registerWorkspaceRoutes(app, deps);
  registerSessionRoutes(app, deps);
  const accessResponse = await app.request("http://api.example.test/v1/access/me", {
    headers: { cookie },
  });
  if (accessResponse.status !== 200) {
    throw new Error(`managed provisioning failed: ${accessResponse.status}`);
  }
  const access = (await accessResponse.json()) as { defaultAccountId: string };
  const accountId = access.defaultAccountId;
  const [membership] = await shared.admin<Array<{ personalWorkspaceId: string }>>`
    select personal_workspace_id as "personalWorkspaceId"
    from organization_memberships
    where account_id = ${accountId} and subject_id = ${subjectId} and status = 'active'`;
  if (!membership) throw new Error("managed human has no organization membership");
  const workspaceId = membership.personalWorkspaceId;
  const request = (path: string, body: unknown) =>
    app.request(`http://api.example.test/v1/workspaces/${workspaceId}${path}`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
      },
      body: JSON.stringify(body),
    });
  const key = environmentsEncryptionKeyBytes(settings);
  if (!key) throw new Error("test encryption key was not configured");
  const credentialBindingId = crypto.randomUUID();
  const now = new Date().toISOString();
  const connection = await persistProviderOAuthConnection(db, {
    accountId: accountId,
    workspaceId,
    subjectId,
    visibleToSubjectId: subjectId,
    providerDomain: "github.com",
    kind: "oauth2",
    status: "active",
    credentialEncrypted: encryptEnvironmentValue(
      key,
      JSON.stringify({ access_token: "person-token", token_type: "Bearer", scope: "repo" }),
    ),
    grantedScopes: ["repo"],
    expiresAt: null,
    metadata: {
      credentialRole: "opengeni_github_personal",
      providerFamily: "github",
      providerPrincipalId: "1234567890123456789",
      githubUserId: "1234567890123456789",
      githubLogin: "octocat",
      oauthEnvironment: settings.environment,
      oauthClientMarker: "b".repeat(32),
      credentialBindingId,
      connectedAt: now,
      lastVerifiedAt: now,
    },
    createdBySubjectId: subjectId,
    updatedBySubjectId: subjectId,
    credentialRole: "opengeni_github_personal",
    providerFamily: "github",
    providerPrincipalId: "1234567890123456789",
    requireLiveUserAuthority: true,
    requiredLiveUserPermission: "connections:write",
    allowCanonicalPersonalWorkspaceOwner: true,
    exclusiveProviderPrincipalPerOwner: true,
  });
  if (!connection?.authorityId) throw new Error("personal GitHub connection was not created");
  const empty = await getPersonalGitHubRepositorySelectionState(db, {
    accountId: accountId,
    originWorkspaceId: workspaceId,
    subjectId,
    connectionId: connection.id,
  });
  if (!empty) throw new Error("repository selection head was not created");
  await replacePersonalGitHubRepositorySelections(db, {
    accountId: accountId,
    originWorkspaceId: workspaceId,
    subjectId,
    connectionId: connection.id,
    expectedConnectionAuthorityGeneration: empty.connectionAuthorityGeneration,
    expectedSelectionGeneration: 0,
    idempotencyKey: crypto.randomUUID(),
    repositories: [
      {
        ...listed,
        defaultBranch: "main",
        visibility: "private",
        private: true,
        archived: false,
        disabled: false,
        permissions: { pull: true, triage: false, push: true, maintain: false, admin: false },
        selectedAccess: "write",
        lastVerifiedAt: now,
      },
    ],
  });
  const repository = {
    kind: "repository",
    uri: listed.canonicalUrl,
    ref: "main",
    provider: "github",
    connectionType: "github_personal",
    credentialBindingId,
    repositoryId: listed.repositoryId,
    access: "write",
  };
  return {
    db,
    settings,
    accountId,
    workspaceId,
    subjectId,
    connection,
    credentialBindingId,
    repository,
    request,
  };
}

/** Runs a chat's turns as the worker does, accounts of continued work included. */
function chatRunner(person: Awaited<ReturnType<typeof personWithYourGitHub>>, sessionId: string) {
  const { db, settings, accountId, workspaceId } = person;
  const workflowId = `session-${sessionId}`;
  const run = async () => {
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId,
      workflowId,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
      resolveContinuedConnectionAccounts: async (tx, { intent, session }) =>
        await resolveContinuedConnectionAccounts({
          db: tx,
          settings,
          accountId,
          workspaceId,
          sessionId,
          intent,
          claimedSession: session,
        }),
    });
    if (claimed.action !== "claimed") throw new Error(`Not claimed: ${claimed.reason}`);
    const { turn } = claimed;
    await appendSessionEvents(db, workspaceId, sessionId, [
      { type: "turn.started", turnId: turn.id, payload: {} },
    ]);
    expect(
      await applySessionTurnSettlement(db, workspaceId, {
        sessionId,
        turnId: turn.id,
        triggerEventId: turn.triggerEventId,
        attemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [{ type: "turn.completed", payload: {} }],
      }),
    ).toMatchObject({ action: "settled" });
    return turn;
  };
  const goalTurn = async () => {
    expect(
      await materializeGoalContinuation(db, {
        accountId,
        workspaceId,
        sessionId,
        workflowId,
        budgetBlocked: null,
        policy: {
          model: settings.openaiModel,
          reasoningEffort: "medium",
          latencyMode: "standard",
          tools: [],
          sandboxBackend: "none",
        },
        prompt: () => "Continue",
      }),
    ).toMatchObject({ action: "continue" });
    return await run();
  };
  return { run, goalTurn };
}

describe("voice start from the composer with Your GitHub (real PostgreSQL)", () => {
  test("accepts the github:personal pick and the creator's voice call mounts the repository as them", async () => {
    const person = await personWithYourGitHub();
    const pick = { serverId: "github:personal", connectionId: person.connection.id };
    // As reported: Only me, Managed sandbox, a Your GitHub repository chip.
    const created = await person.request("/sessions", {
      startMode: "realtime",
      visibility: "private",
      idempotencyKey: crypto.randomUUID(),
      resources: [person.repository],
      connectionAccounts: [pick],
    });
    expect([201, 202]).toContain(created.status);
    const session = (await created.json()) as { id: string };

    // No first turn is invented; the pick waits on the session for voice.
    expect(
      await shared.admin`select id from session_turns where session_id = ${session.id}`,
    ).toHaveLength(0);
    const [row] = await shared.admin<Array<{ intent: { selections: unknown[] } }>>`
      select initial_connection_account_intent as intent from sessions where id = ${session.id}
    `;
    expect(row?.intent.selections).toEqual([pick]);
    // Only the person it was frozen for gets it.
    expect(
      await withWorkspaceRls(person.db, person.workspaceId, (db) =>
        stagedRealtimeConnectionAccountIntent(db, {
          workspaceId: person.workspaceId,
          sessionId: session.id,
          subjectId: "user:someone-else",
        }),
      ),
    ).toBeNull();

    const begun = await person.request(`/sessions/${session.id}/realtime`, {
      operationId: crypto.randomUUID(),
      browserInstanceId: "browser-voice-start",
      ownerKey: `owner-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
    });
    expect(begun.status).toBe(201);
    const [mode] = await shared.admin<
      Array<{
        delegations: Array<Record<string, any>>;
        intent: { principal: unknown; selections: unknown[] };
      }>
    >`
      select personal_connection_delegations as delegations,
        connection_account_intent as intent
      from session_realtime_modes where session_id = ${session.id}
    `;
    expect(mode?.intent).toEqual({
      version: 1,
      principal: { kind: "subject", subjectId: person.subjectId },
      selections: [pick],
    });
    expect(mode?.delegations).toEqual([
      expect.objectContaining({
        serverId: "github:personal",
        connectionId: person.connection.id,
        ownerSubjectId: person.subjectId,
        connectionType: "github_personal",
        personalGitHubRepositorySelection: expect.objectContaining({
          credentialBindingId: person.credentialBindingId,
          repositories: [
            expect.objectContaining({
              repositoryId: listed.repositoryId,
              canonicalUrl: listed.canonicalUrl,
              ref: "main",
              access: "write",
            }),
          ],
        }),
      }),
    ]);
  });

  test("a voice start's pick gets the same checks as a typed create", async () => {
    const person = await personWithYourGitHub();
    // An account that is not the person's is refused, not dropped.
    const refused = await person.request("/sessions", {
      startMode: "realtime",
      visibility: "workspace",
      idempotencyKey: crypto.randomUUID(),
      resources: [person.repository],
      connectionAccounts: [{ serverId: "github:personal", connectionId: crypto.randomUUID() }],
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
    expect(
      await shared.admin`select id from sessions where workspace_id = ${person.workspaceId}`,
    ).toHaveLength(0);
  });

  test("a pick that can no longer be used never stops the voice call", async () => {
    const person = await personWithYourGitHub();
    const created = await person.request("/sessions", {
      startMode: "realtime",
      visibility: "private",
      idempotencyKey: crypto.randomUUID(),
      resources: [person.repository],
      connectionAccounts: [{ serverId: "github:personal", connectionId: person.connection.id }],
    });
    expect([201, 202]).toContain(created.status);
    const session = (await created.json()) as { id: string };
    // The picked account went away after the chat was created.
    const gone = crypto.randomUUID();
    await shared.admin`
      update sessions
      set initial_connection_account_intent = jsonb_set(
        initial_connection_account_intent,
        '{selections}',
        jsonb_build_array(
          jsonb_build_object('serverId', 'github:personal', 'connectionId', ${gone}::text)
        )
      )
      where id = ${session.id}
    `;
    const begun = await person.request(`/sessions/${session.id}/realtime`, {
      operationId: crypto.randomUUID(),
      browserInstanceId: "browser-voice-start",
      ownerKey: `owner-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
    });
    expect(begun.status).toBe(201);
    const [mode] = await shared.admin<
      Array<{ intent: { selections: unknown[] }; delegations: Array<Record<string, any>> }>
    >`
      select connection_account_intent as intent,
        personal_connection_delegations as delegations
      from session_realtime_modes where session_id = ${session.id}
    `;
    // Left out, as on a follow-up turn: never replaced by another account of
    // the person's, and the pick stays so later turns narrow to it too.
    expect(mode?.delegations.filter((entry) => entry.serverId === "github:personal")).toEqual([]);
    expect(mode?.intent.selections).toEqual([{ serverId: "github:personal", connectionId: gone }]);
  });

  test("a goal continuation doesn't bring back what a taken-back message left out", async () => {
    const person = await personWithYourGitHub();
    const { db, accountId, workspaceId, subjectId } = person;
    const pick = { serverId: "github:personal", connectionId: person.connection.id };
    const created = await person.request("/sessions", {
      visibility: "private",
      idempotencyKey: crypto.randomUUID(),
      initialMessage: "Look at the repository",
      resources: [person.repository],
      connectionAccounts: [pick],
      goal: { text: "Keep the repository healthy" },
    });
    expect([201, 202]).toContain(created.status);
    const { id: sessionId } = (await created.json()) as { id: string };
    const { run, goalTurn } = chatRunner(person, sessionId);
    const given = [expect.objectContaining({ connectionType: "github_personal" })];
    expect((await run()).personalConnectionDelegations).toEqual(given);
    expect((await goalTurn()).personalConnectionDelegations).toEqual(given);

    const browser = {
      browserInstanceId: "browser-voice-goal",
      ownerKey: `owner-${crypto.randomUUID()}-${crypto.randomUUID()}`,
    };
    const begun = await person.request(`/sessions/${sessionId}/realtime`, {
      operationId: crypto.randomUUID(),
      ...browser,
      model: "gpt-live-1-boulder-alpha",
    });
    expect(begun.status).toBe(201);
    const [mode] = await shared.admin<Array<{ id: string; version: number; epoch: number }>>`
      select id, version::int as version, connection_epoch::int as epoch
      from session_realtime_modes where session_id = ${sessionId}`;
    type Transaction = Parameters<typeof editQueuedTurnInTransaction>[0];
    const transaction = async <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
      await withWorkspaceSubjectSessionActivityRls(db, workspaceId, subjectId, (scoped) =>
        scoped.transaction((tx) => work(tx as unknown as Transaction)),
      );
    const target = { workspaceId, sessionId, realtimeId: mode!.id };
    const proof = {
      ...target,
      ownerSubjectId: subjectId,
      ...browser,
      expectedVersion: mode!.version,
    };
    const { connection } = await transaction((tx) =>
      claimSessionRealtimeConnectionInTransaction(tx, {
        ...proof,
        operationId: crypto.randomUUID(),
        expectedConnectionEpoch: mode!.epoch,
        rotate: false,
        promotionMode: "staged",
      }),
    );
    const { id: connectionId, operationId, connectionEpoch } = connection;
    const connected = { connectionId, operationId, connectionEpoch };
    await transaction((tx) =>
      completeSessionRealtimeConnectionInTransaction(tx, {
        ...target,
        ...connected,
        sdpAnswer: "v=0\r\na=answer:durable\r\n",
      }),
    );
    await transaction((tx) =>
      activateSessionRealtimeConnectionInTransaction(tx, {
        ...proof,
        ...connected,
        expectedConnectionEpoch: mode!.epoch,
      }),
    );

    const sent = await person.request(`/sessions/${sessionId}/events`, {
      type: "user.message",
      payload: { text: "Look again", connectionAccounts: [pick] },
    });
    expect([200, 201, 202]).toContain(sent.status);
    const [typed] = await shared.admin<Array<{ id: string }>>`
      select id from session_turns where session_id = ${sessionId} and status = 'queued'`;
    await transaction(async (tx) =>
      editQueuedTurnInTransaction(tx, {
        accountId,
        workspaceId,
        sessionId,
        subjectId,
        turnId: typed!.id,
        expectedTurnVersion: (await getSessionTurn(tx, workspaceId, typed!.id))!.version,
        expectedDraftRevision: 0,
        replaceDraft: true,
        operationKey: crypto.randomUUID(),
        actor: { type: "human", subjectId },
      }),
    );

    const spokenId = crypto.randomUUID();
    const { accepted } = await transaction((tx) =>
      syncSessionRealtimeLedgerInTransaction(tx, {
        ...proof,
        connectionId,
        connectionEpoch,
        providerStarted: { providerSessionId: "provider-session", providerEventId: "started" },
        entries: [
          {
            operationId: spokenId,
            kind: "delegation_call",
            providerEventId: `created-${spokenId}`,
            delegationItemId: `item-${spokenId}`,
            text: "Look at the repository",
            payload: { offsetMs: 125, inputTranscript: "Look", transcriptFenceTurnIds: [] },
          },
        ],
      }),
    );
    const spoken = await run();
    expect(spoken).toMatchObject({
      id: accepted[0]!.entry.turnId,
      personalConnectionDelegations: [],
    });
    expect((await goalTurn()).personalConnectionDelegations).toEqual([]);
  });
});
