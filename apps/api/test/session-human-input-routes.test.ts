import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  createSecretResolver,
  syncLinkedProviderVault,
  type ApiRouteDeps,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  applySessionTurnSettlement,
  appendSessionEvents,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createOrganizationApiKey,
  createSession,
  encryptEnvironmentValue,
  ensureExternalIdentity,
  ensureDefaultVault,
  ensureTaskVault,
  getSession,
  getVault,
  getVaultItem,
  grantWorkspaceAccess,
  linkProviderVault,
  listHumanInputSecretSaveTargets,
  setSessionVaultPolicy,
  submitHumanPromptInTransaction,
  updateVault,
  updateWorkspaceSettings,
  upsertVaultItem,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "@opengeni/db";
import {
  OPEN_SUFFIX_RUN_STATE_BLOB,
  formatSecretReference,
  parseSecretReference,
  signDelegatedAccessToken,
  skillReviewHumanInput,
  type HumanInputQuestion,
  type Permission,
} from "@opengeni/contracts";
import {
  createProviderCallBudget,
  createVaultProviderRegistry,
  generateSshKeyPair,
  providerOperations,
  VaultProviderError,
  type VaultProvider,
} from "@opengeni/vaults";
import { createFakeVaultProvider } from "@opengeni/vaults/testing/fake-provider";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { registerSessionRoutes } from "../src/routes/sessions";
import { registerVaultRoutes } from "../src/routes/vaults";

const DELEGATION_SECRET = "session-human-input-route-secret";
const ENCRYPTION_KEY = Buffer.alloc(32, 44);
const settings = testSettings({
  productAccessMode: "managed",
  delegationSecret: DELEGATION_SECRET,
  environmentsEncryptionKey: ENCRYPTION_KEY.toString("base64"),
});

const SECRET_QUESTION: HumanInputQuestion = {
  id: "sample-password",
  kind: "secret",
  prompt: "Enter your example password.",
  options: [],
  required: true,
  allowOther: false,
  secret: {
    item: "Example login",
    field: "password",
    fieldKind: "concealed",
    itemType: "login",
    saveTo: "workspace",
    allowGenerate: false,
    autocomplete: "current-password",
  },
};

let shared: SharedTestDatabase;
let client: DbClient;
let app: Hono;
let approvalSignals = 0;
/** The connected vaults of the embedding host, as the routes see them. */
let hostVaults: VaultProvider | null = null;

