import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { AccessGrant } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  beginConnectorActionExecution,
  claimSessionWorkForAttempt,
  createDb,
  createManagedOrganization,
  prepareConnectorActionApproval,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import { createSessionAdminReach } from "../src/mcp/session-admin-access-tools";
import { callOrganizationAction } from "../src/organization-mcp/run";

/* End to end through the real app and PostgreSQL: a chat with full access in
   its own workspace. What stays there runs without asking; everything that
   reaches further, gives access or handles a secret runs only once the person
   allowed exactly that call. The API decides, whatever the chat's card did. */

setDefaultTimeout(120_000);
const origin = "http://opengeni.test";
let shared: SharedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-workspace-access-e2e");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

function dependencies(): ApiRouteDeps {
  const noop = async () => undefined;
  return {
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "session-workspace-access-e2e-secret-32b",
      publicBaseUrl: origin,
      sandboxBackend: "none",
      mcpServers: [
        { id: "opengeni", name: "Opengeni", url: `${origin}/mcp`, cacheToolsList: false },
      ],
    }),
    db: client.db,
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
    objectStorage: {} as never,
    githubStateSecret: "session-workspace-access-e2e-state",
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({ embedder: undefined }) as never,
    resumeBoxById: async () => {
      throw new Error("sandbox resume is not used with backend=none");
    },
  } as unknown as ApiRouteDeps;
}

type Result = { text: string; isError: boolean };
type Tool = {
  handler: (
    args: unknown,
    extra: unknown,
  ) => Promise<{ content: { text: string }[]; isError?: boolean }>;
};

const NOT_CONFIRMED = "Nothing was run: this chat's full access covers changes in this workspace";

