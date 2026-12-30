import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  createOrganizationApiKey,
  createSession,
  createWorkspace,
  ensureExternalIdentity,
  withSessionRlsActorContext,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp, type AppDependencies } from "../src/app";

let shared: SharedTestDatabase;
let db: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("scheduled-task-audience");
  if (!acquired) throw new Error("Schedule audience tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
});

const noop = async () => undefined;
const memberPermissions = [
  "workspace:read",
  "sessions:read",
  "sessions:create",
  "sessions:control",
  "scheduled_tasks:run",
  "scheduled_tasks:manage",
];

async function fixture(settingsOverrides: Parameters<typeof testSettings>[0] = {}) {
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('Schedule audience fixture') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Team workspace" });
  const token = crypto.randomUUID();
  await createOrganizationApiKey(db.db, {
    accountId,
    name: "Service fixture",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: [
      "workspace:read",
      "workspace:admin",
      "members:manage",
      "sessions:read",
      "sessions:create",
      "sessions:control",
      "scheduled_tasks:run",
      "scheduled_tasks:manage",
      "account:admin",
    ],
  });
  const app = createApp({
    db: db.db,
    bus: new MemoryEventBus(),
    settings: testSettings({
      productAccessMode: "configured",
      sandboxBackend: "none",
      ...settingsOverrides,
    }),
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
    managedAuth: null,
  } as unknown as AppDependencies);
  const source = "example:instance";
  const service = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const person = async (permissions: string[]) => {
    const identity = await ensureExternalIdentity(db.db, {
      accountId,
      source,
      externalId: crypto.randomUUID(),
    });
    const added = await app.request(`/v1/workspaces/${workspace.id}/external-members`, {
      method: "POST",
      headers: service,
      body: JSON.stringify({
        identity: { source, externalId: identity.externalId },
        permissions,
        operationId: crypto.randomUUID(),
      }),
    });
    expect(added.status).toBe(200);
    return {
      subjectId: identity.subjectId,
      headers: {
        ...service,
        "x-opengeni-external-actor": encodeURIComponent(
          JSON.stringify({
            mode: "external",
            identity: { source, externalId: identity.externalId },
          }),
        ),
      },
    };
  };
  const owner = await person(memberPermissions);
  const other = await person(memberPermissions);
  const admin = await person([...memberPermissions, "workspace:admin"]);
  await shared.admin`insert into session_tenancy_activations (account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'scheduled-task-audience-test')`;
  await shared.admin`insert into organization_private_session_settings (account_id, enabled, version, updated_by_membership_id)
    values (${accountId}, true, 1, null) on conflict (account_id) do update set enabled = true`;
  const base = `/v1/workspaces/${workspace.id}/scheduled-tasks`;
  const create = async (headers: Record<string, string>, body: Record<string, unknown>) =>
    await app.request(base, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Weekly review of my notes",
        schedule: { type: "interval", everySeconds: 3600 },
        agentConfig: {
          prompt: "Summarize my private notes",
          resources: [],
          tools: [],
          metadata: {},
          sandboxBackend: "none",
        },
        ...body,
      }),
    });
  return { app, accountId, workspace, base, owner, other, admin, create };
}