setDefaultTimeout(30_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("api-session-human-input");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
  const noop = async () => undefined;
  const workflowClient = {
    signalUserMessage: noop,
    wakeSessionWorkflow: noop,
    requestSessionWorkflowWakeDispatch: noop,
    signalApprovalDecision: async () => {
      approvalSignals += 1;
    },
    signalSessionControl: noop,
    syncScheduledTask: noop,
    deleteScheduledTaskSchedule: noop,
    triggerScheduledTask: noop,
  } as unknown as SessionWorkflowClient;
  app = new Hono();
  const deps = {
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient,
    githubStateSecret: "test",
    objectStorage: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
    connectionCredentials: {
      get vaultProvider() {
        return hostVaults;
      },
    },
  } as unknown as ApiRouteDeps;
  registerSessionRoutes(app, deps);
  registerVaultRoutes(app, deps);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function frozenFixture(
  options: {
    optionalText?: boolean;
    skillReview?: boolean;
    secretQuestion?: "saved-logins-on" | "saved-logins-off";
    secretQuestions?: HumanInputQuestion[];
    externalAsker?: boolean;
    asChild?: boolean;
    allowSkip?: boolean;
    expiresAt?: Date | null;
  } = {},
) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `human-input-api-account-${suffix}`,
    accountName: "Human input API",
    workspaceExternalSource: "test",
    workspaceExternalId: `human-input-api-workspace-${suffix}`,
    workspaceName: "Human input API",
    subjectId: `user:${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const external = options.externalAsker ? await externalVaultActor(grant) : undefined;
  const subjectId = external?.identity.subjectId ?? grant.subjectId;
  if (options.secretQuestion && !external) {
    const [personal] = await shared.admin<Array<{ id: string }>>`
      insert into workspaces (account_id, name) values (${grant.accountId}::uuid, 'Personal')
      returning id::text as id`;
    await shared.admin`
      insert into organization_memberships (account_id, subject_id, status, role, personal_workspace_id)
      values (${grant.accountId}::uuid, ${subjectId}, 'active', 'member', ${personal!.id}::uuid)
      on conflict do nothing`;
  }
  const sessionInput = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "Ask first",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
  };
  const parent = options.asChild ? await createSession(client.db, sessionInput) : null;
  const session = await createSession(client.db, {
    ...sessionInput,
    ...(parent ? { parentSessionId: parent.id } : {}),
    ...(options.secretQuestion === "saved-logins-off"
      ? { firstPartyMcpPermissions: ["sessions:read", "sessions:control"] }
      : {}),
  });
  await withWorkspaceSubjectSessionActivityRls(client.db, grant.workspaceId!, subjectId, (db) =>
    submitHumanPromptInTransaction(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      subjectId,
      actor: { type: "human", subjectId },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text: "Proceed with my choice",
      resources: [],
      tools: [],
      reasoningEffortFallback: "low",
      source: "user",
    }),
  );
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`fixture claim failed: ${claimed.reason}`);
  const requestId = crypto.randomUUID();
  const questions = options.secretQuestions
    ? options.secretQuestions
    : options.secretQuestion
      ? [
          external
            ? { ...SECRET_QUESTION, secret: { ...SECRET_QUESTION.secret!, saveTo: "user" } }
            : SECRET_QUESTION,
        ]
      : options.skillReview
        ? skillReviewHumanInput({
            sourceOperationId: crypto.randomUUID(),
            skillId: crypto.randomUUID(),
            revisionId: crypto.randomUUID(),
            expectedRevisionId: null,
            expectedScopeVersion: 1,
          }).questions
        : options.optionalText
          ? [
              {
                id: "note",
                kind: "text" as const,
                prompt: "Anything else?",
                options: [],
                required: false,
                allowOther: false,
              },
            ]
          : [
              {
                id: "environment",
                kind: "single_select" as const,
                prompt: "Which environment?",
                options: [{ id: "staging", label: "Staging" }],
                required: true,
                allowOther: false,
              },
            ];
  const allowSkip = options.allowSkip ?? false;
  const expiresAt = options.expiresAt ?? null;
  await applySessionTurnSettlement(client.db, grant.workspaceId!, {
    sessionId: session.id,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: claimed.turn.id,
    runState: {
      serializedRunState: OPEN_SUFFIX_RUN_STATE_BLOB,
      pendingApprovals: [],
      humanInputRequests: [
        {
          id: requestId,
          toolCallId: "human-call-api",
          questions,
          allowSkip,
          expiresAt,
        },
      ],
    },
    events: [
      {
        type: "session.humanInput.requested",
        payload: {
          request: {
            id: requestId,
            questions,
            allowSkip,
            expiresAt: expiresAt?.toISOString() ?? null,
          },
        },
      },
      { type: "session.status.changed", payload: { status: "requires_action" } },
    ],
  });
  const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId,
    permissions: [
      "sessions:read",
      "sessions:control",
      ...(options.secretQuestion ? ["secrets:write" as const] : []),
    ],
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1_000) + 3_600,
  });
  return {
    accountId: grant.accountId,
    subjectId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    rootSessionId: parent?.id ?? session.id,
    requestId,
    turnId: claimed.turn.id,
    authorization: `Bearer ${token}`,
    external,
    questions,
  };
}

const externalVaultPermissions: Permission[] = [
  "workspace:read",
  "sessions:create",
  "sessions:read",
  "sessions:control",
  "secrets:list",
  "secrets:use",
  "secrets:write",
];

async function externalVaultActor(scope: { accountId: string; workspaceId?: string | null }) {
  const source = "example-embedding-host";
  const externalId = crypto.randomUUID();
  const identity = await ensureExternalIdentity(client.db, {
    accountId: scope.accountId,
    source,
    externalId,
  });
  await grantWorkspaceAccess(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId!,
    subjectId: identity.subjectId,
    permissions: externalVaultPermissions,
  });
  return {
    identity,
    header: encodeURIComponent(
      JSON.stringify({ mode: "external", identity: { source, externalId } }),
    ),
  };
}

async function vaultHostToken(accountId: string, permissions: Permission[]) {
  const token = crypto.randomUUID();
  await createOrganizationApiKey(client.db, {
    accountId,
    name: "Embedding host",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions,
  });
  return `Bearer ${token}`;
}

describe("structured human-input HTTP surface (real PostgreSQL)", () => {
  test("a verified embedded person can save to their own vault without sharing it", async () => {
    const fixture = await frozenFixture({ secretQuestion: "saved-logins-on", externalAsker: true });
    const { accountId, workspaceId, sessionId, subjectId, turnId, requestId } = fixture;
    const owner = fixture.external!;
    const other = await externalVaultActor(fixture);
    const organizationKey = await vaultHostToken(accountId, externalVaultPermissions);
    const limitedKey = await vaultHostToken(
      accountId,
      externalVaultPermissions.filter((permission) => permission !== "secrets:write"),
    );
    const headers = (externalHeader?: string, authorization = organizationKey) => ({
      authorization,
      ...(externalHeader ? { "x-opengeni-external-actor": externalHeader } : {}),
      "content-type": "application/json",
    });
    const workspace = `http://x/v1/workspaces/${workspaceId}`;
    const session = `${workspace}/sessions/${sessionId}`;
    const card = `${session}/human-input-requests/${requestId}`;
    const value = "synthetic-embedded-secret";
    const answer = (externalHeader?: string, authorization?: string) =>
      app.request(`${session}/events`, {
        method: "POST",
        headers: headers(externalHeader, authorization),
        body: JSON.stringify({
          type: "user.humanInputResponse",
          payload: {
            requestId,
            response: { outcome: "answered", answers: [] },
            secretAnswers: [{ questionId: SECRET_QUESTION.id, saveTo: "user", value }],
          },
        }),
      });

    // A default vault does not have to exist yet. The database already admits the owner.
    const writer = { kind: "subject" as const, accountId, workspaceId, subjectId };
    const existing =
      await shared.admin`select id from vaults where account_id = ${accountId} and owner_kind = 'user'`;
    expect(existing).toHaveLength(0);
    expect(await listHumanInputSecretSaveTargets(client.db, writer, { sessionId, turnId })).toEqual(
      ["user", "task", "workspace"],
    );

    const ownCard = await app.request(card, { headers: headers(owner.header) });
    expect(ownCard.status).toBe(200);
    expect(await ownCard.json()).toMatchObject({
      secretSaveTargets: ["user", "task", "workspace"],
    });
    const ownList = await app.request(`${session}/human-input-requests?status=pending`, {
      headers: headers(owner.header),
    });
    expect(await ownList.json()).toMatchObject({
      requests: [{ id: requestId, secretSaveTargets: ["user", "task", "workspace"] }],
    });

    // The same key by itself, a different person, an ordinary delegated bearer naming
    // the owner, and an asUser request without the write permission must all fail.
    for (const [actor, credential] of [
      [undefined, organizationKey],
      [other.header, organizationKey],
      [undefined, fixture.authorization],
      [owner.header, limitedKey],
    ] as const) {
      const projection = await app.request(card, { headers: headers(actor, credential) });
      expect(projection.status).toBe(200);
      expect(await projection.json()).toMatchObject({ secretSaveTargets: ["task", "workspace"] });
      expect((await answer(actor, credential)).status).toBe(403);
    }

    const accepted = await answer(owner.header);
    expect(accepted.status).toBe(202);
    const event = await accepted.json();
    const reference = formatSecretReference({
      vault: "Private",
      item: "Example login",
      field: "password",
    });
    expect(event.payload.response.answers).toMatchObject([
      { secret: { saveTo: "user", reference }, values: [reference] },
    ]);
    expect(JSON.stringify(event)).not.toContain(value);
    const [vault] = await shared.admin`
      select id, workspace_id, owner_organization_membership_id from vaults
      where account_id = ${accountId} and owner_kind = 'user'`;
    expect(vault).toMatchObject({
      workspace_id: owner.identity.personalWorkspaceId,
      owner_organization_membership_id: owner.identity.organizationMembershipId,
    });
    const ownVault = await app.request(`${workspace}/vaults/${vault!.id}`, {
      headers: headers(owner.header),
    });
    expect(ownVault.status).toBe(200);
    const otherVault = await app.request(`${workspace}/vaults/${vault!.id}`, {
      headers: headers(other.header),
    });
    expect(otherVault.status).toBe(404);

    // A later chat for the same person can use it; a chat in the same
    // workspace for another person cannot, even with the exact reference.
    async function resolveInNewChat(initiatingSubject: string) {
      const next = await createSession(client.db, {
        accountId,
        workspaceId,
        initialMessage: "Use a saved login",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      await withWorkspaceSubjectSessionActivityRls(
        client.db,
        workspaceId,
        initiatingSubject,
        (db) =>
          submitHumanPromptInTransaction(db, {
            accountId,
            workspaceId,
            sessionId: next.id,
            subjectId: initiatingSubject,
            actor: { type: "human", subjectId: initiatingSubject },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "Continue",
            resources: [],
            tools: [],
            reasoningEffortFallback: "low",
            source: "user",
          }),
      );
      const attemptId = crypto.randomUUID();
      const work = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId: next.id,
        workflowId: `session-${next.id}`,
        workflowRunId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "next" },
      });
      if (work.action !== "claimed") throw new Error(`new chat did not claim: ${work.reason}`);
      return createSecretResolver(
        { db: client.db, encryptionKey: ENCRYPTION_KEY },
        {
          kind: "attempt",
          accountId,
          workspaceId,
          sessionId: next.id,
          turnId: work.turn.id,
          executionGeneration: work.turn.executionGeneration,
          attemptId,
        },
        { capabilityEnabled: true },
      ).resolve([parseSecretReference(reference)], { surface: "mcp", toolName: "example_login" });
    }

    const resolved = await resolveInNewChat(subjectId);
    expect([...resolved.values()].map((entry) => entry.material)).toEqual([
      { type: "text", value },
    ]);
    await expect(resolveInNewChat(other.identity.subjectId)).rejects.toMatchObject({
      failures: [{ code: "not_found" }],
    });
  });

  test.each([false, true])(
    "a restricted chat (child: %s) can use its secure answer, not other Task or workspace items",
    async (asChild) => {
      const fixture = await frozenFixture({ secretQuestion: "saved-logins-off", asChild });
      const { accountId, workspaceId, sessionId, subjectId, requestId } = fixture;
      const writer = { kind: "subject" as const, accountId, workspaceId, subjectId };
      const sharedVault = await ensureDefaultVault(client.db, writer, {
        workspaceId,
        ownerKind: "workspace",
      });
      const savedValue = "example-existing-saved-login";
      const sharedItem = {
        name: "Example login",
        type: "login",
        fields: [
          {
            name: "password",
            kind: "concealed" as const,
            valueSize: savedValue.length,
            valueEncrypted: encryptEnvironmentValue(ENCRYPTION_KEY, savedValue),
          },
        ],
      } as const;
      await upsertVaultItem(client.db, writer, {
        ...sharedItem,
        fields: [...sharedItem.fields],
        vaultId: sharedVault.id,
      });
      const taskVault = await ensureTaskVault(client.db, writer, {
        workspaceId,
        sessionId: fixture.rootSessionId,
      });
      const existingTask = await upsertVaultItem(client.db, writer, {
        ...sharedItem,
        fields: [...sharedItem.fields],
        vaultId: taskVault.id,
      });
      const base = `http://x/v1/workspaces/${workspaceId}/sessions/${sessionId}`;
      const headers = { authorization: fixture.authorization, "content-type": "application/json" };
      const list = await app.request(`${base}/human-input-requests?status=pending`, { headers });
      expect(list.status).toBe(200);
      expect(await list.json()).toMatchObject({
        requests: [
          {
            id: requestId,
            questions: [{ secret: { saveTo: "workspace" } }],
            secretSaveTargets: ["task"],
          },
        ],
      });
      const detail = await app.request(`${base}/human-input-requests/${requestId}`, { headers });
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({ id: requestId, secretSaveTargets: ["task"] });

      const value = "test-value-only-for-this-task";
      const answer = (saveTo: "workspace" | "user" | "task", vaultId?: string) =>
        app.request(`${base}/events`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            type: "user.humanInputResponse",
            clientEventId: crypto.randomUUID(),
            payload: {
              requestId,
              response: {
                outcome: "answered",
                answers: [],
                secretAnswers: [{ questionId: SECRET_QUESTION.id, value, saveTo, vaultId }],
              },
            },
          }),
        });
      expect((await answer("workspace")).status).toBe(403);
      expect((await answer("user")).status).toBe(403);
      expect((await answer("task", sharedVault.id)).status).toBe(403);
      const accepted = await answer("task");
      expect(accepted.status).toBe(202);
      const event = await accepted.json();
      const itemName = event.payload.response.answers[0].secret.itemName as string;
      expect(itemName).not.toBe(existingTask.name);
      const reference = formatSecretReference({
        vault: "Task",
        item: itemName,
        field: "password",
      });
      expect(event.payload.response.answers).toMatchObject([
        { secret: { reference, saveTo: "task" }, values: [reference] },
      ]);
      expect(JSON.stringify(event)).not.toContain(value);

      const attemptId = crypto.randomUUID();
      const resumed = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId,
        workflowId: `session-${sessionId}`,
        workflowRunId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "approval", triggerEventId: event.id },
      });
      if (resumed.action !== "claimed")
        throw new Error(`question did not resume: ${resumed.reason}`);
      const resolver = createSecretResolver(
        { db: client.db, encryptionKey: ENCRYPTION_KEY },
        {
          kind: "attempt",
          accountId,
          workspaceId,
          sessionId,
          attemptId,
          turnId: resumed.turn.id,
          executionGeneration: resumed.turn.executionGeneration,
        },
        { capabilityEnabled: true },
      );
      const use = { surface: "mcp", toolName: "example_login" } as const;
      const resolved = await resolver.resolve([parseSecretReference(reference)], use);
      expect([...resolved.values()].map((entry) => entry.material)).toEqual([
        { type: "text", value },
      ]);
      expect((await getVaultItem(client.db, writer, { itemId: existingTask.id })).generation).toBe(
        existingTask.generation,
      );
      for (const inaccessible of [
        formatSecretReference({ vault: "Shared", item: existingTask.name, field: "password" }),
        formatSecretReference({ vault: "Task", item: existingTask.name, field: "password" }),
        formatSecretReference({ itemId: existingTask.id, field: "password" }),
        formatSecretReference({ vault: "Task", item: itemName, field: "password", previous: true }),
      ]) {
        await expect(
          resolver.resolve([parseSecretReference(inaccessible)], use),
        ).rejects.toMatchObject({
          failures: [{ code: "denied" }],
        });
      }
      const [written] = await shared.admin<Array<{ id: string }>>`
      select id::text from vault_items where vault_id = ${taskVault.id}::uuid and name = ${itemName}`;
      expect(
        (await getVaultItem(client.db, writer, { itemId: written!.id })).lastUsedAt,
      ).not.toBeNull();
      if (asChild) {
        const sibling = await createSession(client.db, {
          accountId,
          workspaceId,
          parentSessionId: fixture.rootSessionId,
          initialMessage: "Continue with the task",
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          firstPartyMcpPermissions: ["sessions:read", "sessions:control"],
        });
        await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, subjectId, (db) =>
          submitHumanPromptInTransaction(db, {
            accountId,
            workspaceId,
            sessionId: sibling.id,
            subjectId,
            actor: { type: "human", subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "Continue",
            resources: [],
            tools: [],
            reasoningEffortFallback: "low",
            source: "user",
          }),
        );
        const siblingAttemptId = crypto.randomUUID();
        const siblingWork = await claimSessionWorkForAttempt(client.db, workspaceId, {
          sessionId: sibling.id,
          workflowId: `session-${sibling.id}`,
          workflowRunId: crypto.randomUUID(),
          dispatchId: crypto.randomUUID(),
          attemptId: siblingAttemptId,
          trigger: { kind: "next" },
        });
        if (siblingWork.action !== "claimed") throw new Error("sibling did not claim the turn");
        const siblingResolver = createSecretResolver(
          { db: client.db, encryptionKey: ENCRYPTION_KEY },
          {
            kind: "attempt",
            accountId,
            workspaceId,
            sessionId: sibling.id,
            attemptId: siblingAttemptId,
            turnId: siblingWork.turn.id,
            executionGeneration: siblingWork.turn.executionGeneration,
          },
          { capabilityEnabled: true },
        );
        await expect(
          siblingResolver.resolve([parseSecretReference(reference)], use),
        ).rejects.toMatchObject({
          failures: [{ code: "denied" }],
        });
      }
      await upsertVaultItem(client.db, writer, {
        itemId: written!.id,
        fields: [...sharedItem.fields],
      });
      await expect(resolver.resolve([parseSecretReference(reference)], use)).rejects.toMatchObject({
        failures: [{ code: "denied" }],
      });
    },
  );

  test("a chat with saved-logins access still offers its workspace vault", async () => {
    const fixture = await frozenFixture({ secretQuestion: "saved-logins-on" });
    const base = `http://x/v1/workspaces/${fixture.workspaceId}/sessions/${fixture.sessionId}`;
    const response = await app.request(`${base}/human-input-requests/${fixture.requestId}`, {
      headers: { authorization: fixture.authorization },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ secretSaveTargets: ["task", "workspace"] });
  });
  test("conversation projections name the session sequence they reflect", async () => {
    const fixture = await frozenFixture();
    const base = `/v1/workspaces/${fixture.workspaceId}/sessions/${fixture.sessionId}`;
    const headers = { authorization: fixture.authorization };
    const session = await getSession(client.db, fixture.workspaceId, fixture.sessionId);
    expect(session!.lastSequence).toBeGreaterThan(0);
    for (const path of ["human-input-requests?status=pending", "queue", "goal?absent=null"]) {
      const response = await app.request(`http://x${base}/${path}`, { headers });
      expect(response.status).toBe(200);
      expect(response.headers.get("X-OpenGeni-Session-Sequence")).toBe(
        String(session!.lastSequence),
      );
    }
    const missing = await app.request(
      `http://x/v1/workspaces/${fixture.workspaceId}/sessions/${crypto.randomUUID()}/queue`,
      { headers },
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get("X-OpenGeni-Session-Sequence")).toBeNull();
  });

  test("accepts annotation-only messages and returns server-numbered structured payloads", async () => {
    const suffix = crypto.randomUUID();
    const subjectId = `user:${suffix}`;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `annotation-account-${suffix}`,
      accountName: "Annotation route",
      workspaceExternalSource: "test",
      workspaceExternalId: `annotation-workspace-${suffix}`,
      workspaceName: "Annotation route",
      subjectId,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "Initial message",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const [source] = await appendSessionEvents(client.db, grant.workspaceId!, session.id, [
      { type: "agent.message.completed", payload: { text: "alpha beta omega" } },
    ]);
    const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId,
      permissions: ["sessions:read", "sessions:control"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    });
    const annotation = {
      id: crypto.randomUUID(),
      source: {
        kind: "assistant_message" as const,
        eventId: source!.id,
        eventType: "agent.message.completed" as const,
        sequence: source!.sequence,
        turnId: null,
        startOffset: 6,
        endOffset: 10,
        contextBefore: "alpha ",
        contextAfter: " omega",
      },
      quote: "beta",
      note: "Use this exact source.",
    };

    const response = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/sessions/${session.id}/events`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          type: "user.message",
          clientEventId: crypto.randomUUID(),
          payload: {
            text: "",
            annotations: [annotation],
          },
        }),
      },
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      type: "user.message",
      payload: {
        text: "",
        annotations: [
          {
            ordinal: 1,
            quote: "beta",
            note: "Use this exact source.",
            source: { eventId: source!.id, startOffset: 6, endOffset: 10 },
          },
        ],
      },
    });

    const steerClientEventId = crypto.randomUUID();
    const steerBody = {
      text: "",
      clientEventId: steerClientEventId,
      annotations: [{ ...annotation, id: crypto.randomUUID() }],
    };
    const steerResponse = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/sessions/${session.id}/steer`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(steerBody),
      },
    );
    expect(steerResponse.status).toBe(202);
    const steerResult = await steerResponse.json();
    expect(steerResult).toMatchObject({
      interruptionCount: 0,
      replay: false,
      accepted: {
        payload: {
          text: "",
          annotations: [{ ordinal: 1, quote: "beta", source: { eventId: source!.id } }],
        },
      },
      turn: {
        prompt: "",
        annotations: [{ ordinal: 1, quote: "beta", source: { eventId: source!.id } }],
      },
    });

    const replayResponse = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/sessions/${session.id}/steer`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(steerBody),
      },
    );
    expect(replayResponse.status).toBe(202);
    expect(await replayResponse.json()).toMatchObject({
      interruptionCount: 0,
      replay: true,
      accepted: { id: steerResult.accepted.id },
      turn: { id: steerResult.turn.id },
    });
  });

  test("normal user messages remain accepted when agent human input is disabled", async () => {
    const suffix = crypto.randomUUID();
    const subjectId = `user:${suffix}`;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `human-input-disabled-account-${suffix}`,
      accountName: "Human input disabled",
      workspaceExternalSource: "test",
      workspaceExternalId: `human-input-disabled-workspace-${suffix}`,
      workspaceName: "Human input disabled",
      subjectId,
    });
    const grant = access.workspaceGrants[0]!;
    await updateWorkspaceSettings(client.db, grant.workspaceId!, {
      agentHumanInputEnabled: false,
    });
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "Initial message",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId,
      permissions: ["sessions:read", "sessions:control"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    });

    const response = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/sessions/${session.id}/events`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          type: "user.message",
          clientEventId: crypto.randomUUID(),
          payload: { text: "Ordinary user message" },
        }),
      },
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      type: "user.message",
      payload: { text: "Ordinary user message" },
    });
  });

  test("reads pending requests, rejects invalid responses, and signals one accepted settlement", async () => {
    const fixture = await frozenFixture();
    const base = `/v1/workspaces/${fixture.workspaceId}/sessions/${fixture.sessionId}`;
    const headers = { authorization: fixture.authorization };

    const list = await app.request(`http://x${base}/human-input-requests?status=pending`, {
      headers,
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({
      requests: [{ id: fixture.requestId, status: "pending", toolCallId: "human-call-api" }],
    });
    const get = await app.request(`http://x${base}/human-input-requests/${fixture.requestId}`, {
      headers,
    });
    expect(get.status).toBe(200);
    expect(await get.json()).toMatchObject({ id: fixture.requestId, status: "pending" });

    const invalid = await app.request(`http://x${base}/events`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        type: "user.humanInputResponse",
        clientEventId: crypto.randomUUID(),
        payload: {
          requestId: fixture.requestId,
          response: { outcome: "answered", answers: [] },
        },
      }),
    });
    expect(invalid.status).toBe(422);

    const disallowedSkip = await app.request(`http://x${base}/events`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        type: "user.humanInputResponse",
        clientEventId: crypto.randomUUID(),
        payload: {
          requestId: fixture.requestId,
          response: { outcome: "skipped" },
        },
      }),
    });
    expect(disallowedSkip.status).toBe(409);

    const beforeSignals = approvalSignals;
    const responseClientEventId = crypto.randomUUID();
    const accepted = await app.request(`http://x${base}/events`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        type: "user.humanInputResponse",
        clientEventId: responseClientEventId,
        payload: {
          requestId: fixture.requestId,
          response: {
            outcome: "answered",
            answers: [{ questionId: "environment", values: ["staging"] }],
          },
        },
      }),
    });
    expect(accepted.status).toBe(202);
    const acceptedBody = await accepted.json();
    expect(acceptedBody).toMatchObject({
      type: "user.humanInputResponse",
      payload: {
        requestId: fixture.requestId,
        response: { outcome: "answered" },
      },
    });
    expect(approvalSignals).toBe(beforeSignals + 1);

    const signalsAfterAcceptance = approvalSignals;
    const duplicate = await app.request(`http://x${base}/events`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        type: "user.humanInputResponse",
        clientEventId: responseClientEventId,
        payload: {
          requestId: fixture.requestId,
          response: {
            outcome: "answered",
            answers: [{ questionId: "environment", values: ["staging"] }],
          },
        },
      }),
    });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({
      id: acceptedBody.id,
      payload: { response: { outcome: "answered" } },
    });
    expect(approvalSignals).toBe(signalsAfterAcceptance);
  });

  test("accepts empty optional text, Skip, and deadline expiry as terminal outcomes", async () => {
    const optional = await frozenFixture({ optionalText: true });
    const optionalBase = `/v1/workspaces/${optional.workspaceId}/sessions/${optional.sessionId}`;
    const optionalResponse = await app.request(`http://x${optionalBase}/events`, {
      method: "POST",
      headers: { authorization: optional.authorization, "content-type": "application/json" },
      body: JSON.stringify({
        type: "user.humanInputResponse",
        clientEventId: crypto.randomUUID(),
        payload: {
          requestId: optional.requestId,
          response: { outcome: "answered", answers: [] },
        },
      }),
    });
    expect(optionalResponse.status).toBe(202);
    expect(await optionalResponse.json()).toMatchObject({
      payload: {
        requestId: optional.requestId,
        response: { outcome: "answered", answers: [] },
      },
    });

    const skippable = await frozenFixture({ allowSkip: true });
    const skipResponse = await app.request(
      `http://x/v1/workspaces/${skippable.workspaceId}/sessions/${skippable.sessionId}/events`,
      {
        method: "POST",
        headers: { authorization: skippable.authorization, "content-type": "application/json" },
        body: JSON.stringify({
          type: "user.humanInputResponse",
          clientEventId: crypto.randomUUID(),
          payload: {
            requestId: skippable.requestId,
            response: { outcome: "skipped" },
          },
        }),
      },
    );
    expect(skipResponse.status).toBe(202);
    expect(await skipResponse.json()).toMatchObject({
      payload: { requestId: skippable.requestId, response: { outcome: "skipped" } },
    });

    const expired = await frozenFixture({ expiresAt: new Date(Date.now() - 1_000) });
    const expiredBase = `/v1/workspaces/${expired.workspaceId}/sessions/${expired.sessionId}`;
    const pending = await app.request(
      `http://x${expiredBase}/human-input-requests?status=pending`,
      {
        headers: { authorization: expired.authorization },
      },
    );
    expect(pending.status).toBe(200);
    expect(await pending.json()).toEqual({ requests: [] });

    const expiryResponse = await app.request(`http://x${expiredBase}/events`, {
      method: "POST",
      headers: { authorization: expired.authorization, "content-type": "application/json" },
      body: JSON.stringify({
        type: "user.humanInputResponse",
        clientEventId: crypto.randomUUID(),
        payload: {
          requestId: expired.requestId,
          response: { outcome: "answered", answers: [] },
        },
      }),
    });
    expect(expiryResponse.status).toBe(202);
    expect(await expiryResponse.json()).toMatchObject({
      payload: { requestId: expired.requestId, response: { outcome: "expired" } },
    });

    const repeatedExpiry = await app.request(`http://x${expiredBase}/events`, {
      method: "POST",
      headers: { authorization: expired.authorization, "content-type": "application/json" },
      body: JSON.stringify({
        type: "user.humanInputResponse",
        clientEventId: crypto.randomUUID(),
        payload: {
          requestId: expired.requestId,
          response: { outcome: "skipped" },
        },
      }),
    });
    expect(repeatedExpiry.status).toBe(200);
    expect(await repeatedExpiry.json()).toMatchObject({
      payload: { requestId: expired.requestId, response: { outcome: "expired" } },
    });
  });
});

