import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  CreateScheduledTaskRequest,
  UpdateScheduledTaskRequest,
  type AccessGrant,
  type Permission,
  type ScheduledTask,
} from "@opengeni/contracts";
import {
  createValidatedScheduledTask,
  updateScheduledTaskForApi,
  validatedScheduledTaskUpdate,
} from "@opengeni/core";
import {
  bootstrapWorkspace,
  createApiKey,
  createDb,
  createOrganizationApiKey,
  createSession,
  getScheduledTask,
  scheduledTaskMaySteerSession,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";

// `steersAnyTurn` lets an automation's runs interrupt whoever works in its
// chat, so saving it takes what session_steer takes: a chat its runs join,
// permission to control chats, and access to this one, for the person who
// saves and for the identity the runs act as.
setDefaultTimeout(120_000);
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("scheduled-task-steers-any-turn");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const settings = () => testSettings({ databaseUrl: shared.appUrl, sandboxBackend: "none" });
const WITHOUT_CONTROL: Permission[] = [
  "workspace:read",
  "sessions:read",
  "sessions:create",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
];

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "steers-any-turn",
    accountExternalId: suffix,
    accountName: "Steers any turn",
    workspaceExternalSource: "steers-any-turn",
    workspaceExternalId: suffix,
    workspaceName: "Steers any turn",
    subjectId: `user:${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const [personal] = await shared.admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal') returning id`;
  await shared.admin`insert into organization_memberships
    (account_id, subject_id, status, personal_workspace_id)
    values (${grant.accountId}, ${grant.subjectId}, 'active', ${personal!.id})`;
  return { grant, sessionId: await chat(grant) };
}

async function chat(grant: AccessGrant) {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    initialMessage: "Hello",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return session.id;
}

async function create(
  grant: AccessGrant,
  input: { sessionId?: string; steersAnyTurn?: boolean; overlapPolicy?: string },
) {
  return await createValidatedScheduledTask({
    settings: settings(),
    db: client.db,
    objectStorage: null,
    grant,
    payload: CreateScheduledTaskRequest.parse({
      name: "Answer messages",
      schedule: { type: "manual" },
      ...(input.sessionId
        ? { prompt: "Answer them", targetSessionId: input.sessionId }
        : { runMode: "new_session_per_run", agentConfig: { prompt: "Answer them" } }),
      overlapPolicy: input.overlapPolicy ?? "steer",
      ...(input.steersAnyTurn === undefined ? {} : { steersAnyTurn: input.steersAnyTurn }),
    }),
  });
}

async function edit(grant: AccessGrant, existing: ScheduledTask, payload: object) {
  const update = await validatedScheduledTaskUpdate({
    settings: settings(),
    db: client.db,
    objectStorage: null,
    grant,
    existing,
    payload: UpdateScheduledTaskRequest.parse(payload),
  });
  return await updateScheduledTaskForApi(client.db, grant, existing.id, update);
}

async function limitMember(grant: AccessGrant, permissions: Permission[]) {
  await shared.admin`update workspace_memberships
    set permissions = ${shared.admin.json(permissions)}
    where workspace_id = ${grant.workspaceId!} and subject_id = ${grant.subjectId}`;
  return { ...grant, permissions };
}

test("it is off unless asked for, and is stored and read back when asked", async () => {
  const { grant, sessionId } = await fixture();
  expect((await create(grant, { sessionId })).steersAnyTurn).toBeUndefined();
  const task = await create(grant, { sessionId, steersAnyTurn: true });
  expect(task).toMatchObject({ overlapPolicy: "steer", steersAnyTurn: true });
  expect(await getScheduledTask(client.db, grant.workspaceId!, task.id)).toMatchObject({
    steersAnyTurn: true,
  });
});