test("an Only me schedule is hidden from other members and summarized for admins", async () => {
  const f = await fixture();
  const createdPrivate = await f.create(f.owner.headers, { visibility: "private" });
  expect(createdPrivate.status).toBe(201);
  const privateTask = (await createdPrivate.json()) as { id: string; visibility: string };
  expect(privateTask.visibility).toBe("private");
  const createdShared = await f.create(f.owner.headers, { name: "Team digest" });
  expect(createdShared.status).toBe(201);
  const sharedTask = (await createdShared.json()) as { id: string; visibility: string };
  expect(sharedTask.visibility).toBe("workspace");

  const listFor = async (headers: Record<string, string>) =>
    ((await (await f.app.request(f.base, { headers })).json()) as Array<{ id: string }>).map(
      (task) => task.id,
    );
  expect((await listFor(f.owner.headers)).sort()).toEqual([privateTask.id, sharedTask.id].sort());
  expect(await listFor(f.other.headers)).toEqual([sharedTask.id]);
  expect(await listFor(f.admin.headers)).toEqual([sharedTask.id]);

  // Another member cannot tell it from a schedule that does not exist.
  const missing = crypto.randomUUID();
  for (const [method, suffix, body] of [
    ["GET", "", undefined],
    ["GET", "/runs", undefined],
    ["PATCH", "", { name: "Mine now" }],
    ["POST", "/pause", undefined],
    ["POST", "/resume", undefined],
    ["POST", "/trigger", {}],
    ["DELETE", "", undefined],
  ] as const) {
    const request = async (id: string) =>
      await f.app.request(`${f.base}/${id}${suffix}`, {
        method,
        headers: f.other.headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const denied = await request(privateTask.id);
    const absent = await request(missing);
    expect({ route: `${method} ${suffix}`, status: denied.status }).toEqual({
      route: `${method} ${suffix}`,
      status: absent.status,
    });
    expect(denied.status).toBe(404);
  }
  expect(
    (await f.app.request(`${f.base}/private-summaries`, { headers: f.other.headers })).status,
  ).toBe(403);

  // An admin sees that it exists, whose it is and how often it runs, never
  // its name or prompt, and can pause it.
  const summaries = await f.app.request(`${f.base}/private-summaries`, {
    headers: f.admin.headers,
  });
  expect(summaries.status).toBe(200);
  const summaryBody = (await summaries.json()) as {
    schedules: Array<Record<string, unknown>>;
  };
  expect(summaryBody.schedules).toHaveLength(1);
  expect(summaryBody.schedules[0]).toMatchObject({
    id: privateTask.id,
    ownerSubjectId: f.owner.subjectId,
    status: "active",
    schedule: { type: "interval", everySeconds: 3600 },
    lastRunAt: null,
    last30Days: { runs: 0, creditUsd: 0, estimatedProviderUsd: 0 },
  });
  const serialized = JSON.stringify(summaryBody);
  expect(serialized).not.toContain("Weekly review");
  expect(serialized).not.toContain("private notes");
  expect(
    (await f.app.request(`${f.base}/${privateTask.id}`, { headers: f.admin.headers })).status,
  ).toBe(404);
  // The ordinary pause route treats it as missing; admins pause it from its summary.
  expect(
    (
      await f.app.request(`${f.base}/${privateTask.id}/pause`, {
        method: "POST",
        headers: f.admin.headers,
      })
    ).status,
  ).toBe(404);
  const paused = await f.app.request(`${f.base}/private-summaries/${privateTask.id}/pause`, {
    method: "POST",
    headers: f.admin.headers,
  });
  expect(paused.status).toBe(200);
  const pausedBody = (await paused.json()) as Record<string, unknown>;
  expect(pausedBody).toMatchObject({ id: privateTask.id, status: "paused" });
  expect(JSON.stringify(pausedBody)).not.toContain("private notes");
  // Resuming stays with the owner.
  expect(
    (
      await f.app.request(`${f.base}/${privateTask.id}/resume`, {
        method: "POST",
        headers: f.admin.headers,
      })
    ).status,
  ).toBe(404);
  const ownerView = await f.app.request(`${f.base}/${privateTask.id}`, {
    headers: f.owner.headers,
  });
  expect(((await ownerView.json()) as { status: string }).status).toBe("paused");

  // The owner can open it up to the workspace, and everyone then sees it.
  const widened = await f.app.request(`${f.base}/${privateTask.id}`, {
    method: "PATCH",
    headers: f.owner.headers,
    body: JSON.stringify({ visibility: "workspace" }),
  });
  expect(widened.status).toBe(200);
  expect(((await widened.json()) as { visibility: string }).visibility).toBe("workspace");
  expect((await listFor(f.other.headers)).sort()).toEqual([privateTask.id, sharedTask.id].sort());
});

test("a schedule that posts into an Only me chat is Only me", async () => {
  const f = await fixture();
  const chat = await withSessionRlsActorContext({ subjectId: f.owner.subjectId }, () =>
    createSession(db.db, {
      accountId: f.accountId,
      workspaceId: f.workspace.id,
      initialMessage: "Private work",
      resources: [],
      metadata: {},
      visibility: "user_private",
      createdBy: { kind: "subject", subjectId: f.owner.subjectId },
      subjectId: f.owner.subjectId,
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    }),
  );
  const message = (body: Record<string, unknown>) =>
    f.app.request(f.base, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({
        name: "Morning check-in",
        schedule: { type: "interval", everySeconds: 3600 },
        prompt: "Check in",
        targetSessionId: chat.id,
        ...body,
      }),
    });
  const refused = await message({ visibility: "workspace" });
  expect(refused.status).toBe(422);
  expect(((await refused.json()) as { error: { message: string } }).error.message).toBe(
    "This schedule posts into an Only me chat, so it is Only me too.",
  );
  const created = await message({});
  expect(created.status).toBe(201);
  const task = (await created.json()) as { id: string; visibility: string };
  expect(task.visibility).toBe("private");
  const widen = await f.app.request(`${f.base}/${task.id}`, {
    method: "PATCH",
    headers: f.owner.headers,
    body: JSON.stringify({ visibility: "workspace" }),
  });
  expect(widen.status).toBe(422);
  const peers = (await (
    await f.app.request(f.base, { headers: f.other.headers })
  ).json()) as Array<{ id: string }>;
  expect(peers.map((row) => row.id)).not.toContain(task.id);

  // Its runs and usage live in the owner's Only me chat, which the admin
  // cannot see. The admin still gets the run count and cost, and can pause it.
  const firedAt = new Date(Date.now() - 60_000);
  // A finished run, recorded directly rather than through run admission.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into scheduled_task_runs (task_id, trigger_type, status, account_id, workspace_id, session_id, fired_at)
      values (${task.id}, 'schedule', 'succeeded', ${f.accountId}, ${f.workspace.id}, ${chat.id}, ${firedAt})`;
  });
  await shared.admin`
    insert into model_call_facts (
      account_id, workspace_id, session_id, turn_id, source_key, provider, provider_api, model,
      billing_path, input_tokens, output_tokens, cached_tokens, total_tokens,
      priced_cost_micros, estimated_provider_cost_micros, pricing_source, occurred_at, scheduled_task_id
    ) values (
      ${f.accountId}, ${f.workspace.id}, ${chat.id}, gen_random_uuid(), ${crypto.randomUUID()},
      'openai', 'responses', 'gpt-credits', 'opengeni_credits', 90, 10, 0, 100,
      1250000, 400000, 'configured_list_price', ${firedAt}, ${task.id}
    )`;
  expect((await f.app.request(f.base, { headers: f.admin.headers })).status).toBe(200);
  // Insights leaves the schedule out of the per-schedule list and counts its
  // usage only in the owner's private total, with no schedule or chat named.
  const insights = await f.app.request(`/v1/workspaces/${f.workspace.id}/insights?range=week`, {
    headers: f.admin.headers,
  });
  expect(insights.status).toBe(200);
  const insightsBody = (
    (await insights.json()) as {
      snapshot: {
        schedules: Array<{ id: string }>;
        privateChats: Array<{ you: boolean; calls: number; tokens: number; creditUsd: number }>;
      };
    }
  ).snapshot;
  expect(insightsBody.schedules.map((row) => row.id)).not.toContain(task.id);
  expect(insightsBody.privateChats).toEqual([
    expect.objectContaining({ you: false, calls: 1, tokens: 100, creditUsd: 1.25 }),
  ]);
  const insightsText = JSON.stringify(insightsBody);
  for (const hidden of [task.id, chat.id, "Morning check-in", "Private work", "Check in"]) {
    expect(insightsText).not.toContain(hidden);
  }
  const adminSummaries = (await (
    await f.app.request(`${f.base}/private-summaries`, { headers: f.admin.headers })
  ).json()) as { schedules: Array<Record<string, unknown>> };
  expect(adminSummaries.schedules).toEqual([
    expect.objectContaining({
      id: task.id,
      ownerSubjectId: f.owner.subjectId,
      status: "active",
      lastRunAt: firedAt.toISOString(),
      last30Days: { runs: 1, creditUsd: 1.25, estimatedProviderUsd: 0.4 },
    }),
  ]);
  expect(JSON.stringify(adminSummaries)).not.toContain("Morning check-in");
  expect(JSON.stringify(adminSummaries)).not.toContain(chat.id);
  const paused = await f.app.request(`${f.base}/private-summaries/${task.id}/pause`, {
    method: "POST",
    headers: f.admin.headers,
  });
  expect(paused.status).toBe(200);
  expect(await paused.json()).toMatchObject({ id: task.id, status: "paused" });
  const [stored] = await shared.admin`select status from scheduled_tasks where id = ${task.id}`;
  expect(stored?.status).toBe("paused");
  // Another member still cannot pause or detect it.
  expect(
    (
      await f.app.request(`${f.base}/${task.id}/pause`, {
        method: "POST",
        headers: f.other.headers,
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await f.app.request(`${f.base}/private-summaries/${task.id}/pause`, {
        method: "POST",
        headers: f.other.headers,
      })
    ).status,
  ).toBe(403);
  // Pausing again is a no-op that still returns the summary.
  const again = await f.app.request(`${f.base}/private-summaries/${task.id}/pause`, {
    method: "POST",
    headers: f.admin.headers,
  });
  expect(again.status).toBe(200);
  expect(await again.json()).toMatchObject({ id: task.id, status: "paused" });
});

test("an automation whose chat became Only me stays Only me when it leaves that chat", async () => {
  const f = await fixture();
  const start = (visibility: "user_private" | "workspace_shared") =>
    withSessionRlsActorContext({ subjectId: f.owner.subjectId }, () =>
      createSession(db.db, {
        accountId: f.accountId,
        workspaceId: f.workspace.id,
        initialMessage: "Team work",
        resources: [],
        metadata: {},
        visibility,
        createdBy: { kind: "subject", subjectId: f.owner.subjectId },
        subjectId: f.owner.subjectId,
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      }),
    );
  const elsewhere = await start("workspace_shared");
  const agentConfig = {
    prompt: "Check in",
    resources: [],
    tools: [],
    metadata: {},
    sandboxBackend: "none",
  };
  const newChats = { runMode: "new_session_per_run", agentConfig };
  const read = async (headers: Record<string, string>, id: string) => {
    const response = await f.app.request(`${f.base}/${id}`, { headers });
    return response.status === 200
      ? ((await response.json()) as { visibility: string }).visibility
      : response.status;
  };
  const edit = async (id: string, body: Record<string, unknown>) => {
    const response = await f.app.request(`${f.base}/${id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify(body),
    });
    expect({ status: response.status, body: await response.clone().json() }).toMatchObject({
      status: 200,
    });
    return ((await response.json()) as { visibility: string }).visibility;
  };
  /** Made while its chat was shared; the chat became Only me afterwards. */
  const hiddenWithItsChat = async () => {
    const chat = await start("workspace_shared");
    const created = await f.create(f.owner.headers, {
      name: "Morning check-in",
      prompt: "Check in",
      targetSessionId: chat.id,
      agentConfig: undefined,
    });
    expect(created.status).toBe(201);
    const { id, visibility } = (await created.json()) as { id: string; visibility: string };
    expect(visibility).toBe("workspace");
    expect(await read(f.other.headers, id)).toBe("workspace");
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set visibility = 'user_private', owner_subject_id = ${f.owner.subjectId}
        where id = ${chat.id}`;
    });
    // Its owner reads what colleagues now see of it, on every read.
    expect(await read(f.other.headers, id)).toBe(404);
    expect(await read(f.owner.headers, id)).toBe("private");
    const listed = (await (
      await f.app.request(f.base, { headers: f.owner.headers })
    ).json()) as Array<{ id: string; visibility: string }>;
    expect(listed.find((row) => row.id === id)?.visibility).toBe("private");
    return id;
  };

  for (const move of [newChats, { targetSessionId: elsewhere.id }]) {
    const id = await hiddenWithItsChat();
    expect(await edit(id, move)).toBe("private");
    expect(await read(f.owner.headers, id)).toBe("private");
    expect(await read(f.other.headers, id)).toBe(404);
  }
  // The same edit can share it.
  const id = await hiddenWithItsChat();
  expect(await edit(id, { ...newChats, visibility: "workspace" })).toBe("workspace");
  expect(await read(f.other.headers, id)).toBe("workspace");
  // The chat an automation keeps for all its runs counts the same way.
  const kept = await f.create(f.owner.headers, {
    name: "Weekly check-in",
    runMode: "reusable_session",
  });
  expect(kept.status).toBe(201);
  const reusing = ((await kept.json()) as { id: string }).id;
  const own = await start("user_private");
  await shared.admin`update scheduled_tasks set reusable_session_id = ${own.id} where id = ${reusing}`;
  expect(await read(f.other.headers, reusing)).toBe(404);
  expect(await read(f.owner.headers, reusing)).toBe("private");
  // An edit that leaves it there, such as a new name, records it too, so a
  // later move doesn't depend on that chat.
  const renamed = await hiddenWithItsChat();
  expect(await edit(renamed, { name: "Evening check-in" })).toBe("private");
  const [stored] = await shared.admin`select visibility from scheduled_tasks where id = ${renamed}`;
  expect(stored?.visibility).toBe("user_private");
});

test("an automation without an owner can still be managed when its chat becomes Only me", async () => {
  const f = await fixture();
  const start = () =>
    withSessionRlsActorContext({ subjectId: f.owner.subjectId }, () =>
      createSession(db.db, {
        accountId: f.accountId,
        workspaceId: f.workspace.id,
        initialMessage: "Team work",
        resources: [],
        metadata: {},
        visibility: "workspace_shared",
        createdBy: { kind: "subject", subjectId: f.owner.subjectId },
        subjectId: f.owner.subjectId,
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      }),
    );
  const elsewhere = await start();
  const newChats = {
    runMode: "new_session_per_run",
    agentConfig: { prompt: "Check in", resources: [], tools: [], metadata: {} },
  };
  const read = async (headers: Record<string, string>, id: string) => {
    const response = await f.app.request(`${f.base}/${id}`, { headers });
    return response.status === 200
      ? ((await response.json()) as { visibility: string }).visibility
      : response.status;
  };
  const edit = async (id: string, body: Record<string, unknown>) => {
    const response = await f.app.request(`${f.base}/${id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.text() };
  };
  const stored = async (id: string) => {
    const [row] = await shared.admin`
      select name, status, visibility, owner_subject_id, reusable_session_id, authority_revision::int,
        agent_config ->> 'prompt' as prompt, created_by_subject_id
      from scheduled_tasks where id = ${id}`;
    return row!;
  };
  /** One nobody owns, made while its chat was shared; the chat's owner made it Only me since. */
  const hiddenWithItsChat = async () => {
    const chat = await start();
    const created = await f.create(f.owner.headers, {
      name: "Morning check-in",
      prompt: "Check in",
      targetSessionId: chat.id,
      agentConfig: undefined,
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set visibility = 'user_private', owner_subject_id = ${f.owner.subjectId}
        where id = ${chat.id}`;
      await tx`update scheduled_tasks set owner_subject_id = null, created_by_kind = 'service',
          created_by_subject_id = ${`api_key:${crypto.randomUUID()}`}
        where id = ${id}`;
    });
    expect(await read(f.owner.headers, id)).toBe("private");
    expect(await read(f.other.headers, id)).toBe(404);
    return id;
  };

  // It can be renamed and paused where it is. As for any automation, each copies
  // what its runs may use to a new revision, with nothing of the editor's.
  const id = await hiddenWithItsChat();
  const before = await stored(id);
  for (const [body, change] of [
    [{ name: "Evening check-in" }, { name: "Evening check-in", authority_revision: 2 }],
    [{ status: "paused" }, { name: "Evening check-in", status: "paused", authority_revision: 3 }],
  ] as const) {
    const edited = await edit(id, body);
    expect(edited).toMatchObject({ status: 200 });
    expect(JSON.parse(edited.body).visibility).toBe("private");
    expect(await stored(id)).toEqual({ ...before, ...change });
  }
  expect(await read(f.other.headers, id)).toBe(404);

  // Its runs are refused in that chat, so there it can't be turned back on or
  // told to do something else, nor be Only me itself. Nothing is saved.
  const paused = await stored(id);
  for (const [body, reason] of [
    [{ status: "active" }, "it can't run in an Only me chat"],
    [{ prompt: "Something else" }, "it can't run in an Only me chat"],
    // Moving it shows it to the workspace, so the same edit has to choose that.
    [newChats, "Choose Workspace to move it"],
    [{ targetSessionId: elsewhere.id }, "Choose Workspace to move it"],
    [{ ...newChats, visibility: "private" }, "Only a person can have an Only me schedule"],
  ] as const) {
    const refused = await edit(id, body);
    expect(refused.status).toBe(422);
    expect(refused.body).toContain(reason);
    expect(await stored(id)).toEqual(paused);
  }

  // With that choice it moves, still without an owner, and works as any other.
  for (const [move, chatId] of [
    [newChats, null],
    [{ targetSessionId: elsewhere.id }, elsewhere.id],
  ] as const) {
    const moving = await hiddenWithItsChat();
    const moved = await edit(moving, { ...move, visibility: "workspace" });
    expect(moved).toMatchObject({ status: 200 });
    expect(await stored(moving)).toMatchObject({
      visibility: "workspace_shared",
      owner_subject_id: null,
      reusable_session_id: chatId,
      authority_revision: before.authority_revision + 1,
    });
    expect(await read(f.other.headers, moving)).toBe("workspace");
    expect(await edit(moving, { status: "paused" })).toMatchObject({ status: 200 });
    expect(await edit(moving, { status: "active" })).toMatchObject({ status: 200 });
  }
});

test("Only me schedules follow the organization's Only me setting", async () => {
  const f = await fixture();
  await shared.admin`update organization_private_session_settings set enabled = false where account_id = ${f.accountId}`;
  const refused = await f.create(f.owner.headers, { visibility: "private" });
  expect(refused.status).toBe(403);
  expect(((await refused.json()) as { error: { message: string } }).error.message).toBe(
    "Only me schedules are turned off for this organization.",
  );
  expect((await f.create(f.owner.headers, {})).status).toBe(201);
});

test("the organization decides whether admins see Only me schedules; a deployment can require it", async () => {
  const hideFromAdmins = async (accountId: string) =>
    await shared.admin`insert into organization_privacy_preferences (account_id, admins_see_private_schedules)
      values (${accountId}, false)
      on conflict (account_id) do update set admins_see_private_schedules = false`;
  const summariesFor = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const response = await f.app.request(`${f.base}/private-summaries`, {
      headers: f.admin.headers,
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { schedules: Array<{ id: string }> }).schedules;
  };

  const f = await fixture();
  const created = await f.create(f.owner.headers, { visibility: "private" });
  expect(created.status).toBe(201);
  const task = (await created.json()) as { id: string };
  expect((await summariesFor(f)).map((row) => row.id)).toEqual([task.id]);

  // Turned off: fully hidden from admins, like an Only me chat.
  await hideFromAdmins(f.accountId);
  expect(await summariesFor(f)).toEqual([]);
  for (const path of [
    `${f.base}/private-summaries/${task.id}/pause`,
    `${f.base}/${task.id}/pause`,
  ]) {
    expect((await f.app.request(path, { method: "POST", headers: f.admin.headers })).status).toBe(
      404,
    );
  }
  const [stored] = await shared.admin`select status from scheduled_tasks where id = ${task.id}`;
  expect(stored?.status).toBe("active");
  // The owner is unaffected.
  expect((await f.app.request(`${f.base}/${task.id}`, { headers: f.owner.headers })).status).toBe(
    200,
  );

  // A deployment that requires admins to see them overrides the organization.
  const locked = await fixture({ privacyAdminScheduleSummariesRequired: true });
  const lockedCreated = await locked.create(locked.owner.headers, { visibility: "private" });
  const lockedTask = (await lockedCreated.json()) as { id: string };
  await hideFromAdmins(locked.accountId);
  expect((await summariesFor(locked)).map((row) => row.id)).toEqual([lockedTask.id]);
});

test("a deployment that turns Only me off refuses new Only me schedules", async () => {
  const f = await fixture({ privacyOnlyMeAllowed: false });
  const refused = await f.create(f.owner.headers, { visibility: "private" });
  expect(refused.status).toBe(403);
  expect((await f.create(f.owner.headers, {})).status).toBe(201);
});

test("only its owner's schedules can run on a personal machine, Only me or shared", async () => {
  const f = await fixture({ sandboxOwnershipEnabled: true, sandboxSelfhostedEnabled: true });
  const machine = await shared.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${f.accountId}, true)`;
    await tx`select set_config('opengeni.workspace_id', ${f.workspace.id}, true)`;
    await tx`select set_config('opengeni.subject_id', ${f.owner.subjectId}, true)`;
    const [row] = await tx<Array<{ sandboxId: string }>>`
      select sandbox_id as "sandboxId" from finalize_scoped_enrollment(
        ${f.accountId}::uuid, ${f.workspace.id}::uuid, 'user',
        ${`pubkey-${crypto.randomUUID()}`}, false, false, 'linux', 'x86_64', 'My laptop', false
      )`;
    return row!;
  });
  const onMachine = {
    prompt: "Tidy my downloads folder",
    resources: [],
    tools: [],
    metadata: {},
    machineTarget: { targetSandboxId: machine.sandboxId },
  };

  const forEveryone = await f.create(f.owner.headers, { agentConfig: onMachine });
  expect(forEveryone.status).toBe(201);
  expect(((await forEveryone.json()) as { visibility: string }).visibility).toBe("workspace");
  const notTheirs = await f.create(f.other.headers, {
    visibility: "private",
    agentConfig: onMachine,
  });
  expect(notTheirs.status).toBe(422);
  const notTheirsShared = await f.create(f.other.headers, { agentConfig: onMachine });
  expect(notTheirsShared.status).toBe(422);

  const created = await f.create(f.owner.headers, {
    visibility: "private",
    agentConfig: onMachine,
  });
  expect(created.status).toBe(201);
  const task = (await created.json()) as { id: string; visibility: string };
  expect(task.visibility).toBe("private");
  // Sharing it keeps it on the owner's machine: it still runs as its owner.
  const widened = await f.app.request(`${f.base}/${task.id}`, {
    method: "PATCH",
    headers: f.owner.headers,
    body: JSON.stringify({ visibility: "workspace" }),
  });
  expect(widened.status).toBe(200);
  expect(((await widened.json()) as { visibility: string }).visibility).toBe("workspace");
  const renamed = await f.app.request(`${f.base}/${task.id}`, {
    method: "PATCH",
    headers: f.owner.headers,
    body: JSON.stringify({ name: "Tidy downloads" }),
  });
  expect(renamed.status).toBe(200);
});