/** One question about "Example login" that goes to Only me, unless told otherwise. */
function onlyMeQuestion(
  id: string,
  secret: Partial<NonNullable<HumanInputQuestion["secret"]>> = {},
): HumanInputQuestion {
  return {
    ...SECRET_QUESTION,
    id,
    secret: { ...SECRET_QUESTION.secret!, saveTo: "user", allowGenerate: true, ...secret },
  };
}

const inChosenVault = (field: string) =>
  formatSecretReference({ vault: "Chosen", item: "Example login", field });

/** The value the agent gets for the reference an accepted answer gave it. */
async function valueOf(
  f: Awaited<ReturnType<typeof chosenVaultFixture>>,
  accepted: {
    body: { payload: { response: { answers: Array<{ secret: { reference: string } }> } } };
  },
) {
  const resolved = await createSecretResolver(
    { db: client.db, encryptionKey: ENCRYPTION_KEY },
    { ...f.context, kind: "human", verifiedHuman: true, viaApiKey: false },
    {
      capabilityEnabled: true,
      providersForSubject: () => createVaultProviderRegistry({ host: async () => f.fake }),
    },
  ).resolve([parseSecretReference(accepted.body.payload.response.answers[0]!.secret.reference)], {
    surface: "mcp",
    toolName: "example_login",
  });
  const [entry] = resolved.values();
  return (entry!.material as { value: string }).value;
}

