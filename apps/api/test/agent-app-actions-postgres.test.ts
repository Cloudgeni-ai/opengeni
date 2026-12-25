import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  organizationAccessPresetPermissions,
  signDelegatedAccessToken,
  type OrganizationAccessPolicy,
} from "@opengeni/contracts";
import type { SessionWorkflowClient } from "@opengeni/core";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  decidePendingPersonalInstruction,
  getPersonalInstructionChange,
  getPersonalInstructions,
  getTeamsActor,
  getWorkspaceTeamsInstallation,
  initializeSessionStartAtomically,
  installTeamsBot,
  linkTeamsActor,
  listPersonalInstructionHistory,
  ownPrivateSubject,
  savePersonalInstructions,
  undoPersonalInstructionChange,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createApp, type AppDependencies } from "../src/app";
import { callOrganizationAction } from "../src/organization-mcp/run";

// App actions an agent runs as the person it acts for, through the real routes
// and as the restricted role: removing Teams, and undoing or dismissing a
// change to the person's own instructions. What accepts a change stays theirs.
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
const noop = async () => undefined;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("agent-app-actions", "public");
  if (!acquired) throw new Error("Agent app action tests require real PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const FULL: OrganizationAccessPolicy = {
  preset: "full",
  permissions: organizationAccessPresetPermissions("full"),
  workspaceScope: { kind: "all" },
};
const SECRET = "agent-app-actions-test-secret";
const ROOT = "/v1/workspaces/:workspaceId";
const UNDO = `POST ${ROOT}/personal-instructions/changes/:revisionId/undo`;
const DISMISS = `POST ${ROOT}/personal-instructions/changes/:revisionId/dismiss`;
const REMOVE_BOT = `DELETE ${ROOT}/integrations/teams/bot`;
const UNLINK = `DELETE ${ROOT}/integrations/teams/link`;

