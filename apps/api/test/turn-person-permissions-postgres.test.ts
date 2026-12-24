import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  formatSecretReference,
  isSecretReferenceError,
  parseSecretReference,
  type Permission,
  signDelegatedAccessToken,
  type TurnInitiator,
} from "@opengeni/contracts";
import {
  createSecretResolver,
  requireAccessGrant,
  requireFreshAccessGrant,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  acceptOrganizationInvitation,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createApiKey,
  createDb,
  createOrganizationInvitation,
  createSession,
  createVault,
  type Database,
  ensureExternalIdentity,
  ensureManagedAccessForUser,
  initializeSessionStartAtomically,
  removeWorkspaceMember,
  updateOrganizationMember,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createApp } from "../src/app";
import { organizationApiKeyPermissions } from "../src/routes/api-keys";

// A chat keeps the permissions it started with. What a call may do is decided
// when it runs: the person the turn works for must still hold the permission
// in the workspace. The tools the model is shown never change with it.

setDefaultTimeout(120_000);

const SECRET = "turn-person-permissions-secret";
const ENCRYPTION_KEY = Buffer.alloc(32, 43);
const MEMBER: Permission[] = [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS];
/** What the SDK gives an external person when the host app states nothing. */
const EXTERNAL_DEFAULTS: Permission[] = [
  "workspace:read",
  "sessions:create",
  "sessions:read",
  "sessions:control",
  "files:upload",
  "files:read",
  "mcp_servers:attach",
];
const without = (...removed: Permission[]) => MEMBER.filter((held) => !removed.includes(held));

const refusal = (action: string) =>
  `The person this turn works for doesn't have permission to ${action} in this workspace, so nothing was done. A workspace admin can change that. Don't retry it in this turn.`;

const PERSON_LEFT =
  "The person this turn works for no longer has access to this workspace, so nothing was done. Someone who has access must send a message in this chat to continue the work. Don't retry it in this turn.";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let pooled: ReturnType<typeof postgres>;
const statements: string[] = [];

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("turn-person-permissions");
  if (!acquired) throw new Error("Turn person permission tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
  pooled = postgres(shared.appUrl, {
    max: 8,
    prepare: false,
    debug: (_connection, query) => void statements.push(query),
  });
  await pooled`select 1`;
}, 180_000);

afterAll(async () => {
  await pooled?.end();
  await client?.close();
  await shared?.release();
}, 60_000);

const agentSettings = () =>
  testSettings({
    productAccessMode: "managed",
    delegationSecret: SECRET,
    environmentsEncryptionKey: ENCRYPTION_KEY.toString("base64"),
    sandboxBackend: "none",
  });

type ToolResult = { isError: boolean; text: string };

async function hostWorkspace(suffix: string) {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "turn-person",
    accountExternalId: `account-${suffix}`,
    accountName: "Turn person",
    workspaceExternalSource: "turn-person",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Turn person",
    subjectId: `user:admin-${suffix}`,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  return { accountId, workspaceId };
}

/** A person with an account, in their organization's shared workspace. */
async function signedUpPerson(userId: string) {
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Turn person",
  });
  const workspaceId = access.defaultWorkspaceId!;
  const { accountId } = access.workspaceGrants.find((held) => held.workspaceId === workspaceId)!;
  const initiator: TurnInitiator = { kind: "subject", subjectId: `user:${userId}` };
  return { initiator, accountId, workspaceId };
}