/** A person whose chat asks `questions`, and who has a connected vault named Chosen. */
async function chosenVaultFixture(
  questions: HumanInputQuestion[],
  takesNewSecrets = true,
  expiresAt: Date | null = null,
) {
  const fixture = await frozenFixture({
    secretQuestion: "saved-logins-on",
    secretQuestions: questions,
    externalAsker: true,
    expiresAt,
  });
  const { accountId, workspaceId, sessionId, subjectId, requestId } = fixture;
  const context = { kind: "subject" as const, accountId, workspaceId, subjectId };
  const writable = providerOperations(createFakeVaultProvider().capabilities());
  const fake = createFakeVaultProvider({
    vaults: [
      { externalVaultId: "chosen", name: "Chosen" },
      { externalVaultId: "theirs", name: "Theirs" },
    ],
    // Bitwarden's kinds of items that a card can ask for.
    capabilities: {
      operations: { ...writable, createItemTypes: [...writable.createItemTypes, "ssh_key"] },
    },
  });
  hostVaults = fake;
  /** Links one of the two vaults for a person, and makes it take their new secrets. */
  const link = async (who: typeof context, name: string, takes: boolean) => {
    const linked = await linkProviderVault(client.db, who, {
      ownerKind: "user",
      name,
      source: "host",
      providerVaultRef: name.toLowerCase(),
      mode: "read_write",
    });
    await syncLinkedProviderVault({
      db: client.db,
      context: who,
      vaultId: linked.id,
      providers: createVaultProviderRegistry({ host: async () => fake }),
      force: true,
    });
    if (takes) {
      const { generation } = await getVault(client.db, who, { vaultId: linked.id });
      await updateVault(client.db, who, {
        vaultId: linked.id,
        expectedGeneration: generation,
        takesNewSecrets: true,
      });
    }
    return linked;
  };
  const linked = await link(context, "Chosen", takesNewSecrets);
  const organizationKey = await vaultHostToken(accountId, externalVaultPermissions);
  let authorization = organizationKey;
  const headers = (actor = fixture.external!) => ({
    authorization,
    "x-opengeni-external-actor": actor.header,
    "content-type": "application/json",
  });
  /** From now on requests come with a host key that has only these permissions. */
  const limitTo = async (permissions: Permission[]) => {
    authorization = await vaultHostToken(accountId, permissions);
  };
  const session = `http://x/v1/workspaces/${workspaceId}/sessions/${sessionId}`;
  const card = async (actor?: Awaited<ReturnType<typeof externalVaultActor>>) =>
    await (
      await app.request(`${session}/human-input-requests/${requestId}`, {
        headers: headers(actor),
      })
    ).json();
  const answer = async (
    secretAnswers: Array<Record<string, unknown>>,
    actor?: Awaited<ReturnType<typeof externalVaultActor>>,
    answers: Array<Record<string, unknown>> = [],
  ) => {
    const response = await app.request(`${session}/events`, {
      method: "POST",
      headers: headers(actor),
      body: JSON.stringify({
        type: "user.humanInputResponse",
        payload: { requestId, response: { outcome: "answered", answers }, secretAnswers },
      }),
    });
    const text = await response.text();
    const json = response.headers.get("content-type")?.includes("json");
    return { status: response.status, text, body: json ? JSON.parse(text) : null };
  };
  const ctx = { connectionId: null, budget: createProviderCallBudget(1_000) };
  const inChosen = async () =>
    await Promise.all(
      (await fake.listItems(ctx, "chosen")).map(async (item) => {
        const read = await fake.readFields(
          ctx,
          "chosen",
          item.externalItemId,
          item.fields.map((field) => field.externalFieldId),
        );
        return {
          name: item.name,
          type: item.type,
          fields: Object.fromEntries(
            item.fields.map((field, index) => [
              field.name,
              (read[index]!.material as { value: string }).value,
            ]),
          ),
        };
      }),
    );
  /** Items in Opengeni's own vaults of this organization. */
  const inOpengeni = async () =>
    (
      await shared.admin<Array<{ name: string; owner: string }>>`
        select item.name, vault.owner_kind as owner from vault_items item
        join vaults vault on vault.id = item.vault_id
        where vault.account_id = ${accountId}::uuid and vault.source = 'opengeni'
        order by item.name`
    ).map(({ name, owner }) => `${owner}:${name}`);
  /** Whether a value reached the chat's events or its stored question. */
  const inChat = async (value: string) => {
    const [row] = await shared.admin<Array<{ hits: number }>>`
      select (select count(*)::int from session_events
          where session_id = ${sessionId}::uuid and payload::text like ${`%${value}%`})
        + (select count(*)::int from session_human_input_requests request
          where request.session_id = ${sessionId}::uuid
            and request::text like ${`%${value}%`}) as hits`;
    return row!.hits > 0;
  };
  const writes = () => fake.calls.filter((call) => call.op === "writeItem").length;
  return {
    ...fixture,
    context,
    fake,
    vaultId: linked.id,
    link,
    limitTo,
    card,
    answer,
    inChosen,
    inOpengeni,
    inChat,
    writes,
  };
}