async function fixture() {
  const admin = shared.admin;
  const [accountId, workspaceId] = [crypto.randomUUID(), crypto.randomUUID()];
  const [administrator, member] = [`user:${crypto.randomUUID()}`, `user:${crypto.randomUUID()}`];
  await admin.begin(async (tx) => {
    await tx`insert into managed_accounts (id, name) values (${accountId}, 'App actions')`;
    await tx`insert into workspaces (id, account_id, name) values (${workspaceId}, ${accountId}, 'Team')`;
    await tx`insert into workspace_inference_controls (workspace_id, account_id)
      values (${workspaceId}, ${accountId})`;
    for (const subject of [administrator, member]) {
      const id = subject.slice("user:".length);
      await tx`insert into auth_users (id, name, email, email_verified)
        values (${id}, 'Person', ${`${id}@example.test`}, true)`;
    }
    await tx`set local session_replication_role = replica`;
    for (const [subject, permissions] of [
      [administrator, ["workspace:admin"]],
      [member, ["workspace:read", "sessions:read", "sessions:create"]],
    ] as const) {
      await tx`insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
        values (${accountId}, ${subject}, 'member', 'active', ${crypto.randomUUID()})`;
      await tx`insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
        values (${accountId}, ${workspaceId}, ${subject}, 'member', ${tx.json([...permissions])})`;
    }
  });
  const app = createApp({
    db: client.db,
    bus: new MemoryEventBus(),
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret: SECRET,
      sandboxBackend: "none",
    }),
    objectStorage: null,
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
    } as unknown as SessionWorkflowClient,
    managedAuth: null,
  } as unknown as AppDependencies);
  const agentOf =
    (subjectId: string, access = FULL) =>
    async (id: string, ids: Record<string, string> = {}) => {
      const result = await callOrganizationAction(
        {
          caller: { kind: "person", accountId, subjectId, access },
          origin: "http://opengeni.test",
          dispatch: async (request) => await app.fetch(request),
        },
        { id, pathParameters: { workspaceId, ...ids }, query: {} },
      );
      return (result.content[0] as { text: string }).text;
    };
  /** The status an agent's own token gets, from a live turn in a chat the person started. */
  const withOwnToken = async (startedBy: string, method: string, path: string) => {
    const scope = { accountId, workspaceId };
    const session = await createSession(client.db, {
      ...scope,
      initialMessage: "Tidy up",
      model: "test-model",
      resources: [],
      metadata: {},
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: startedBy },
      createdByContext: {},
    });
    await initializeSessionStartAtomically(client.db, {
      ...scope,
      sessionId: session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
      goal: null,
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("turn not claimed");
    const token = await signDelegatedAccessToken(SECRET, {
      ...scope,
      subjectId: "worker:app-actions",
      principalKind: "agent_attempt",
      permissions: ["workspace:admin", "workspace:read", "sessions:read", "sessions:create"],
      sessionId: session.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
      exp: Math.floor(Date.now() / 1000) + 3600,
    } as Parameters<typeof signDelegatedAccessToken>[1]);
    const response = await app.request(`http://opengeni.test/v1/workspaces/${workspaceId}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: response.status, text: await response.text() };
  };
  return { accountId, workspaceId, administrator, member, agentOf, withOwnToken, app };
}

test("an agent removes Teams as its person can: their own link, and the bot only as an admin", async () => {
  const f = await fixture();
  const scope = { accountId: f.accountId, workspaceId: f.workspaceId };
  await installTeamsBot(client.db, {
    ...scope,
    actorId: crypto.randomUUID(),
    tenantId: crypto.randomUUID(),
    subjectId: f.administrator,
    nonce: crypto.randomUUID(),
  });
  const installation = async () => (await getWorkspaceTeamsInstallation(client.db, f.workspaceId))!;
  const actorId = crypto.randomUUID();
  await linkTeamsActor(client.db, await installation(), {
    actorId,
    subjectId: f.member,
    nonce: crypto.randomUUID(),
  });
  const linked = async () => await getTeamsActor(client.db, await installation(), actorId);

  // Without a signed-in browser or an agent acting as someone, nothing changes.
  const anonymous = await f.app.request(
    `http://opengeni.test/v1/workspaces/${f.workspaceId}/integrations/teams/link`,
    { method: "DELETE" },
  );
  expect([401, 403]).toContain(anonymous.status);

  // An agent's own token acts as nobody, whatever permissions it carries.
  for (const what of ["bot", "link"])
    expect(
      (await f.withOwnToken(f.administrator, "DELETE", `/integrations/teams/${what}`)).status,
    ).toBe(401);
  expect((await installation()).active).toBe(true);

  // Someone else's agent unlinks only its own person.
  expect(await f.agentOf(f.administrator)(UNLINK)).toContain('"removed":true');
  expect(await linked()).toBe(f.member);

  const member = f.agentOf(f.member);
  expect(await member(REMOVE_BOT)).toContain("workspace:admin");
  const readOnly = f.agentOf(f.administrator, {
    preset: "custom",
    permissions: ["account:read", "workspace:read"],
    workspaceScope: { kind: "all" },
  });
  expect(await readOnly(REMOVE_BOT)).toContain("read only");
  expect((await installation()).active).toBe(true);

  // Unlinking takes the access linking does, not only reading chats.
  const reader = f.agentOf(f.member, {
    preset: "custom",
    permissions: ["account:read", "workspace:read", "sessions:read", "files:upload"],
    workspaceScope: { kind: "all" },
  });
  expect(await reader(UNLINK)).toContain("sessions:create");
  expect(await linked()).toBe(f.member);

  // The answer says whether something was removed.
  expect(await member(UNLINK)).toContain('"removed":true');
  expect(await linked()).toBeNull();
  expect(await member(UNLINK)).toContain('"removed":false');
  expect(await f.agentOf(f.administrator)(REMOVE_BOT)).toContain('"removed":true');
  expect((await installation()).active).toBe(false);
  expect(await f.agentOf(f.administrator)(REMOVE_BOT)).toContain('"removed":false');
  const elsewhere = await fixture();
  expect(await elsewhere.agentOf(elsewhere.administrator)(UNLINK)).toContain('"removed":false');

  // Connecting and linking stay with the person.
  for (const id of [
    `PUT ${ROOT}/integrations/teams/bot`,
    `POST ${ROOT}/integrations/teams/bot/microsoft-sign-in`,
    `POST ${ROOT}/integrations/teams/link`,
    `POST ${ROOT}/integrations/teams/link/microsoft-sign-in`,
  ])
    expect(await f.agentOf(f.administrator)(id)).toContain("isn't available to connected agents");
}, 180_000);