test("an admin turns someone else's shared schedule off and on again with the same permission", async () => {
  const f = await fixture();
  const created = await f.create(f.owner.headers, { name: "Review when mentioned on a PR" });
  expect(created.status).toBe(201);
  const task = (await created.json()) as { id: string; ownerSubjectId: string | null };
  expect(task.ownerSubjectId).toBe(f.owner.subjectId);
  const toggle = async (headers: Record<string, string>, action: "pause" | "resume") =>
    await f.app.request(`${f.base}/${task.id}/${action}`, { method: "POST", headers });
  const status = async () =>
    (
      (await (
        await f.app.request(`${f.base}/${task.id}`, { headers: f.owner.headers })
      ).json()) as {
        status: string;
      }
    ).status;

  // The case that triggered it: off worked, on was refused as owner-only.
  const off = await toggle(f.admin.headers, "pause");
  expect(off.status).toBe(200);
  expect(await status()).toBe("paused");
  const on = await toggle(f.admin.headers, "resume");
  expect(on.status).toBe(200);
  expect(((await on.json()) as { status: string }).status).toBe("active");
  expect(await status()).toBe("active");
  // Off and on again, and resuming an active one changes nothing.
  expect((await toggle(f.admin.headers, "pause")).status).toBe(200);
  expect((await toggle(f.admin.headers, "resume")).status).toBe(200);
  expect((await toggle(f.admin.headers, "resume")).status).toBe(200);
  expect(await status()).toBe("active");
  // Each admin toggle is audited with who did it and whose schedule it is.
  const audited = await shared.admin<{ action: string; subject_id: string; owner: string }[]>`
    select action, subject_id, metadata->>'ownerSubjectId' as owner from audit_events
    where target_type = 'scheduled_task' and target_id = ${task.id} order by occurred_at`;
  expect(audited.map((row) => row.action)).toEqual([
    "scheduled_task.admin_paused",
    "scheduled_task.admin_resumed",
    "scheduled_task.admin_paused",
    "scheduled_task.admin_resumed",
  ]);
  expect(new Set(audited.map((row) => row.subject_id))).toEqual(new Set([f.admin.subjectId]));
  expect(new Set(audited.map((row) => row.owner))).toEqual(new Set([f.owner.subjectId]));

  // Editing it still belongs to its owner.
  const renamed = await f.app.request(`${f.base}/${task.id}`, {
    method: "PATCH",
    headers: f.admin.headers,
    body: JSON.stringify({ name: "Mine now" }),
  });
  expect(renamed.status).toBe(403);

  // A member who is neither owner nor admin can do neither.
  expect((await toggle(f.other.headers, "pause")).status).toBe(403);
  expect((await toggle(f.owner.headers, "pause")).status).toBe(200);
  expect((await toggle(f.other.headers, "resume")).status).toBe(403);
  expect(await status()).toBe("paused");
  // The owner turns their own off and on as before.
  expect((await toggle(f.owner.headers, "resume")).status).toBe(200);
  expect(await status()).toBe("active");

  // An admin's own schedule locked to the app or key that created it: they can
  // pause it, so they can resume it too, though editing stays with that creator.
  const lockedCreated = await f.create(f.admin.headers, { name: "Made by an app" });
  expect(lockedCreated.status).toBe(201);
  const locked = (await lockedCreated.json()) as { id: string };
  // Recorded directly: the creator columns are immutable once written.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_tasks set creator_locked = true, created_by_subject_id = 'app:creator'
      where id = ${locked.id}`;
  });
  const lockedToggle = async (action: "pause" | "resume") =>
    await f.app.request(`${f.base}/${locked.id}/${action}`, {
      method: "POST",
      headers: f.admin.headers,
    });
  expect((await lockedToggle("pause")).status).toBe(200);
  const lockedOn = await lockedToggle("resume");
  expect(lockedOn.status).toBe(200);
  expect(((await lockedOn.json()) as { status: string }).status).toBe("active");
  const lockedRename = await f.app.request(`${f.base}/${locked.id}`, {
    method: "PATCH",
    headers: f.admin.headers,
    body: JSON.stringify({ name: "Mine now" }),
  });
  expect(lockedRename.status).toBe(403);
});

/** Withheld until a later release grants it, so each test says which it is. */
const ownerMayStopHiddenChatAutomations = async (allowed: boolean) =>
  await shared.admin.unsafe(
    `${allowed ? "grant" : "revoke"} execute on function
      opengeni_private.hidden_chat_scheduled_tasks_v1(uuid, uuid, integer),
      opengeni_private.stop_hidden_chat_scheduled_task_v1(uuid, uuid, uuid, text)
      ${allowed ? "to" : "from"} opengeni_app`,
  );

/** The owner's automation continues the other member's chat, now Only me to that member. */
async function hiddenChatAutomation() {
  const f = await fixture();
  const start = () =>
    withSessionRlsActorContext({ subjectId: f.other.subjectId }, () =>
      createSession(db.db, {
        accountId: f.accountId,
        workspaceId: f.workspace.id,
        initialMessage: "Quarterly salary review",
        resources: [],
        metadata: {},
        visibility: "workspace_shared",
        createdBy: { kind: "subject", subjectId: f.other.subjectId },
        subjectId: f.other.subjectId,
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      }),
    );
  const hide = async () => {
    const chat = await start();
    const created = await f.create(f.owner.headers, {
      name: "Morning check-in",
      prompt: "Check in",
      targetSessionId: chat.id,
      agentConfig: undefined,
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set visibility = 'user_private', owner_subject_id = ${f.other.subjectId}
        where id = ${chat.id}`;
      await tx`insert into scheduled_task_runs (task_id, trigger_type, status, account_id, workspace_id, session_id, fired_at)
        values (${id}, 'schedule', 'succeeded', ${f.accountId}, ${f.workspace.id}, ${chat.id}, '2026-12-01T08:00:00Z')`;
    });
    return { id, chatId: chat.id };
  };
  const request = async (headers: Record<string, string>, method: string, suffix = "") =>
    await f.app.request(`${f.base}/hidden-chat${suffix}`, { method, headers });
  const listed = async (headers: Record<string, string>) => {
    const response = await request(headers, "GET");
    expect(response.status).toBe(200);
    return ((await response.json()) as { schedules: Array<Record<string, unknown>> }).schedules;
  };
  const stored = async (id: string) => {
    const [row] =
      await shared.admin`select status, deleted_at is not null as deleted from scheduled_tasks where id = ${id}`;
    return { status: row!.status, deleted: row!.deleted };
  };
  return { ...f, hide, request, listed, stored };
}