describe("answers to secret questions follow the vault chosen for new secrets", () => {
  test("an Only me answer is saved there, and only its reference reaches the chat", async () => {
    const f = await chosenVaultFixture([
      onlyMeQuestion("password"),
      onlyMeQuestion("pin", { field: "pin" }),
      onlyMeQuestion("for-chat", { item: "Chat login", saveTo: "task" }),
    ]);
    expect(await f.card()).toMatchObject({
      secretSaveTargets: ["user", "task", "workspace"],
      newSecretsVault: {
        name: "Chosen",
        questionIds: ["password", "pin", "for-chat"],
        problem: null,
      },
    });
    // Another person sees nothing of the choice.
    expect((await f.card(await externalVaultActor(f))).newSecretsVault).toBeUndefined();

    const value = `canary-${crypto.randomUUID()}`;
    const accepted = await f.answer([
      { questionId: "password", saveTo: "user", value, username: "octo@example.test" },
      { questionId: "pin", saveTo: "user", value: `${value}-pin` },
      { questionId: "for-chat", saveTo: "task", value: `${value}-chat` },
    ]);
    expect(accepted.status).toBe(202);
    expect(accepted.text).not.toContain(value);
    expect(await f.inChat(value)).toBe(false);
    expect(await f.inChat("octo@example.test")).toBe(true);
    // Two fields of one item are one item, and the answer for the chat stays its own.
    expect(await f.inChosen()).toEqual([
      {
        name: "Example login",
        type: "login",
        fields: { username: "octo@example.test", password: value, pin: `${value}-pin` },
      },
    ]);
    expect(f.writes()).toBe(1);
    expect(await f.inOpengeni()).toEqual(["task:Chat login"]);
    const answers = accepted.body.payload.response.answers;
    expect(answers[0].secret).toEqual({
      reference: inChosenVault("password"),
      username: "octo@example.test",
      vaultName: "Chosen",
      itemName: "Example login",
      saveTo: "user",
    });
    expect(answers[1].secret.reference).toBe(inChosenVault("pin"));

    // The reference it gave resolves to the value.
    expect(await valueOf(f, accepted)).toBe(value);
  });

  test("a generated password and an SSH key are saved whole", async () => {
    const f = await chosenVaultFixture([
      onlyMeQuestion("generated"),
      onlyMeQuestion("key", { item: "Deploy key", itemType: "ssh_key", field: "private key" }),
    ]);
    const generatedKey = await f.answer([
      { questionId: "generated", saveTo: "user", generate: {} },
      { questionId: "key", saveTo: "user", generate: {} },
    ]);
    expect(generatedKey.status).toBeGreaterThanOrEqual(400);
    expect(await f.inChosen()).toEqual([]);

    const { privateKey } = generateSshKeyPair();
    const accepted = await f.answer([
      { questionId: "generated", saveTo: "user", generate: { length: 24 } },
      { questionId: "key", saveTo: "user", value: privateKey },
    ]);
    expect(accepted.status).toBe(202);
    const [login, key] = await f.inChosen();
    expect(login!.fields.password).toHaveLength(24);
    expect(accepted.text).not.toContain(login!.fields.password!);
    expect(key!.type).toBe("ssh_key");
    expect(key!.fields["private key"]).toBe(privateKey);
    expect(key!.fields["public key"]).toStartWith("ssh-ed25519 ");
    expect(key!.fields.fingerprint).toStartWith("SHA256:");
  });

  test("what Private already has stays there, and without a choice everything does", async () => {
    const f = await chosenVaultFixture([
      onlyMeQuestion("old", { item: "Old login" }),
      onlyMeQuestion("new", { item: "New login" }),
    ]);
    const mine = await ensureDefaultVault(client.db, f.context, {
      workspaceId: f.workspaceId,
      ownerKind: "user",
    });
    await upsertVaultItem(client.db, f.context, {
      vaultId: mine.id,
      name: "Old login",
      type: "login",
      fields: [
        {
          name: "password",
          kind: "concealed",
          valueSize: 3,
          valueEncrypted: encryptEnvironmentValue(ENCRYPTION_KEY, "old"),
        },
      ],
    });
    expect((await f.card()).newSecretsVault.questionIds).toEqual(["new"]);
    const accepted = await f.answer([
      { questionId: "old", saveTo: "user", value: "changed" },
      { questionId: "new", saveTo: "user", value: "new" },
    ]);
    expect(accepted.status).toBe(202);
    expect(
      accepted.body.payload.response.answers.map(
        (given: { secret: { vaultName: string } }) => given.secret.vaultName,
      ),
    ).toEqual(["Private", "Chosen"]);
    expect((await f.inChosen()).map((item) => item.name)).toEqual(["New login"]);
    expect(await f.inOpengeni()).toEqual(["user:Old login"]);

    const plain = await chosenVaultFixture([onlyMeQuestion("password")], false);
    expect((await plain.card()).newSecretsVault).toBeUndefined();
    const saved = await plain.answer([{ questionId: "password", saveTo: "user", value: "v" }]);
    expect(saved.body.payload.response.answers[0].secret.vaultName).toBe("Private");
    expect(await plain.inChosen()).toEqual([]);
  });

  test("an unusable vault is said on the card, and the answer is refused and saved nowhere", async () => {
    const f = await chosenVaultFixture([onlyMeQuestion("password")]);
    const value = `canary-${crypto.randomUUID()}`;
    const send = () => f.answer([{ questionId: "password", saveTo: "user", value }]);
    const refused = async (reason: string, problem: string | null) => {
      expect((await f.card()).newSecretsVault.problem).toBe(problem);
      const response = await send();
      expect(response.status).toBe(422);
      expect(response.text).toContain(
        `Example login was not saved. You chose Chosen for new secrets, and it can't be used now: ${reason}. What you typed is still here: try again, or choose another place under Save to.`,
      );
      expect(response.text).toContain('"code":"secret_answer_not_saved"');
      expect(response.text).not.toContain(value);
      expect(await f.inChat(value)).toBe(false);
      expect((await f.card()).status).toBe("pending");
      expect(await f.inOpengeni()).toEqual([]);
    };

    const setPolicy = async (policy: Parameters<typeof setSessionVaultPolicy>[2]["policy"]) =>
      await setSessionVaultPolicy(client.db, f.context, { sessionId: f.sessionId, policy });
    await setPolicy({ mode: "selected", vaultIds: [] });
    await refused("this chat's own list of vaults leaves it out", "not_in_chat_list");
    await setPolicy({ mode: "all" });

    await shared.admin`update vaults set mode = 'read_only' where id = ${f.vaultId}::uuid`;
    await refused("it is read-only", "read_only");
    await shared.admin`update vaults set mode = 'read_write', allowed_workspace_ids = '{}'
      where id = ${f.vaultId}::uuid`;
    await refused(
      "it isn't available in this workspace. You can add this workspace under Available in… on the vault's page",
      "not_available_here",
    );
    await shared.admin`update vaults set allowed_workspace_ids = null
      where id = ${f.vaultId}::uuid`;

    hostVaults = {
      ...f.fake,
      writeItem: async () => {
        throw new VaultProviderError("provider_unavailable", "The server did not answer.");
      },
    };
    await refused("The server did not answer", null);
    expect(await f.inChosen()).toEqual([]);

    // A vault that never confirmed may still have saved it, and says so.
    hostVaults = {
      ...f.fake,
      writeItem: async () => {
        throw new Error("socket closed");
      },
    };
    const unknown = await send();
    expect(unknown.status).toBe(422);
    expect(unknown.text).toContain(
      "Chosen did not confirm saving Example login. It may have been applied: check the vault before trying again. What you typed is still here.",
    );
    expect(unknown.text).toContain('"code":"secret_answer_not_saved"');
    expect((await f.card()).status).toBe("pending");

    // Once the vault answers, the same answer goes through.
    hostVaults = f.fake;
    expect((await send()).status).toBe(202);
    expect((await f.inChosen()).map((item) => item.name)).toEqual(["Example login"]);
    // A second answer to a settled question saves nothing more.
    const writes = f.writes();
    await send();
    expect(f.writes()).toBe(writes);
  });

  test("a vault that needs sign-in is tried, and an answer saved but not listed yet counts", async () => {
    const f = await chosenVaultFixture([onlyMeQuestion("password")]);
    await shared.admin`update vaults set sync_status = 'auth_expired'
      where id = ${f.vaultId}::uuid`;
    expect((await f.card()).newSecretsVault.problem).toBe("needs_sign_in");
    const unlessWritten = async <T>(read: () => Promise<T>) => {
      if (f.writes() > 0) throw new VaultProviderError("provider_unavailable", "down");
      return await read();
    };
    hostVaults = {
      ...f.fake,
      listItems: (...args) => unlessWritten(() => f.fake.listItems(...args)),
      listVaults: (...args) => unlessWritten(() => f.fake.listVaults(...args)),
    };
    const accepted = await f.answer([{ questionId: "password", saveTo: "user", value: "v" }]);
    expect(accepted.status).toBe(202);
    expect(accepted.body.payload.response.answers[0].secret.reference).toBe(
      inChosenVault("password"),
    );
    expect(await f.inChosen()).toHaveLength(1);
    expect(await f.inOpengeni()).toEqual([]);
  });

  test("the reference is for the item that got the answer, however the vault changed meanwhile", async () => {
    const only = (value: string) => [{ questionId: "password", saveTo: "user", value }];
    const inVault = (value: string) => ({
      name: "Example login",
      type: "login" as const,
      websites: [],
      fields: [{ name: "password", kind: "concealed" as const, value }],
    });
    const ctx = { connectionId: null, budget: createProviderCallBudget(1_000) };

    // Added in the vault itself since the last sync.
    const added = await chosenVaultFixture([onlyMeQuestion("password")]);
    await added.fake.writeItem(ctx, "chosen", inVault("old"));
    const typed = await added.answer(only("typed"));
    expect(typed.status).toBe(202);
    expect(await valueOf(added, typed)).toBe("typed");
    expect((await added.inChosen()).map((item) => item.fields.password)).toEqual(["typed"]);

    // Saved, but never confirmed; then the person corrects the value.
    const unconfirmed = await chosenVaultFixture([onlyMeQuestion("password")]);
    hostVaults = {
      ...unconfirmed.fake,
      writeItem: async (...args) => {
        await unconfirmed.fake.writeItem(...args);
        throw new Error("socket closed");
      },
    };
    expect((await unconfirmed.answer(only("wrong"))).status).toBe(422);
    hostVaults = unconfirmed.fake;
    const right = await unconfirmed.answer(only("right"));
    expect(await valueOf(unconfirmed, right)).toBe("right");
    expect(await unconfirmed.inChosen()).toHaveLength(1);

    // Added in the vault just before the save: two items share the name.
    const raced = await chosenVaultFixture([onlyMeQuestion("password")]);
    hostVaults = {
      ...raced.fake,
      writeItem: async (...args) => {
        await raced.fake.writeItem(ctx, "chosen", inVault("other"));
        return await raced.fake.writeItem(...args);
      },
    };
    const mine = await raced.answer(only("mine"));
    expect(await raced.inChosen()).toHaveLength(2);
    expect(await valueOf(raced, mine)).toBe("mine");
  });

  test("answers sent at the same time are saved one by one, as one item", async () => {
    const f = await chosenVaultFixture([onlyMeQuestion("password")]);
    let running = 0;
    let most = 0;
    hostVaults = {
      ...f.fake,
      writeItem: async (...args) => {
        most = Math.max(most, ++running);
        await Bun.sleep(300);
        running -= 1;
        return await f.fake.writeItem(...args);
      },
    };
    const values = ["one", "two", "three"];
    const sent = await Promise.all(
      values.map((value) => f.answer([{ questionId: "password", saveTo: "user", value }])),
    );
    const accepted = sent.filter((response) => response.status === 202);
    expect(accepted).toHaveLength(1);
    expect(most).toBe(1);
    expect(f.writes()).toBe(1);
    expect(await f.inChosen()).toHaveLength(1);
    expect(await valueOf(f, accepted[0]!)).toBe(values[sent.indexOf(accepted[0]!)]!);

    // A save whose process stopped holds the question only for a while.
    const g = await chosenVaultFixture([onlyMeQuestion("password")]);
    await shared.admin`update session_human_input_requests
      set saving_answer_id = ${crypto.randomUUID()}::uuid, saving_answer_until = now() + interval '2 seconds'
      where id = ${g.requestId}::uuid`;
    const started = Date.now();
    const later = await g.answer([{ questionId: "password", saveTo: "user", value: "later" }]);
    expect(later.status).toBe(202);
    expect(Date.now() - started).toBeGreaterThan(1_000);
    const [left] = await shared.admin`select saving_answer_id from session_human_input_requests
      where id = ${g.requestId}::uuid`;
    expect(left!.saving_answer_id).toBeNull();
  });

  test("a vault whose items can't be listed is refused before anything is written", async () => {
    const f = await chosenVaultFixture([onlyMeQuestion("password")]);
    hostVaults = {
      ...f.fake,
      listItems: async () => {
        throw new VaultProviderError("provider_unavailable", "The server did not answer.");
      },
    };
    const refused = await f.answer([{ questionId: "password", saveTo: "user", value: "v" }]);
    expect(refused.status).toBe(422);
    expect(refused.body.message).toBe(
      "Example login was not saved. You chose Chosen for new secrets, and it can't be used now: The server did not answer. What you typed is still here: try again, or choose another place under Save to.",
    );
    expect(f.writes()).toBe(0);
    hostVaults = f.fake;
    expect((await f.answer([{ questionId: "password", saveTo: "user", value: "v" }])).status).toBe(
      202,
    );
  });

  test("an answer refused after the save says that the vault has it", async () => {
    const f = await chosenVaultFixture([
      onlyMeQuestion("password"),
      onlyMeQuestion("chat", { item: "Chat login", saveTo: "task" }),
    ]);
    const only = { questionId: "password", saveTo: "user", value: "v" };
    const missing = await f.answer([
      only,
      { questionId: "chat", saveTo: "task", vaultId: crypto.randomUUID(), value: "c" },
    ]);
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe(
      "Example login is already saved in Chosen, but your answer was not accepted: vault not found. What you typed is still here.",
    );
    expect(missing.body.details.code).toBe("secret_answer_not_saved");
    expect((await f.card()).status).toBe("pending");

    await shared.admin`update sessions set status = 'idle' where id = ${f.sessionId}::uuid`;
    const late = await f.answer([only, { questionId: "chat", saveTo: "task", value: "c" }]);
    expect(late.status).toBe(409);
    expect(late.text).toContain(
      "Example login is already saved in Chosen, but your answer was not accepted: this question can't be answered right now. What you typed is still here.",
    );
    // Sending again updates the same item.
    expect(await f.inChosen()).toHaveLength(1);
  });

  test("an answer that can't be accepted, or names its own vault, never touches the chosen vault", async () => {
    const only = { questionId: "password", saveTo: "user", value: "v" };
    const expired = await chosenVaultFixture(
      [onlyMeQuestion("password")],
      true,
      new Date(Date.now() - 1_000),
    );
    expect((await expired.answer([only])).body.payload.response).toEqual({ outcome: "expired" });
    expect(expired.writes()).toBe(0);

    const f = await chosenVaultFixture([onlyMeQuestion("password")]);
    const invalid = await f.answer([only], undefined, [{ questionId: "unknown", values: ["x"] }]);
    expect(invalid.status).toBe(422);
    expect(f.writes()).toBe(0);

    const mine = await ensureDefaultVault(client.db, f.context, {
      workspaceId: f.workspaceId,
      ownerKind: "user",
    });
    expect((await f.answer([{ ...only, vaultId: mine.id }])).status).toBe(202);
    expect(f.writes()).toBe(0);
    expect(await f.inOpengeni()).toEqual(["user:Example login"]);

    // Without the right to save to Only me, the card doesn't offer the choice either.
    const limited = await chosenVaultFixture([onlyMeQuestion("password")]);
    await limited.limitTo(externalVaultPermissions.filter((each) => each !== "secrets:write"));
    const card = await limited.card();
    expect(card.newSecretsVault).toBeUndefined();
    expect(card.secretSaveTargets).not.toContain("user");
    expect((await limited.answer([only])).status).toBe(403);
    expect(limited.writes()).toBe(0);
  });

  test("another person's answer and one for this chat never touch the chosen vault", async () => {
    const f = await chosenVaultFixture([onlyMeQuestion("password")]);
    const other = await externalVaultActor(f);
    // Their own choice counts for their own chats, not for an answer to someone else's.
    await f.link({ ...f.context, subjectId: other.identity.subjectId }, "Theirs", true);
    expect((await f.card(other)).newSecretsVault).toBeUndefined();
    const only = { questionId: "password", saveTo: "user", value: "v" };
    expect((await f.answer([only], other)).status).toBe(403);
    expect((await f.answer([{ ...only, saveTo: "task" }])).status).toBe(202);
    expect(f.writes()).toBe(0);
    expect(await f.inOpengeni()).toEqual(["task:Example login"]);
  });
});