test("it needs a chat the runs join and the steer choice", async () => {
  const { grant, sessionId } = await fixture();
  await expect(create(grant, { steersAnyTurn: true })).rejects.toMatchObject({ status: 422 });
  await expect(
    create(grant, { sessionId, steersAnyTurn: true, overlapPolicy: "skip" }),
  ).rejects.toMatchObject({ status: 422 });
  const plain = await create(grant, { sessionId, overlapPolicy: "buffer_one" });
  await expect(edit(grant, plain, { steersAnyTurn: true })).rejects.toMatchObject({ status: 422 });
  expect(await edit(grant, plain, { overlapPolicy: "steer", steersAnyTurn: true })).toMatchObject({
    steersAnyTurn: true,
  });
});

test("it needs permission to control the chat, on create, edit and a move to another chat", async () => {
  const { grant, sessionId } = await fixture();
  const plain = await create(grant, { sessionId });
  const steering = await create(grant, { sessionId, steersAnyTurn: true });
  const other = await chat(grant);
  // Only the live membership is limited: the request still claims every
  // permission, so the identity the runs act as is what refuses.
  const limited = await limitMember(grant, WITHOUT_CONTROL);
  for (const caller of [limited, grant]) {
    await expect(create(caller, { sessionId, steersAnyTurn: true })).rejects.toMatchObject({
      status: 403,
    });
    await expect(edit(caller, plain, { steersAnyTurn: true })).rejects.toMatchObject({
      status: 403,
    });
    await expect(edit(caller, steering, { targetSessionId: other })).rejects.toMatchObject({
      status: 403,
    });
  }
  // Any other edit still saves, and turning it off is always possible.
  expect(await edit(grant, steering, { name: "Renamed" })).toMatchObject({
    name: "Renamed",
    steersAnyTurn: true,
  });
  expect((await edit(grant, steering, { steersAnyTurn: false })).steersAnyTurn).toBeUndefined();
});

test("a chat the person can't see is not found", async () => {
  const { grant } = await fixture();
  await expect(
    create(grant, { sessionId: crypto.randomUUID(), steersAnyTurn: true }),
  ).rejects.toMatchObject({ status: 404 });
});

test("it ends by itself when the automation no longer steers a chat", async () => {
  const { grant, sessionId } = await fixture();
  const task = await create(grant, { sessionId, steersAnyTurn: true });
  expect((await edit(grant, task, { overlapPolicy: "skip" })).steersAnyTurn).toBeUndefined();
  const again = (await getScheduledTask(client.db, grant.workspaceId!, task.id))!;
  expect((await edit(grant, again, { overlapPolicy: "steer" })).steersAnyTurn).toBeUndefined();
});

for (const kind of ["workspace", "organization"] as const)
  test(`an automation of ${kind === "workspace" ? "a" : "an"} ${kind} key gets it only when the key may control chats`, async () => {
    const { grant, sessionId } = await fixture();
    const keyGrant = async (permissions: Permission[]): Promise<AccessGrant> => {
      const input = {
        accountId: grant.accountId,
        name: "Integration",
        prefix: crypto.randomUUID().slice(0, 12),
        keyHash: crypto.randomUUID(),
        permissions,
      };
      const key =
        kind === "workspace"
          ? await createApiKey(client.db, { ...input, workspaceId: grant.workspaceId! })
          : await createOrganizationApiKey(client.db, input);
      return { ...grant, subjectId: `api_key:${key.id}`, permissions };
    };
    const may = await keyGrant([...WITHOUT_CONTROL, "sessions:control"]);
    const task = await create(may, { sessionId, steersAnyTurn: true });
    expect(task.steersAnyTurn).toBe(true);
    const plain = await create(may, { sessionId });
    expect((await edit(may, plain, { steersAnyTurn: true })).steersAnyTurn).toBe(true);
    // The stored key decides, whatever the request claims.
    const mayNot = { ...(await keyGrant(WITHOUT_CONTROL)), permissions: may.permissions };
    await expect(create(mayNot, { sessionId, steersAnyTurn: true })).rejects.toMatchObject({
      status: 403,
    });
    const other = await create(mayNot, { sessionId });
    await expect(edit(mayNot, other, { steersAnyTurn: true })).rejects.toMatchObject({
      status: 403,
    });
    await expect(edit(grant, other, { steersAnyTurn: true })).rejects.toMatchObject({
      status: 403,
    });
  });