test("full access in the workspace: what stays there runs, the rest waits for exactly that yes", async () => {
  const deps = dependencies();
  const app = createApp(deps);
  const email = `workspace-access-${crypto.randomUUID()}@example.test`;
  const password = "password1234";
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  await post("/v1/auth/sign-up/email", { name: "Maja Berg", email, password });
  await settleDeferredManagedAuthEmails();
  await shared.admin`update auth_users set email_verified = true where email = ${email}`;
  const signIn = await post("/v1/auth/sign-in/email", { email, password, rememberMe: true });
  const cookie = signIn.headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="))!
    .split(";", 1)[0]!;
  const browser = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    await app.request(path, {
      method,
      headers: {
        ...headers,
        cookie,
        origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const [authUser] = await shared.admin<
    { id: string }[]
  >`select id from auth_users where email = ${email}`;
  const subjectId = `user:${authUser!.id}`;
  const organization = await createManagedOrganization(client.db, {
    subjectId,
    subjectLabel: email,
    name: "Acme Robotics",
    operationId: crypto.randomUUID(),
  });
  const organizationId = organization.organization.id;
  const addWorkspace = async (name: string) => {
    const id = crypto.randomUUID();
    await shared.admin`
      insert into workspaces (id, account_id, name) values (${id}, ${organizationId}, ${name})`;
    await shared.admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${id}, ${organizationId})`;
    await shared.admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id, subject_label, role, permissions)
      values (${organizationId}, ${id}, ${subjectId}, ${email}, 'admin',
        ${shared.admin.json(["workspace:admin", "api_keys:manage"])})`;
    return id;
  };
  const home = await addWorkspace("Acme");
  const other = await addWorkspace("Research");

  const startChat = async (workspaceId: string, body: object = {}) => {
    const created = await browser("POST", `/v1/workspaces/${workspaceId}/sessions`, {
      initialMessage: "look after this workspace",
      model: "scripted-model",
      ...body,
    });
    expect(created.status, await created.clone().text()).toBe(202);
    return ((await created.json()) as { id: string }).id;
  };
  const target = await startChat(other);
  const neighbour = await startChat(home, { goal: { text: "Keep the list short." } });
  const own = await startChat(home);
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, home, {
    sessionId: own,
    workflowId: `session-${own}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`turn was not claimed: ${claimed.reason}`);
  const identity = {
    accountId: organizationId,
    workspaceId: home,
    sessionId: own,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
    initiator: claimed.turn.initiator,
  };

  // The organization allows it, and the person gives it to this chat alone.
  const allowance = (choice: object) =>
    browser("PATCH", `/v1/organizations/${organizationId}/agent-admin-access`, choice);
  const accessPath = `/v1/workspaces/${home}/sessions/${own}`;
  const early = await browser("PUT", `${accessPath}/workspace-access`, {});
  expect(early.status, await early.clone().text()).toBe(409);
  expect((await allowance({ sessionAdminAccessAllowed: true })).status).toBe(200);
  // Today's route never takes a word about the new level for access everywhere.
  expect((await browser("PUT", `${accessPath}/admin-access`, { reach: "workspace" })).status).toBe(
    422,
  );
  const given = await browser("PUT", `${accessPath}/workspace-access`);
  expect(given.status, await given.clone().text()).toBe(200);
  expect(await given.json()).toMatchObject({
    active: false,
    grantedBy: null,
    canGrant: true,
    canRevoke: true,
    workspaceAccess: { active: true, expiresAt: null, grantedBy: { subjectId } },
  });

  const agent: AccessGrant = {
    accountId: organizationId,
    workspaceId: home,
    subjectId: `worker:${own}`,
    permissions: ["workspace:read", "sessions:create", "sessions:read", "sessions:control"],
    principalKind: "agent_attempt",
    metadata: {
      sessionId: own,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
      firstPartyMcpTools: ["sessions_list", "session_get", "session_queue_message"],
    },
  };
  const call = async (name: string, args: Record<string, unknown>): Promise<Result> => {
    const server = buildOpenGeniMcpServer(deps, agent, {
      appActions: {
        access: { origin, dispatch: async (request: Request) => await app.fetch(request) },
        startedByPerson: true,
        fullAccess: true,
        inWorkspaceOnly: true,
      },
    }) as unknown as { _registeredTools: Record<string, Tool> };
    try {
      const result = await server._registeredTools[name]!.handler(args, {});
      return {
        text: result.content.map((block) => block.text).join("\n"),
        isError: result.isError === true,
      };
    } catch (error) {
      // The MCP server answers a tool that throws with its message.
      return { text: errorMessage(error), isError: true };
    }
  };
  const action = (args: { id: string; pathParameters?: object; body?: unknown }) =>
    call("admin_action_call", { pathParameters: {}, query: {}, ...args });
  let approvals = 0;
  /** The person allows exactly this call in the chat, and the attempt starts running it. */
  const allow = async (toolName: string, args: Record<string, unknown>) => {
    const approvalId = `call-${++approvals}`;
    const ledgerCall = {
      approvalId,
      connectionId: `session-mcp:opengeni:${"0".repeat(64)}`,
      serverId: "opengeni",
      toolName,
      arguments: args,
      approvalMode: "session_mcp" as const,
      defaultDecision: "ask" as const,
      reviewContext: { kind: "generic" as const, title: "Allow this?" },
    };
    expect(await prepareConnectorActionApproval(client.db, identity, ledgerCall)).toMatchObject({
      decision: "ask",
    });
    const [event] = await shared.admin<{ id: string }[]>`
      select id from session_events where session_id = ${own} order by sequence desc limit 1`;
    await shared.admin`
      update connector_action_requests
      set status = 'approved', decision = 'approve', decision_by_subject_id = ${subjectId},
        decision_by_kind = 'human', decision_by_signed_in_person = true,
        decision_event_id = ${event!.id}, decided_at = now(), updated_at = now()
      where turn_id = ${identity.turnId} and approval_id = ${approvalId}`;
    expect(await beginConnectorActionExecution(client.db, identity, ledgerCall)).toMatchObject({
      allowed: true,
    });
  };
  const statusOf = (result: Result) => (JSON.parse(result.text) as { status: number }).status;

  // In the workspace, without asking: a new top-level chat, theirs…
  const created = await action({
    id: "createSession",
    body: {
      initialMessage: "Tidy the backlog",
      model: "scripted-model",
      agentAccess: "workspace",
      visibility: "workspace",
      memoryScope: "workspace",
      sandboxBackend: "none",
      agent: { capabilities: "all" },
      goal: { text: "An empty backlog", successCriteria: "Nothing older than a week" },
    },
  });
  expect(created.isError, created.text).toBe(false);
  const newChat = (JSON.parse(created.text) as { body: { id: string } }).body.id;
  const [row] = await shared.admin`
    select workspace_id, parent_session_id, created_by_kind, created_by_subject_id
    from sessions where id = ${newChat}`;
  expect({ ...row }).toEqual({
    workspace_id: home,
    parent_session_id: null,
    created_by_kind: "subject",
    created_by_subject_id: subjectId,
  });
  // …another chat's goal, and the workspace's own settings.
  const goal = await action({
    id: "updateGoal",
    pathParameters: { sessionId: neighbour },
    body: { status: "paused", rationale: "Not this week." },
  });
  expect(goal.isError, goal.text).toBe(false);
  const goalText = (values: object) => ({
    id: "updateGoal",
    pathParameters: { sessionId: neighbour },
    body: {
      changeKind: "refinement",
      expectedObjectiveRevision: 1,
      rationale: "Clearer",
      text: "Keep the list to ten.",
      successCriteria: "Ten or fewer",
      ...values,
    },
  });
  const loosened = await action(goalText({ mutationPolicy: "autonomous_adaptation" }));
  expect(loosened.text).toStartWith(NOT_CONFIRMED);
  const reworded = await action(goalText({}));
  expect(reworded.isError, reworded.text).toBe(false);
  const renamed = await action({ id: "updateWorkspace", body: { name: "Acme HQ" } });
  expect(renamed.isError, renamed.text).toBe(false);
  // The new chat doesn't inherit the level: it asks as any other.
  expect(
    await shared.admin`select 1 from session_workspace_access where session_id = ${newChat}`,
  ).toHaveLength(0);

  // The person's own choice for chats they start here: theirs to make, so it asks.
  const defaultPath = `/v1/workspaces/${home}/session-access-default`;
  const chosen = await action({
    id: "updateSessionAccessDefault",
    body: { workspaceAccess: true },
  });
  expect(chosen.text).toStartWith(NOT_CONFIRMED);
  expect(await (await browser("GET", defaultPath)).json()).toEqual({
    allowed: true,
    workspaceAccess: false,
  });
  expect((await browser("PUT", defaultPath, { workspaceAccess: true })).status).toBe(200);
  const levelOf = async (sessionId: string) =>
    (
      await shared.admin<{ granted_by_subject_id: string; expires_at: Date | null }[]>`
        select granted_by_subject_id, expires_at from session_workspace_access
        where session_id = ${sessionId}`
    ).map((stored) => ({ ...stored }));
  const level = [{ granted_by_subject_id: subjectId, expires_at: null }];
  const agentStarts = async () => {
    const answer = await action({
      id: "createSession",
      body: { initialMessage: "Look into the backlog", model: "scripted-model" },
    });
    expect(answer.isError, answer.text).toBe(false);
    return (JSON.parse(answer.text) as { body: { id: string } }).body.id;
  };
  // It covers chats the person starts, and top-level ones their agent starts for them.
  const startedByPerson = await startChat(home);
  expect(await levelOf(startedByPerson)).toEqual(level);
  expect(await levelOf(await agentStarts())).toEqual(level);
  // Nor one a page's code starts in the person's name; it can't fork a chat at all.
  const frame = { "x-opengeni-site-frame": "1", "x-opengeni-site-frame-id": crypto.randomUUID() };
  const byPage = await browser(
    "POST",
    `/v1/workspaces/${home}/sessions`,
    { startMode: "realtime" },
    frame,
  );
  expect(byPage.status, await byPage.clone().text()).toBe(202);
  expect(await levelOf(((await byPage.json()) as { id: string }).id)).toEqual([]);
  const forkByPage = `/v1/workspaces/${home}/sessions/${startedByPerson}/forks`;
  expect((await browser("POST", forkByPage, {}, frame)).status).toBe(404);
  // Not another workspace, nor a chat that was there already.
  expect(await levelOf(await startChat(other))).toEqual([]);
  expect(await levelOf(neighbour)).toEqual([]);
  // Off again, new chats ask; the ones that got it keep it.
  expect((await browser("PUT", defaultPath, { workspaceAccess: false })).status).toBe(200);
  expect(await levelOf(await agentStarts())).toEqual([]);
  expect(await levelOf(await startChat(home))).toEqual([]);
  expect(await levelOf(startedByPerson)).toEqual(level);

  // The same change in another workspace waits for a yes to exactly it.
  const there = {
    id: "updateWorkspace",
    pathParameters: { workspaceId: other },
    query: {},
    body: { name: "Research lab" },
  };
  const nameThere = async () =>
    (await shared.admin<{ name: string }[]>`select name from workspaces where id = ${other}`)[0]!
      .name;
  expect((await action(there)).text).toStartWith(NOT_CONFIRMED);
  await allow("admin_action_call", there);
  expect((await action({ ...there, body: { name: "Something else" } })).text).toStartWith(
    NOT_CONFIRMED,
  );
  // Nor does a yes to one tool count for another.
  const read = { sessionId: target, workspaceId: other };
  expect((await call("session_get", read)).text).toStartWith(NOT_CONFIRMED);
  expect(await nameThere()).toBe("Research");
  const allowedThere = await action(there);
  expect(allowedThere.isError, allowedThere.text).toBe(false);
  expect(await nameThere()).toBe("Research lab");

  // A read there asks too, through an app action and the ordinary chat tools.
  expect((await action({ id: "getSession", pathParameters: read })).text).toStartWith(
    NOT_CONFIRMED,
  );
  await allow("session_get", read);
  const readThere = await call("session_get", read);
  expect(readThere.isError, readThere.text).toBe(false);
  expect(JSON.parse(readThere.text)).toMatchObject({ id: target });
  const message = { ...read, text: "What went wrong here?", idempotencyKey: crypto.randomUUID() };
  const delivered = async () =>
    (
      await shared.admin`
        select 1 from session_events
        where session_id = ${target} and type = 'user.message'
          and payload->>'text' = 'What went wrong here?'`
    ).length;
  expect((await call("session_queue_message", message)).text).toStartWith(NOT_CONFIRMED);
  expect(await delivered()).toBe(0);
  await allow("session_queue_message", message);
  expect((await call("session_queue_message", { ...message, text: "Delete it" })).text).toStartWith(
    NOT_CONFIRMED,
  );
  const sent = await call("session_queue_message", message);
  expect(sent.isError, sent.text).toBe(false);
  expect(await delivered()).toBe(1);
  // A chat that isn't here: the answer says how to reach another workspace's.
  expect(
    (await call("session_queue_message", { ...message, workspaceId: undefined })).text,
  ).toContain("the person is asked first");
  // Without a workspaceId the tools stay here and never ask.
  expect((await call("session_get", { sessionId: neighbour })).isError).toBe(false);

  // The organization asks; reading it doesn't.
  const invite = {
    id: "createOrganizationInvitation",
    pathParameters: { organizationId },
    query: {},
    body: {
      email: "anna@example.com",
      role: "member",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      operationId: crypto.randomUUID(),
    },
  };
  const invitations = async () =>
    (
      await shared.admin`
        select 1 from organization_membership_invitations where account_id = ${organizationId}`
    ).length;
  expect((await action(invite)).text).toStartWith(NOT_CONFIRMED);
  expect(await invitations()).toBe(0);
  await allow("admin_action_call", invite);
  expect(statusOf(await action(invite))).toBeLessThan(300);
  expect(await invitations()).toBe(1);
  const usage = await action({ id: "getMyUsage" });
  expect(statusOf(usage), usage.text).toBe(200);

  // In the workspace too: a key, deleting it, and more access for a chat.
  const key = {
    id: "createApiKey",
    pathParameters: {},
    query: {},
    body: { name: "chat key", permissions: ["workspace:read"] },
  };
  const keys = async () =>
    (await shared.admin`select 1 from api_keys where workspace_id = ${home}`).length;
  for (const asked of [
    key,
    { id: "deleteWorkspace" },
    { id: "grantSessionAdminAccess", pathParameters: { sessionId: own }, body: {} },
    { id: "grantSessionWorkspaceAccess", pathParameters: { sessionId: neighbour }, body: {} },
  ])
    expect((await action(asked)).text).toStartWith(NOT_CONFIRMED);
  expect(await keys()).toBe(0);
  expect(await shared.admin`select 1 from session_admin_access`).toHaveLength(0);
  await allow("admin_action_call", key);
  const allowedKey = await action(key);
  expect(statusOf(allowedKey), allowedKey.text).toBeLessThan(300);
  expect(await keys()).toBe(1);

  // A record here may be the organization's: that asks, the workspace's own runs.
  const json = async (response: Response) => {
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return (await response.json()) as Record<string, never>;
  };
  const inHome = (path: string) => `/v1/workspaces/${home}${path}`;
  const runs = async (args: { id: string; pathParameters?: object; body?: unknown }) => {
    const result = await action(args);
    expect(result.isError, `${args.id}: ${result.text}`).toBe(false);
    return (JSON.parse(result.text) as { body: Record<string, never> }).body;
  };
  const waits = async (args: { id: string; pathParameters?: object; body?: unknown }) =>
    expect((await action(args)).text, args.id).toStartWith(NOT_CONFIRMED);

  const rig = async (scope: string) =>
    (await json(await browser("POST", inHome("/rigs"), { name: `${scope} rig`, scope })))[
      "id"
    ] as string;
  const [ownRig, sharedRig] = [await rig("workspace"), await rig("organization")];
  await waits({ id: "createRig", body: { name: "Everyone's", scope: "organization" } });
  await runs({ id: "createRig", body: { name: "Ours" } });
  await runs({ id: "updateRig", pathParameters: { rigId: ownRig }, body: { description: "x" } });
  for (const id of [
    "updateRig",
    "deleteRig",
    "proposeRigChange",
    "verifyRig",
    "POST /v1/workspaces/:workspaceId/rigs/:rigId/versions",
  ])
    await waits({ id, pathParameters: { rigId: sharedRig }, body: { description: "x" } });
  const changeRig = {
    id: "updateRig",
    pathParameters: { rigId: sharedRig },
    query: {},
    body: { description: "For everyone" },
  };
  await allow("admin_action_call", changeRig);
  await runs(changeRig);

  const agentOf = async (name: string, visibility: string) =>
    (await json(await browser("POST", inHome("/agents"), { name, visibility })))[
      "agent"
    ] as unknown as { id: string; version: number };
  const ownAgent = await agentOf("Ours", "workspace");
  const sharedAgent = await agentOf("Everyones", "organization");
  await waits({ id: "createAgent", body: { name: "Wide", visibility: "organization" } });
  const describeAgent = (agentRow: { id: string; version: number }) => ({
    id: "updateAgent",
    pathParameters: { agentId: agentRow.id },
    body: { expectedVersion: agentRow.version, description: "Helps" },
  });
  await runs(describeAgent(ownAgent));
  await waits(describeAgent(sharedAgent));
  await waits({ id: "deleteAgent", pathParameters: { agentId: sharedAgent.id } });

  const knowledge = (scope: string | undefined) => ({
    id: "saveKnowledgeEntry",
    body: {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      ...(scope ? { scope } : {}),
      entry: { kind: "note", title: "Opening hours", content: "Nine to five." },
    },
  });
  const ownNote = knowledge("workspace");
  const sharedNote = knowledge("organization");
  await runs(ownNote);
  await waits(sharedNote);
  await waits(knowledge("personal"));
  await waits(knowledge(undefined));
  await json(await browser("POST", inHome("/knowledge/entries"), sharedNote.body));
  const edit = (note: typeof ownNote) => ({
    id: note.id,
    body: {
      ...note.body,
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 1,
    },
  });
  await runs(edit(ownNote));
  await waits(edit(sharedNote));
  const archive = {
    id: "archiveKnowledgeEntry",
    pathParameters: { entryId: ownNote.body.entryId },
    body: { operationId: crypto.randomUUID(), expectedVersion: 2 },
  };
  const archived = (await runs(archive)) as unknown as { revisionId: string; version: number };
  await runs({
    id: "restoreKnowledgeEntry",
    pathParameters: archive.pathParameters,
    body: {
      ...archive.body,
      operationId: crypto.randomUUID(),
      revisionId: archived.revisionId,
      expectedVersion: archived.version,
    },
  });
  await waits({
    id: "archiveKnowledgeEntry",
    pathParameters: { entryId: sharedNote.body.entryId },
  });

  // A schedule that gives its runs more, and an organization vault.
  await waits({
    id: "createScheduledTask",
    body: { agentConfig: { firstPartyMcpPermissions: ["workspace:admin"] } },
  });
  const saveSkill = (scope: string, stableKey: string) => ({
    id: "saveWorkspaceSkill",
    pathParameters: {},
    query: {},
    body: {
      operationId: crypto.randomUUID(),
      skillId: crypto.randomUUID(),
      expectedRevisionId: null,
      expectedScopeVersion: 1,
      scope,
      stableKey,
      files: [
        {
          path: "SKILL.md",
          content: `---\nname: ${stableKey}\ndescription: Use when closing.\n---\nLock up.\n`,
        },
      ],
      reason: "Asked for",
    },
  });
  const ownSkill = saveSkill("workspace", "close-the-shop");
  const sharedSkill = saveSkill("organization", "close-every-shop");
  await runs(ownSkill);
  await waits(sharedSkill);
  // Once allowed it is saved: the limit to this workspace is lifted for that call.
  await allow("admin_action_call", sharedSkill);
  await runs(sharedSkill);
  const remove = (skillId: string) => ({
    id: "removeWorkspaceSkill",
    pathParameters: { skillId },
    body: {},
  });
  await waits(remove(sharedSkill.body.skillId));
  expect((await action(remove(ownSkill.body.skillId))).text).not.toStartWith(NOT_CONFIRMED);

  const vault = async (ownerKind: string) =>
    (
      await json(
        await browser("POST", inHome("/vaults"), { name: `${ownerKind} vault`, ownerKind }),
      )
    )["id"] as string;
  const removeVault = (vaultId: string, confirmName: string) => ({
    id: "DELETE /v1/workspaces/:workspaceId/vaults/:vaultId",
    pathParameters: { vaultId },
    body: { confirmName },
  });
  // Deleting a vault can't be undone; an item in one can be restored.
  await waits(removeVault(await vault("workspace"), "workspace vault"));
  await waits(removeVault(await vault("organization"), "organization vault"));
  await waits({
    id: "POST /v1/workspaces/:workspaceId/vaults",
    body: { name: "Shared", ownerKind: "organization" },
  });

  // Shown to the workspace: at once what it sees already, else after a yes.
  const secretAgent = await agentOf("Mine", "private");
  const show = (agentRow: { id: string; version: number }) => ({
    ...describeAgent(agentRow),
    body: { expectedVersion: agentRow.version, visibility: "workspace" },
  });
  await waits(show(secretAgent));
  await runs(show({ id: ownAgent.id, version: ownAgent.version + 1 }));
  const ownOnly = await startChat(home, { visibility: "private" });
  const showChat = (sessionId: string) => ({
    id: "forkSession",
    pathParameters: { sessionId },
    body: { visibility: "workspace" },
  });
  await waits(showChat(ownOnly));
  expect((await action(showChat(neighbour))).text).not.toStartWith(NOT_CONFIRMED);

  // A chat that may use fewer vaults doesn't start one that may use them all.
  const vaults = async (policy: object) =>
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set vault_policy = ${tx.json(policy as never)} where id = ${own}`;
    });
  const another = { id: "createSession", body: { initialMessage: "Hi", model: "scripted-model" } };
  await vaults({ mode: "selected", vaultIds: [] });
  await waits(another);
  await runs({
    ...another,
    body: { ...another.body, vaultPolicy: { mode: "selected", vaultIds: [] } },
  });
  await vaults({ mode: "all" });
  await runs(another);

  // Whatever the lists say, a change nobody was asked about never reaches the
  // organization: its own route refuses it.
  const reach = createSessionAdminReach({
    db: deps.db,
    grant: agent,
    sessionId: own,
    turnId: identity.turnId,
    attemptId,
    access: { origin, dispatch: async (request: Request) => await app.fetch(request) },
    inWorkspaceOnly: true,
    authorize: async () => undefined,
  });
  const authority = await reach.authority();
  if (authority.kind !== "workspace_access") throw new Error(authority.kind);
  const missed = async (marks: object, id: string, pathParameters: object, body: object) => {
    const answer = await callOrganizationAction(reach.actAs(authority, marks), {
      id,
      pathParameters: { workspaceId: home, ...pathParameters },
      query: {},
      body,
    } as never);
    return (JSON.parse((answer.content[0] as { text: string }).text) as { status: number }).status;
  };
  const rename = { description: "Slipped through" };
  expect(await missed({ unasked: true }, "updateRig", { rigId: sharedRig }, rename)).toBe(403);
  expect(await missed({ unasked: true }, "updateRig", { rigId: ownRig }, rename)).toBe(200);
  expect(
    await missed({ unasked: true }, "createRig", {}, { name: "Slipped", scope: "organization" }),
  ).toBe(403);
  expect(await missed({ unasked: true }, "deleteAgent", { agentId: sharedAgent.id }, {})).toBe(403);
  expect(
    await missed({ unasked: true }, "updateBotTemplate", { templateId: sharedAgent.id }, rename),
  ).toBe(403);
  expect(
    await missed({ unasked: true }, "deleteBotTemplate", { templateId: sharedAgent.id }, {}),
  ).toBe(403);
  // Once they allowed it, it runs as themselves.
  expect(await missed({ confirmed: true }, "updateRig", { rigId: sharedRig }, rename)).toBe(200);

  // In a schedule's run nobody is there to ask, and the answer says so.
  const scheduled = async (metadata: object) => {
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns set metadata = ${tx.json(metadata as never)}
        where id = ${identity.turnId}`;
    });
  };
  const [turnRow] = await shared.admin<{ metadata: object }[]>`
    select metadata from session_turns where id = ${identity.turnId}`;
  await scheduled({ ...turnRow!.metadata, scheduledEffectiveMcpServerIds: [] });
  expect((await action(there)).text).toContain("which they can't give here");
  await scheduled(turnRow!.metadata);

  // With confirmations turned off nobody can say yes; the workspace still runs.
  await allowance({ chatActionsAllowed: false });
  expect((await action(there)).text).toContain("which they can't give here");
  expect((await action({ id: "updateWorkspace", body: { name: "Acme" } })).isError).toBe(false);
  await allowance({ chatActionsAllowed: true });

  // Ending it ends it at once: the same change asks again.
  expect((await browser("DELETE", `${accessPath}/admin-access`)).status).toBeLessThan(300);
  expect((await action({ id: "updateWorkspace", body: { name: "Not this" } })).text).toStartWith(
    "Nothing was run: this change needs a confirmation",
  );

  // So does the organization's switch, and turning it on again restores nothing.
  expect((await browser("PUT", `${accessPath}/workspace-access`, {})).status).toBe(200);
  await allowance({ sessionAdminAccessAllowed: false });
  await allowance({ sessionAdminAccessAllowed: true });
  expect(await (await browser("GET", `${accessPath}/admin-access`)).json()).toMatchObject({
    active: false,
    workspaceAccess: { active: false, grantedBy: null },
  });
});