test("a bearer naming the initiating human cannot answer a Skill review or stamp human authority", async () => {
  const fixture = await frozenFixture({ skillReview: true });
  const base = `/v1/workspaces/${fixture.workspaceId}/sessions/${fixture.sessionId}`;
  const beforeSignals = approvalSignals;
  const response = await app.request(`http://x${base}/events`, {
    method: "POST",
    headers: { authorization: fixture.authorization, "content-type": "application/json" },
    body: JSON.stringify({
      type: "user.humanInputResponse",
      clientEventId: crypto.randomUUID(),
      payload: {
        requestId: fixture.requestId,
        response: {
          outcome: "answered",
          answers: [{ questionId: fixture.questions[0]!.id, values: ["save"] }],
        },
      },
    }),
  });
  expect(response.status).toBe(403);
  expect(approvalSignals).toBe(beforeSignals);
  const pending = await app.request(`http://x${base}/human-input-requests/${fixture.requestId}`, {
    headers: { authorization: fixture.authorization },
  });
  expect(await pending.json()).toMatchObject({ status: "pending", response: null });
  const [stored] = await shared.admin`
    SELECT skill_review_human_authorized AS authorized
    FROM session_human_input_requests WHERE id=${fixture.requestId}::uuid`;
  expect(stored?.authorized).toBe(false);
});