test("the identity the runs act as decides, with its limits and the state of its key", async () => {
  const { grant } = await fixture();
  const CONTROL: Permission[] = [...WITHOUT_CONTROL, "sessions:control"];
  const may = async (
    identity: {
      ownerSubjectId?: string;
      createdBySubjectId?: string;
      creatorPermissions?: Permission[];
    },
    session: { visibility: string; ownerSubjectId: string | null } | null = null,
  ) =>
    await scheduledTaskMaySteerSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      identity: {
        ownerSubjectId: null,
        createdBySubjectId: null,
        creatorPermissions: null,
        ...identity,
      },
      session,
    });
  const person = { ownerSubjectId: grant.subjectId };
  const onlyMe = (ownerSubjectId: string) => ({ visibility: "user_private", ownerSubjectId });
  expect(await may(person)).toBe(true);
  expect(await may(person, onlyMe(grant.subjectId))).toBe(true);
  expect(await may(person, onlyMe("user:colleague"))).toBe(false);
  expect(await may({ creatorPermissions: CONTROL }, onlyMe(grant.subjectId))).toBe(false);
  expect(await may({ ownerSubjectId: "user:stranger" })).toBe(false);

  // What the creator could do is a limit, for a person's runs and for the workspace's.
  for (const identity of [person, {}]) {
    expect(await may({ ...identity, creatorPermissions: CONTROL })).toBe(true);
    expect(await may({ ...identity, creatorPermissions: WITHOUT_CONTROL })).toBe(false);
  }

  const [elsewhere] = await shared.admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name) values (${grant.accountId}, 'Elsewhere') returning id`;
  const key = async (change: { workspaceId?: string } = {}) => {
    const { id } = await createApiKey(client.db, {
      accountId: grant.accountId,
      workspaceId: change.workspaceId ?? grant.workspaceId!,
      name: "Integration",
      prefix: crypto.randomUUID().slice(0, 12),
      keyHash: crypto.randomUUID(),
      permissions: CONTROL,
    });
    return { id, identity: { createdBySubjectId: `api_key:${id}` } };
  };
  const good = await key();
  expect(await may(good.identity)).toBe(true);
  await shared.admin`update api_keys set expires_at = now() - interval '1 minute' where id = ${good.id}`;
  expect(await may(good.identity)).toBe(false);
  await shared.admin`update api_keys set expires_at = now() + interval '1 hour' where id = ${good.id}`;
  expect(await may(good.identity)).toBe(true);
  await shared.admin`update api_keys set revoked_at = now() where id = ${good.id}`;
  expect(await may(good.identity)).toBe(false);
  expect(await may((await key({ workspaceId: elsewhere!.id })).identity)).toBe(false);
  const organizationKey = async (workspaceId: string) => {
    const { id } = await createOrganizationApiKey(client.db, {
      accountId: grant.accountId,
      name: "Integration",
      prefix: crypto.randomUUID().slice(0, 12),
      keyHash: crypto.randomUUID(),
      permissions: CONTROL,
      policy: {
        preset: "custom",
        permissions: CONTROL,
        workspaceScope: { kind: "selected", workspaceIds: [workspaceId] },
      },
    });
    return { createdBySubjectId: `api_key:${id}` };
  };
  expect(await may(await organizationKey(grant.workspaceId!))).toBe(true);
  expect(await may(await organizationKey(elsewhere!.id))).toBe(false);
});

test("a flag an older release left on without steer reads as off, and stays off", async () => {
  const { grant, sessionId } = await fixture();
  const task = await create(grant, { sessionId, steersAnyTurn: true });
  await shared.admin`update scheduled_tasks set overlap_policy = 'skip' where id = ${task.id}`;
  const stored = (await getScheduledTask(client.db, grant.workspaceId!, task.id))!;
  expect(stored.steersAnyTurn).toBeUndefined();
  expect((await edit(grant, stored, { overlapPolicy: "steer" })).steersAnyTurn).toBeUndefined();
});