test("the owner of an automation can stop it when its chat became Only me to someone else", async () => {
  await ownerMayStopHiddenChatAutomations(true);
  const f = await hiddenChatAutomation();
  const { id, chatId } = await f.hide();
  // The ordinary routes hide it from its owner, as before.
  const ordinary = (await (
    await f.app.request(f.base, { headers: f.owner.headers })
  ).json()) as unknown[];
  expect(ordinary).toEqual([]);
  for (const [method, suffix] of [
    ["GET", ""],
    ["GET", "/runs"],
    ["POST", "/pause"],
    ["DELETE", ""],
  ] as const)
    expect(
      (
        await f.app.request(`${f.base}/${id}${suffix}`, { method, headers: f.owner.headers })
      ).status,
    ).toBe(404);

  // Exactly what they set and when it last ran: nothing of the chat or the runs.
  const response = await f.request(f.owner.headers, "GET");
  const text = await response.text();
  expect(JSON.parse(text)).toEqual({
    schedules: [
      {
        id,
        name: "Morning check-in",
        status: "active",
        schedule: { type: "interval", everySeconds: 3600 },
        createdAt: expect.any(String),
        lastRunAt: "2026-12-01T08:00:00.000Z",
      },
    ],
  });
  expect(text).not.toContain(chatId);
  expect(text).not.toContain("salary");

  // They pause and delete it, and nothing else exists for it here.
  for (const [method, suffix] of [
    ["GET", `/${id}`],
    ["PATCH", `/${id}`],
    ["GET", `/${id}/runs`],
    ["POST", `/${id}/resume`],
    ["POST", `/${id}/trigger`],
  ] as const)
    expect([404, 405]).toContain((await f.request(f.owner.headers, method, suffix)).status);
  const paused = await f.request(f.owner.headers, "POST", `/${id}/pause`);
  expect([paused.status, await paused.json()]).toEqual([200, { ok: true }]);
  expect((await f.listed(f.owner.headers))[0]?.status).toBe("paused");
  expect(await f.stored(id)).toEqual({ status: "paused", deleted: false });
  const deleted = await f.request(f.owner.headers, "DELETE", `/${id}`);
  expect([deleted.status, await deleted.json()]).toEqual([200, { ok: true }]);
  expect(await f.listed(f.owner.headers)).toEqual([]);
  expect(await f.stored(id)).toEqual({ status: "paused", deleted: true });
  for (const missing of [id, crypto.randomUUID(), "not-an-id"])
    expect((await f.request(f.owner.headers, "DELETE", `/${missing}`)).status).toBe(404);
}, 180_000);