test("an agent undoes or dismisses a change to its person's instructions, and never applies one", async () => {
  const f = await fixture();
  const mine = {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: ownPrivateSubject(f.member),
  };
  const save = async (
    content: string,
    expectedVersion: number,
    status: "applied" | "pending",
    source: "agent" | "human" = "agent",
  ) =>
    (
      await savePersonalInstructions(client.db, {
        ...mine,
        content,
        expectedVersion,
        source,
        status,
        operationId: crypto.randomUUID(),
      })
    ).revision.id;
  const text = async () => (await getPersonalInstructions(client.db, mine)).content;
  const state = async (revisionId: string) =>
    (await getPersonalInstructionChange(client.db, { ...mine, revisionId })).state;
  const agent = f.agentOf(f.member);
  const someoneElse = f.agentOf(f.administrator);

  await save("Be brief.", 0, "applied");
  const applied = await save("Be brief. Answer in French.", 1, "applied");
  expect(await someoneElse(UNDO, { revisionId: applied })).not.toContain('"state"');
  expect(await text()).toBe("Be brief. Answer in French.");
  const own = async (revisionId: string, action: string) =>
    await f.withOwnToken(
      f.member,
      "POST",
      `/personal-instructions/changes/${revisionId}/${action}`,
    );
  expect(await own(applied, "undo")).toMatchObject({
    status: 403,
    text: expect.stringContaining("Agents change personal instructions"),
  });
  expect(await text()).toBe("Be brief. Answer in French.");
  expect(await agent(UNDO, { revisionId: applied })).toContain('"state":"undone"');
  expect(await text()).toBe("Be brief.");
  // History says an agent undid it.
  const history = async () =>
    (await listPersonalInstructionHistory(client.db, mine)).revisions.map(
      ({ source, content, undoneByAgent }) => ({ source, content, undoneByAgent }),
    );
  expect((await history())[0]).toEqual({
    source: "undo",
    content: "Be brief.",
    undoneByAgent: true,
  });
  // What the person removed stays removed, and an Undo isn't undone.
  const undo = (await getPersonalInstructions(client.db, mine)).revisionId!;
  expect(await agent(UNDO, { revisionId: undo })).toContain("only undo a change an agent made");
  const cleared = await save("", 3, "applied", "human");
  expect(await agent(UNDO, { revisionId: cleared })).toContain("only undo a change an agent made");
  expect(await text()).toBe("");
  await save("Be brief.", 4, "applied", "human");

  // A suggestion the person accepted stays accepted; they can still undo it themselves.
  const accepted = await save("", 5, "pending");
  await decidePendingPersonalInstruction(client.db, {
    ...mine,
    revisionId: accepted,
    decision: "apply",
  });
  expect(await agent(UNDO, { revisionId: accepted })).toContain("person didn't approve it");
  expect(await state(accepted)).toBe("applied");
  await undoPersonalInstructionChange(client.db, { ...mine, revisionId: accepted });
  expect(await text()).toBe("Be brief.");
  // An older change doesn't say whether they accepted it, so it is refused too.
  const older = await save("Be long.", 7, "applied");
  await shared.admin`update personal_instruction_revisions set accepted_by_person = null
    where id = ${older}`;
  expect(await agent(UNDO, { revisionId: older })).toContain("person didn't approve it");
  expect(await state(older)).toBe("applied");
  await undoPersonalInstructionChange(client.db, { ...mine, revisionId: older });
  // An agent's undo of an agent's direct change still works.
  const direct = await save("Be long.", 9, "applied");
  expect(await agent(UNDO, { revisionId: direct })).toContain('"state":"undone"');
  expect(await text()).toBe("Be brief.");

  const version = (await getPersonalInstructions(client.db, mine)).version;
  const suggested = await save("Be brief. Answer in German.", version, "pending");
  // Neither the shared decision route nor a made-up action accepts it.
  for (const [id, action] of [
    ["decidePersonalInstructionChange", "apply"],
    ["decidePersonalInstructionChange", "dismiss"],
    [`POST ${ROOT}/personal-instructions/changes/:revisionId/apply`, "apply"],
  ] as const)
    expect(await agent(id, { revisionId: suggested, action })).toMatch(
      /isn't available to connected agents|No action/u,
    );
  expect(await agent(DISMISS, { revisionId: `${suggested}/../${suggested}/apply` })).not.toContain(
    '"state"',
  );
  expect(await state(suggested)).toBe("pending");
  expect((await own(suggested, "dismiss")).status).toBe(403);
  expect(await someoneElse(DISMISS, { revisionId: suggested })).not.toContain('"state"');
  expect(await state(suggested)).toBe("pending");
  expect(await agent(DISMISS, { revisionId: suggested })).toContain('"state":"dismissed"');
  expect(await text()).toBe("Be brief.");
}, 180_000);