/** A live turn that works for `initiator`, and its agent's own credential. */
async function turnFor(input: {
  initiator?: TurnInitiator;
  /** Where the chat is; left out, a workspace of its own. */
  place?: { accountId: string; workspaceId: string };
  /** What the person's membership says; left out, there is no such membership. */
  permissions?: Permission[];
  /** What the chat itself was given. */
  agentPermissions?: Permission[];
}) {
  const suffix = crypto.randomUUID();
  const { initiator, accountId, workspaceId } = input.initiator
    ? { initiator: input.initiator, ...(input.place ?? (await hostWorkspace(suffix))) }
    : await signedUpPerson(suffix);
  const setPermissions = async (permissions: Permission[]) => {
    await shared.admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
      values (${accountId}, ${workspaceId}, ${initiator.subjectId}, 'custom',
        ${shared.admin.json(permissions)})
      on conflict (subject_id, workspace_id)
        do update set role = excluded.role, permissions = excluded.permissions`;
  };
  if (input.permissions) await setPermissions(input.permissions);
  const settings = agentSettings();
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "turn person",
    resources: [],
    tools: [],
    metadata: {},
    model: settings.openaiModel,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    firstPartyMcpTools: [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
    firstPartyMcpPermissions: null,
    createdBy: initiator,
    createdByContext: {},
  });
  const started = await initializeSessionStartAtomically(client.db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  if (!started.turn) throw new Error("fixture session did not create an initial turn");
  const agent = await agentOfChat({
    accountId,
    workspaceId,
    sessionId: session.id,
    settings,
    agentPermissions: input.agentPermissions,
  });
  return { initiator, setPermissions, ...agent };
}

/** Starts the chat's waiting turn, and answers with what its agent can do. */
async function agentOfChat(input: {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  settings: Settings;
  agentPermissions?: Permission[] | undefined;
}) {
  const { accountId, workspaceId, sessionId, settings } = input;
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("fixture attempt was not claimed");
  const authorization = `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId,
    workspaceId,
    subjectId: "worker:first-party-mcp",
    permissions: input.agentPermissions ?? [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
    principalKind: "agent_attempt",
    sessionId,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
    firstPartyMcpTools: [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
  const db = drizzle(pooled, { schema }) as unknown as Database;
  const app = createApp({
    settings,
    db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: async () => {},
      startSessionWorkflow: async () => {},
      wakeSessionWorkflow: async () => {},
      requestSessionWorkflowWakeDispatch: async () => {},
    } as unknown as SessionWorkflowClient,
    sessionAuthorization: null,
  });
  // What a long response reads when it asks again who it is answering.
  app.get("/v1/workspaces/:workspaceId/test/asked-again", async (c) => {
    const access = { settings, db };
    await requireAccessGrant(c, access, workspaceId, "workspace:read");
    return c.json(
      (await requireFreshAccessGrant(c, access, workspaceId, "workspace:read")).permissions,
    );
  });
  const send = async (method: string, path: string, body?: unknown) =>
    await app.request(
      new Request(`http://127.0.0.1:8000/v1/workspaces/${workspaceId}/${path}`, {
        method,
        headers: {
          accept: "application/json, text/event-stream",
          authorization,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
  /** The exact bytes the agent's tool list is read from. */
  const list = async (path = "mcp"): Promise<string> => {
    const response = await send("POST", path, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    expect(response.status).toBe(200);
    return await response.text();
  };
  const call = async (name: string, args: unknown = {}, path = "mcp"): Promise<ToolResult> => {
    const response = await send("POST", path, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const body = (await response.json()) as {
      error?: { message: string };
      result?: { isError?: boolean; content: { text: string }[] };
    };
    if (!body.result) return { isError: true, text: body.error?.message ?? "no result" };
    return {
      isError: body.result.isError === true,
      text: body.result.content.map((part) => part.text).join("\n"),
    };
  };
  const attempt = {
    accountId,
    workspaceId,
    sessionId,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
  return {
    accountId,
    workspaceId,
    sessionId,
    attempt,
    send,
    list,
    call,
  };
}

const goal = { text: "Keep the list tidy" };

describe("the person a turn works for loses a permission", () => {
  test("the next call is refused, the tool list stays byte for byte, and giving it back is enough", async () => {
    const turn = await turnFor({ permissions: MEMBER });
    const before = await turn.list();
    expect((await turn.call("scheduled_tasks_list")).isError).toBe(false);

    await turn.setPermissions(without("scheduled_tasks:manage", "scheduled_tasks:run"));
    expect(await turn.list()).toBe(before);
    expect(before).toContain('"scheduled_tasks_create"');
    expect(await turn.call("scheduled_tasks_list")).toEqual({
      isError: true,
      text: refusal("manage schedules"),
    });
    // Everything else keeps working in the same turn.
    expect((await turn.call("goal_set", goal)).isError).toBe(false);

    await turn.setPermissions(MEMBER);
    expect(await turn.list()).toBe(before);
    expect((await turn.call("scheduled_tasks_list")).isError).toBe(false);
  });

  test("a refused call does nothing", async () => {
    const turn = await turnFor({ permissions: without("goals:manage") });
    expect(await turn.call("goal_set", goal)).toEqual({
      isError: true,
      text: refusal("manage goals"),
    });
    const [stored] = await shared.admin<{ goals: number }[]>`
      select count(*)::int as goals from session_goals where session_id = ${turn.sessionId}`;
    expect(stored!.goals).toBe(0);
  });

  test("the chat can still end or pause its own work", async () => {
    const turn = await turnFor({ permissions: MEMBER });
    expect((await turn.call("goal_set", goal)).isError).toBe(false);
    await turn.setPermissions(without("goals:manage", "sessions:control"));
    expect((await turn.call("goal_resume")).text).toBe(refusal("manage goals"));
    expect(await turn.call("goal_pause", { rationale: "Waiting for access" })).toMatchObject({
      isError: false,
    });
    expect(await turn.call("goal_complete", { evidence: "Done" })).toMatchObject({
      isError: false,
    });
    expect(
      await turn.call("wait_for_input", { reason: "Waiting for access.", timeoutSeconds: 60 }),
    ).toMatchObject({ isError: false });
  });

  test("files and documents follow it too", async () => {
    const turn = await turnFor({ permissions: MEMBER });
    const files = await turn.list("mcp/files");
    const documents = await turn.list("mcp/docs");
    const search = { query: "anything" };
    expect((await turn.call("knowledge_search", search, "mcp/docs")).isError).toBe(false);

    await turn.setPermissions(without("files:read", "documents:search"));
    expect(await turn.list("mcp/files")).toBe(files);
    expect(await turn.list("mcp/docs")).toBe(documents);
    expect(await turn.call("knowledge_search", search, "mcp/docs")).toEqual({
      isError: true,
      text: refusal("search documents"),
    });
    const [fileTool] = (JSON.parse(files) as { result: { tools: { name: string }[] } }).result
      .tools;
    expect(await turn.call(fileTool!.name, { fileId: crypto.randomUUID() }, "mcp/files")).toEqual({
      isError: true,
      text: refusal("open files"),
    });
  });

  test("routes the agent calls directly refuse with the same sentence", async () => {
    const turn = await turnFor({ permissions: MEMBER });
    expect((await turn.send("GET", "scheduled-tasks")).status).toBe(200);
    await turn.setPermissions(without("scheduled_tasks:manage", "scheduled_tasks:run"));
    const response = await turn.send("GET", "scheduled-tasks");
    const body = (await response.json()) as {
      error: { message: string; details: { permission: string } };
    };
    expect(response.status).toBe(403);
    expect(body.error.message).toBe(refusal("run schedules"));
    expect(body.error.details.permission).toBe("scheduled_tasks:run");
  });

  test("starting a chat gives nobody a permission they lack", async () => {
    // The chat states no permissions, so it starts with the defaults, which
    // include changing shared secrets. The person holds neither.
    const turn = await turnFor({ permissions: without("secrets:write") });
    const [stored] = await shared.admin<{ own: unknown }[]>`
      select first_party_mcp_permissions as own from sessions where id = ${turn.sessionId}`;
    expect(stored!.own).toBeNull();
    expect(
      await turn.call("secret_save", {
        item: "Deploy key",
        field: "password",
        value: "nothing-is-saved",
        saveTo: "workspace",
      }),
    ).toEqual({ isError: true, text: refusal("change secrets") });
  });
});

describe("a child chat the agent starts", () => {
  /** The child of this turn's chat, as its own agent. */
  async function childOf(turn: Awaited<ReturnType<typeof turnFor>>) {
    const created = await turn.call("session_create", {
      initialMessage: "Help with this",
      sandboxBackend: "none",
    });
    expect(created).toMatchObject({ isError: false });
    const [stored] = await shared.admin<{ id: string; held: Permission[] | null }[]>`
      select id, first_party_mcp_permissions as held from sessions
      where parent_session_id = ${turn.sessionId}`;
    const agent = await agentOfChat({
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      sessionId: stored!.id,
      settings: agentSettings(),
      agentPermissions: stored!.held ?? undefined,
    });
    return { ...agent, held: stored!.held };
  }

  test("follows what the person may do now, both ways", async () => {
    const turn = await turnFor({ permissions: without("goals:manage") });
    const child = await childOf(turn);
    // It starts with what its parent was given, not with today's limit.
    expect(new Set(child.held)).toEqual(new Set(MEMBER));
    expect((await child.call("goal_set", goal)).text).toBe(refusal("manage goals"));
    await turn.setPermissions(MEMBER);
    expect((await child.call("goal_set", goal)).isError).toBe(false);
    await turn.setPermissions(without("scheduled_tasks:manage", "scheduled_tasks:run"));
    expect((await child.call("scheduled_tasks_list")).text).toBe(refusal("manage schedules"));
  });

  test("changes the person's own logins, and nothing shared", async () => {
    const turn = await turnFor({
      permissions: [...without("secrets:write"), "secrets:personal"],
    });
    const child = await childOf(turn);
    const save = { item: "My mail", fields: [{ name: "password", value: "first" }] };
    expect(await child.call("secret_save", save)).toMatchObject({ isError: false });
    expect((await child.call("secret_save", { ...save, saveTo: "workspace" })).isError).toBe(true);
    await turn.setPermissions(without("secrets:write"));
    expect((await child.call("secret_save", { ...save, mode: "update" })).text).toBe(
      refusal("change secrets"),
    );
  });

  test("never holds more than its parent", async () => {
    const agentPermissions = without("goals:manage", "artifacts:publish");
    const child = await childOf(await turnFor({ permissions: MEMBER, agentPermissions }));
    expect(new Set(child.held)).toEqual(new Set(agentPermissions));
  });

  test("is not handed what the person may not do now", async () => {
    const turn = await turnFor({ permissions: without("goals:manage") });
    const start = { initialMessage: "Help with this", sandboxBackend: "none" };
    const named = await turn.call("session_create", {
      ...start,
      firstPartyMcpPermissions: ["sessions:control", "goals:manage"],
    });
    expect(named.isError).toBe(true);
    expect(named.text).toContain("beyond the creating grant: goals:manage");
    const withGoal = await turn.call("session_create", { ...start, goal });
    expect(withGoal.isError).toBe(true);
    expect(withGoal.text).toContain("require goals:manage");
    const children = await shared.admin`
      select id from sessions where parent_session_id = ${turn.sessionId}`;
    expect(children).toHaveLength(0);
  });
});

describe("a turn for somebody who may change only their own private logins", () => {
  const own: Permission[] = [...without("secrets:write"), "secrets:personal"];
  const ONLY_OWN =
    "In this turn you can only save, change, move and delete the private logins of the person it works for (Only me), so nothing was done. Changing anything else needs permission to change secrets in this workspace.";
  const login = (item: string, value: string) => ({
    item,
    fields: [{ name: "password", value }],
  });

  test("saves, changes, moves and deletes those, and nothing shared", async () => {
    const turn = await turnFor({ permissions: MEMBER });
    const list = await turn.list();
    const person = {
      kind: "subject" as const,
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      subjectId: turn.initiator.subjectId,
    };
    const team = await createVault(client.db, person, { name: "Team", ownerKind: "workspace" });
    const spare = await createVault(client.db, person, { name: "Spare", ownerKind: "user" });
    const succeed = async (name: string, args: unknown) => {
      const result = await turn.call(name, args);
      expect(result).toMatchObject({ isError: false });
      return JSON.parse(result.text) as { item: { id: string; vaultId: string } };
    };
    // Saved by the same person while they could still change shared secrets.
    const teamItem = await succeed("secret_save", { ...login("Deploy key", "one"), vault: "Team" });

    await turn.setPermissions(own);
    expect(await turn.list()).toBe(list);
    const refused = async (name: string, args: unknown) => {
      const result = await turn.call(name, args);
      expect(result.isError).toBe(true);
      expect((JSON.parse(result.text) as { error: unknown }).error).toEqual({
        code: "vault_permission_denied",
        message: ONLY_OWN,
      });
    };

    const mine = await succeed("secret_save", login("My mail", "first"));
    expect(mine.item.vaultId).not.toBe(team.id);
    await succeed("secret_save", { ...login("My mail", "second"), mode: "update" });
    const myMail = formatSecretReference({ itemId: mine.item.id });
    const moved = await succeed("secret_move", { reference: myMail, toVault: "Spare" });
    expect(moved.item.vaultId).toBe(spare.id);
    const inTask = await succeed("secret_save", { ...login("This task", "x"), saveTo: "task" });
    await succeed("secret_save", { ...login("This task", "y"), saveTo: "task", mode: "update" });

    // A colleague saved this one in the same chat's task vault.
    const theirs = await succeed("secret_save", { ...login("Theirs", "x"), saveTo: "task" });
    const saved = async () => {
      const [item] = await shared.admin`select * from vault_items where id = ${theirs.item.id}`;
      return JSON.stringify(item);
    };
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update vault_items set created_by_subject_id = ${`user:${crypto.randomUUID()}`}
        where id = ${theirs.item.id}`;
    });
    const before = await saved();
    await refused("secret_save", { ...login("Theirs", "y"), saveTo: "task" });
    await refused("secret_save", { ...login("Theirs", "y"), saveTo: "task", mode: "update" });
    expect(await saved()).toBe(before);

    const deployKey = formatSecretReference({ itemId: teamItem.item.id });
    await refused("secret_save", { ...login("New", "x"), saveTo: "workspace" });
    await refused("secret_save", { ...login("New", "x"), vault: "Team" });
    await refused("secret_save", { ...login("Deploy key", "two"), vault: "Team" });
    await refused("secret_move", { reference: deployKey, toVault: "Spare" });
    await refused("secret_move", { reference: deployKey, toVault: "Spare", mode: "copy" });
    await refused("secret_delete", { reference: deployKey });
    for (const mode of ["move", "copy"])
      await refused("secret_move", {
        reference: formatSecretReference({ itemId: moved.item.id }),
        toVault: "Team",
        mode,
      });
    const inTeam = await shared.admin<{ name: string; archived: boolean }[]>`
      select name, archived_at is not null as archived from vault_items
      where vault_id = ${team.id}`;
    expect([...inTeam]).toEqual([{ name: "Deploy key", archived: false }]);

    for (const id of [moved.item.id, inTask.item.id])
      expect(
        await turn.call("secret_delete", { reference: formatSecretReference({ itemId: id }) }),
      ).toMatchObject({ isError: false });
  });

  test("a turn without a person's vault saves nothing instead of saving it for everybody", async () => {
    // No acting person, so there is no "Only me" vault. With the right to
    // change shared secrets the login goes to the workspace's vault.
    const agentPermissions: Permission[] = [...without("secrets:write"), "secrets:personal"];
    const initiator: TurnInitiator = { kind: "service", subjectId: "nightly-import" };
    const narrow = await turnFor({ initiator, agentPermissions });
    expect((await narrow.call("secret_save", login("Import", "x"))).isError).toBe(true);
    const [none] = await shared.admin<{ items: number; vaults: number }[]>`
      select (select count(*)::int from vault_items where account_id = ${narrow.accountId}) as items,
        (select count(*)::int from vaults where account_id = ${narrow.accountId}) as vaults`;
    expect(none).toEqual({ items: 0, vaults: 0 });
    const broad = await turnFor({ initiator });
    expect(await broad.call("secret_save", login("Import", "x"))).toMatchObject({
      isError: false,
    });
  });
});

test("a command stops getting secrets once the person may no longer use them", async () => {
  const turn = await turnFor({ permissions: MEMBER });
  // An organization administrator may use secrets everywhere; this is a member.
  await shared.admin`update organization_memberships set role = 'member'
    where account_id = ${turn.accountId}`;
  const saved = await turn.call("secret_save", {
    item: "Deploy key",
    fields: [{ name: "password", value: "handed to a command" }],
    saveTo: "workspace",
  });
  const { item } = JSON.parse(saved.text) as { item: { id: string } };
  const reference = parseSecretReference(
    formatSecretReference({ itemId: item.id, field: "password" }),
  );
  // What a worker does with a reference in a command, as the same attempt.
  const inCommand = async () =>
    await createSecretResolver(
      { db: client.db, encryptionKey: ENCRYPTION_KEY },
      { kind: "attempt", ...turn.attempt },
      { capabilityEnabled: true },
    ).resolve([reference], { surface: "shell", toolName: "exec_command" });
  expect([...(await inCommand()).values()][0]!.material).toEqual({
    type: "text",
    value: "handed to a command",
  });

  await turn.setPermissions(without("secrets:use"));
  let refused: unknown;
  await inCommand().catch((error: unknown) => (refused = error));
  expect(isSecretReferenceError(refused) && refused.failures.map(({ code }) => code)).toEqual([
    "denied",
  ]);
});

test("a turn a service started for a person follows that person", async () => {
  const turn = await turnFor({
    initiator: { kind: "service", subjectId: "service:slack-interaction" },
  });
  expect((await turn.call("goal_set", goal)).isError).toBe(false);
  // The same turn, with the person the service recorded for it.
  const { subjectId: person } = await ensureExternalIdentity(client.db, {
    accountId: turn.accountId,
    source: "example:instance",
    externalId: crypto.randomUUID(),
  });
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values (${turn.accountId}, ${turn.workspaceId}, ${person}, 'custom',
      ${shared.admin.json(without("goals:manage"))})`;
  // An accepted turn's person never changes, so its trigger is put aside here.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update session_turns set initiating_human_subject_id = ${person}
      where id = ${turn.attempt.turnId}`;
  });
  expect((await turn.call("goal_set", goal)).text).toBe(refusal("manage goals"));
  expect((await turn.call("scheduled_tasks_list")).isError).toBe(false);
});

test("a turn that records no person follows who started it", async () => {
  const turn = await turnFor({ permissions: without("goals:manage") });
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update session_turns set initiating_human_subject_id = null
      where id = ${turn.attempt.turnId}`;
  });
  expect((await turn.call("goal_set", goal)).text).toBe(refusal("manage goals"));
  await turn.setPermissions(MEMBER);
  expect((await turn.call("goal_set", goal)).isError).toBe(false);
});

test("asking again during a long response keeps the limit", async () => {
  const turn = await turnFor({ permissions: without("artifacts:read") });
  const answered = await turn.send("GET", "test/asked-again");
  expect(answered.status).toBe(200);
  const permissions = (await answered.json()) as Permission[];
  expect(permissions).toContain("scheduled_tasks:manage");
  expect(permissions).not.toContain("artifacts:read");
});

describe("whom the check leaves alone", () => {
  const id = crypto.randomUUID();
  const nobody: Array<[string, TurnInitiator]> = [
    ["an API key", { kind: "subject", subjectId: `api_key:${id}` }],
    ["a service", { kind: "service", subjectId: "nightly-import" }],
    ["Slack without a linked person", { kind: "service", subjectId: "service:slack-interaction" }],
    ["a Teams agent", { kind: "subject", subjectId: `teams-agent:${id}` }],
    ["a visitor of a public Site", { kind: "service", subjectId: `site:${id}` }],
  ];
  for (const [name, initiator] of nobody) {
    test(`a turn for ${name} may do what its chat may do`, async () => {
      const turn = await turnFor({ initiator });
      expect((await turn.call("scheduled_tasks_list")).isError).toBe(false);
      expect((await turn.call("goal_set", goal)).isError).toBe(false);
    });
  }

  test("a chat a host app started with its service key works for nobody, whoever the members are", async () => {
    const { accountId, workspaceId } = await hostWorkspace(crypto.randomUUID());
    await shared.admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
      values (${accountId}, ${workspaceId}, ${`external_user:${crypto.randomUUID()}`}, 'custom',
        ${shared.admin.json(["workspace:read", "goals:manage"])})`;
    await shared.admin`
      insert into organization_managed_workspaces (account_id, workspace_id, source)
      values (${accountId}, ${workspaceId}, 'console') on conflict do nothing`;
    const key = `ogk_${crypto.randomUUID()}`;
    await createApiKey(client.db, {
      accountId,
      workspaceId: null,
      name: "Host app",
      prefix: key.slice(0, 12),
      keyHash: new Bun.CryptoHasher("sha256").update(key).digest("hex"),
      permissions: organizationApiKeyPermissions,
      credentialKind: "organization",
    });
    const settings = agentSettings();
    const app = createApp({
      settings,
      db: client.db,
      bus: new MemoryEventBus(),
      workflowClient: { wakeSessionWorkflow: async () => {} } as unknown as SessionWorkflowClient,
    });
    const created = await app.request(`/v1/workspaces/${workspaceId}/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ initialMessage: "Nightly import", sandboxBackend: "none" }),
    });
    expect(created.status).toBe(202);
    const { id: sessionId } = (await created.json()) as { id: string };
    const [stored] = await shared.admin`
      select session.first_party_mcp_permissions, turn.initiator_kind,
        turn.initiating_human_subject_id
      from sessions session join session_turns turn on turn.session_id = session.id
      where session.id = ${sessionId}`;
    expect({ ...stored }).toEqual({
      first_party_mcp_permissions: null,
      initiator_kind: "service",
      initiating_human_subject_id: null,
    });

    const chat = await agentOfChat({ accountId, workspaceId, sessionId, settings });
    expect((await chat.call("scheduled_tasks_list")).isError).toBe(false);
    expect((await chat.call("rig_list")).isError).toBe(false);
    expect((await chat.call("goal_set", goal)).isError).toBe(false);
  });

  test("the chat's own permissions stay the ceiling for an administrator", async () => {
    const turn = await turnFor({
      permissions: ["workspace:admin"],
      agentPermissions: ["workspace:read", "sessions:read", "sessions:control"],
    });
    expect((await turn.send("GET", "scheduled-tasks")).status).toBe(403);
    expect((await turn.send("GET", `sessions/${turn.sessionId}`)).status).toBe(200);
  });

  test("an external person nobody chose permissions for keeps the host app's tools", async () => {
    const place = await hostWorkspace(crypto.randomUUID());
    const { subjectId } = await ensureExternalIdentity(client.db, {
      accountId: place.accountId,
      source: "example:instance",
      externalId: crypto.randomUUID(),
    });
    const initiator = { kind: "subject" as const, subjectId };
    for (const defaults of [
      [...EXTERNAL_DEFAULTS],
      [...EXTERNAL_DEFAULTS, "connections:personal" as const],
    ]) {
      const turn = await turnFor({ initiator, place, permissions: defaults });
      expect((await turn.call("goal_set", goal)).isError).toBe(false);
      expect((await turn.call("scheduled_tasks_list")).isError).toBe(false);
    }
    // Any other list was chosen for that person, and holds.
    const chosen = await turnFor({
      initiator,
      place,
      permissions: [...EXTERNAL_DEFAULTS, "goals:manage"],
    });
    expect((await chosen.call("goal_set", goal)).isError).toBe(false);
    expect((await chosen.call("scheduled_tasks_list")).text).toBe(refusal("manage schedules"));
  });
});

describe("somebody who left the workspace", () => {
  /** A colleague's chat, and a member of the same workspace who can leave it. */
  async function chatAndMember() {
    const turn = await turnFor({});
    const { accountId, workspaceId } = turn;
    const owner = turn.initiator.subjectId;
    const userId = crypto.randomUUID();
    await signedUpPerson(userId);
    const subjectId = `user:${userId}`;
    const invitation = await createOrganizationInvitation(client.db, {
      organizationId: accountId,
      actorSubjectId: owner,
      operationId: crypto.randomUUID(),
      targetSubjectId: subjectId,
      targetEmail: `${userId}@example.test`,
      role: "member",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await acceptOrganizationInvitation(client.db, {
      organizationId: accountId,
      invitationId: invitation.id,
      actorSubjectId: subjectId,
      operationId: crypto.randomUUID(),
      expectedRevision: invitation.revision,
    });
    await shared.admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
      values (${accountId}, ${workspaceId}, ${subjectId}, 'custom', ${shared.admin.json(MEMBER)})
      on conflict (subject_id, workspace_id) do update set permissions = excluded.permissions`;
    /**
     * A goal goes on for whoever wrote last, here `person`, and a child chat's
     * result for whoever started it. An accepted turn's person never changes,
     * so its trigger is put aside.
     */
    const worksFor = async (person: string, source: "goal" | "system" = "goal") => {
      await shared.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update session_turns
          set source = ${source}, initiator_kind = 'service', initiator_subject_id = 'goal',
            initiating_human_subject_id = ${person}
          where id = ${turn.attempt.turnId}`;
      });
    };
    const change = async (kind: "suspend" | "offboard") => {
      const [seat] = await shared.admin`
        select id, authorization_revision from organization_memberships
        where account_id = ${accountId} and subject_id = ${subjectId}`;
      await updateOrganizationMember(client.db, {
        organizationId: accountId,
        actorSubjectId: owner,
        operationId: crypto.randomUUID(),
        membershipId: seat!.id,
        transition: { kind, expectedAuthorizationRevision: seat!.authorization_revision },
      });
    };
    const leave = {
      "was removed from the workspace": async () => {
        await removeWorkspaceMember(client.db, {
          accountId,
          workspaceId,
          actorSubjectId: owner,
          targetSubjectId: subjectId,
        });
      },
      "was suspended": () => change("suspend"),
      "was suspended and still has a membership row": async () => {
        await change("suspend");
        await shared.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`
            insert into workspace_memberships
              (account_id, workspace_id, subject_id, role, permissions)
            values (${accountId}, ${workspaceId}, ${subjectId}, 'custom', ${tx.json(MEMBER)})
            on conflict (subject_id, workspace_id) do update
              set permissions = excluded.permissions`;
        });
      },
      "was offboarded": () => change("offboard"),
      "was offboarded and their own things were deleted": async () => {
        await change("offboard");
        // What the retention period leaves: the record, without their workspace.
        await shared.admin`
          update organization_memberships set personal_workspace_id = null
          where account_id = ${accountId} and subject_id = ${subjectId}`;
      },
    };
    return {
      turn,
      leave,
      worksForMember: (source?: "goal" | "system") => worksFor(subjectId, source),
      worksForOwner: () => worksFor(owner),
    };
  }

  for (const how of [
    "was removed from the workspace",
    "was suspended",
    "was suspended and still has a membership row",
    "was offboarded",
    "was offboarded and their own things were deleted",
  ] as const)
    test(`a person who ${how} holds nothing`, async () => {
      const { turn, leave, worksForMember, worksForOwner } = await chatAndMember();
      const list = await turn.list();
      await worksForMember();
      expect((await turn.call("goal_set", goal)).isError).toBe(false);
      expect((await turn.call("scheduled_tasks_list")).isError).toBe(false);
      // Leaving ends the turns that work for them right then; a goal can still
      // start one later.
      await worksForOwner();
      await leave[how]();
      await worksForMember();
      expect((await turn.call("scheduled_tasks_list")).text).toBe(PERSON_LEFT);
      expect((await turn.send("GET", "sessions")).status).toBe(403);
      // The chat can still stop cleanly, and was shown the same tools.
      expect(await turn.call("goal_pause", { rationale: "Nobody to work for" })).toMatchObject({
        isError: false,
      });
      expect(await turn.list()).toBe(list);
    });

  // The chat's own work goes on without them (packages/db/test/
  // membership-commands-owner-posture.test.ts), but starts nothing in their name:
  // a child chat's first message would wait for access they no longer have.
  for (const [work, source] of [
    ["a goal", "goal"],
    ["a child chat's late result", "system"],
  ] as const)
    for (const how of ["was suspended", "was offboarded"] as const)
      test(`${work} of a person who ${how} starts no child chat`, async () => {
        const { turn, leave, worksForMember, worksForOwner } = await chatAndMember();
        const start = () =>
          turn.call("session_create", { initialMessage: "Look into this", sandboxBackend: "none" });
        const children = async () =>
          Number(
            (
              await shared.admin`
                select count(*) as n from sessions where parent_session_id = ${turn.sessionId}`
            )[0]!.n,
          );
        await worksForMember(source);
        expect((await start()).isError).toBe(false);
        expect(await children()).toBe(1);
        await worksForOwner();
        await leave[how]();
        await worksForMember(source);
        expect(await start()).toEqual({ isError: true, text: PERSON_LEFT });
        const direct = await turn.send("POST", "sessions", { initialMessage: "Look into this" });
        expect(direct.status).toBe(403);
        expect(await direct.text()).toContain(PERSON_LEFT);
        expect(await children()).toBe(1);
        // Somebody who still has access writes, and the work goes on for them.
        await worksForOwner();
        expect((await start()).isError).toBe(false);
        expect(await children()).toBe(2);
      });

  test("an external person who is not in the workspace holds nothing", async () => {
    const place = await hostWorkspace(crypto.randomUUID());
    const identity = await ensureExternalIdentity(client.db, {
      accountId: place.accountId,
      source: "example:instance",
      externalId: crypto.randomUUID(),
    });
    const initiator = { kind: "subject" as const, subjectId: identity.subjectId };
    const turn = await turnFor({ initiator, place, permissions: MEMBER });
    expect((await turn.call("scheduled_tasks_list")).isError).toBe(false);
    await shared.admin`
      delete from workspace_memberships where subject_id = ${identity.subjectId}`;
    expect((await turn.call("scheduled_tasks_list")).text).toBe(PERSON_LEFT);
  });

  test("an external person in their own Personal workspace has no row and keeps their access", async () => {
    const { accountId } = await hostWorkspace(crypto.randomUUID());
    const identity = await ensureExternalIdentity(client.db, {
      accountId,
      source: "example:instance",
      externalId: crypto.randomUUID(),
    });
    const place = { accountId, workspaceId: identity.personalWorkspaceId };
    const initiator = { kind: "subject" as const, subjectId: identity.subjectId };
    const turn = await turnFor({ initiator, place });
    expect(
      await shared.admin`select 1 from workspace_memberships where workspace_id = ${place.workspaceId}`,
    ).toHaveLength(0);
    expect((await turn.call("goal_set", goal)).isError).toBe(false);
    expect((await turn.call("scheduled_tasks_list")).isError).toBe(false);
  });

  test("a person only the host's own token names keeps what the chat may do", async () => {
    const turn = await turnFor({
      initiator: { kind: "subject", subjectId: `user:${crypto.randomUUID()}` },
    });
    expect((await turn.call("goal_set", goal)).isError).toBe(false);
    expect((await turn.call("scheduled_tasks_list")).isError).toBe(false);
  });

  // Whoever the organization has no record of is taken for such a person, so
  // the record must outlive the person: only deleting the whole organization
  // removes it, together with every chat that could name them.
  test("nothing deletes an organization's record of a person", async () => {
    const [right] = await shared.admin<{ held: boolean }[]>`
      select has_table_privilege('opengeni_app', 'organization_memberships', 'DELETE') as held`;
    expect(right!.held).toBe(false);
    const routines = await shared.admin<{ name: string }[]>`
      select proname as name from pg_proc
      where prosrc ~* 'delete\s+from\s+(only\s+)?([a-z_]+\.)?organization_memberships'`;
    expect([...routines]).toEqual([]);
    const cascades = await shared.admin<{ parent: string }[]>`
      select confrelid::regclass::text as parent from pg_constraint
      where conrelid = 'organization_memberships'::regclass and contype = 'f'
        and confdeltype = 'c'`;
    expect(cascades.map(({ parent }) => parent)).toEqual(["managed_accounts"]);
  });
});

test("the check adds no statement to a call", async () => {
  const count = async (turn: Awaited<ReturnType<typeof turnFor>>) => {
    // The first call remembers the attempt's learning policy; count the next.
    await turn.call("scheduled_tasks_list");
    let fewest: string[] | null = null;
    // Work a call leaves behind can end during the next one: the fewest of a
    // few calls is what a call itself needs.
    for (let round = 0; round < 4; round += 1) {
      statements.length = 0;
      await turn.call("scheduled_tasks_list");
      if (!fewest || statements.length < fewest.length) fewest = [...statements];
    }
    return fewest!;
  };
  const forPerson = await count(await turnFor({ permissions: MEMBER }));
  const forNobody = await count(
    await turnFor({ initiator: { kind: "service", subjectId: "nightly-import" } }),
  );
  expect(forPerson.length).toBeGreaterThan(0);
  expect(forPerson.length).toBe(forNobody.length);
  // The membership is read inside the statements that prove the attempt live.
  const reads = forPerson.filter((statement) => statement.includes("person.permissions"));
  expect(reads.length).toBeGreaterThan(0);
  for (const read of reads) expect(read).toContain("turn_initiator_subject_id");
});