test("nobody but its owner sees or stops an automation in a hidden chat", async () => {
  await ownerMayStopHiddenChatAutomations(true);
  const f = await hiddenChatAutomation();
  const { id } = await f.hide();
  const { "x-opengeni-external-actor": _person, ...organizationKey } = f.owner.headers;
  for (const [who, headers] of Object.entries({
    "the chat's owner": f.other.headers,
    "a workspace admin": f.admin.headers,
    "an organization key": organizationKey,
  })) {
    // They may use automations here, so it is this one they can't reach.
    expect([who, (await f.app.request(f.base, { headers })).status]).toEqual([who, 200]);
    expect([who, await f.listed(headers)]).toEqual([who, []]);
    for (const [method, suffix] of [
      ["POST", `/${id}/pause`],
      ["DELETE", `/${id}`],
    ] as const)
      expect([who, (await f.request(headers, method, suffix)).status]).toEqual([who, 404]);
  }
  expect(await f.stored(id)).toEqual({ status: "active", deleted: false });
  // It is still there for its owner.
  expect((await f.listed(f.owner.headers)).map((row) => row.id)).toEqual([id]);
}, 180_000);

test("until a later release turns it on, an automation in a hidden chat stays hidden from its owner", async () => {
  await ownerMayStopHiddenChatAutomations(false);
  const f = await hiddenChatAutomation();
  const { id } = await f.hide();
  expect(await f.listed(f.owner.headers)).toEqual([]);
  expect((await f.request(f.owner.headers, "POST", `/${id}/pause`)).status).toBe(404);
  expect((await f.request(f.owner.headers, "DELETE", `/${id}`)).status).toBe(404);
  expect(await f.stored(id)).toEqual({ status: "active", deleted: false });
}, 180_000);
