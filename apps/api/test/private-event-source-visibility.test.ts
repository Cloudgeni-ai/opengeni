import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgentSetupChoice } from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  createOrganizationApiKey,
  createSession,
  createWorkspace,
  ensureExternalIdentity,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp, type AppDependencies } from "../src/app";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import { agentSetupTriggerRequest } from "../src/routes/agents";

// An automation that listens to something only its owner sees (their mailbox,
// their direct messages) is Only me unless they say otherwise, whichever way it
// is made. The rule reads the source's own visibility, so a webhook made
// private or shared stands for every kind here.

let shared: SharedTestDatabase;
let db: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("private-event-source-visibility");
  if (!acquired) throw new Error("These tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
});

const noop = async () => undefined;
const permissions = [
  "workspace:read",
  "sessions:read",
  "sessions:create",
  "sessions:control",
  "scheduled_tasks:run",
  "scheduled_tasks:manage",
];
const REFUSAL =
  'Only its owner can see "Mine", so an automation that listens to it is Only me, and they can\'t have Only me automations in this workspace. If they agree to share the automation and its chats with everyone in the workspace, send visibility "workspace".';
const agentConfig = {
  prompt: "Say what arrived",
  resources: [],
  tools: [],
  metadata: {},
  sandboxBackend: "none",
};

async function fixture(options: { onlyMe: boolean } = { onlyMe: true }) {
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('Private source fixture') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Team workspace" });
  const token = crypto.randomUUID();
  await createOrganizationApiKey(db.db, {
    accountId,
    name: "Service fixture",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: [...permissions, "workspace:admin", "members:manage", "account:admin"] as never,
  });
  await shared.admin`insert into session_tenancy_activations (account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'private-event-source-visibility-test')`;
  await shared.admin`insert into organization_private_session_settings (account_id, enabled, version, updated_by_membership_id)
    values (${accountId}, ${options.onlyMe}, 1, null)
    on conflict (account_id) do update set enabled = excluded.enabled`;
  const dependencies = {
    db: db.db,
    bus: new MemoryEventBus(),
    settings: testSettings({
      productAccessMode: "configured",
      sandboxBackend: "none",
      publicBaseUrl: "https://opengeni.example",
      environmentsEncryptionKey: randomBytes(32).toString("base64"),
      eventTriggersEnabled: true,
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
  } as unknown as AppDependencies;
  const app = createApp(dependencies);
  const service = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const person = async () => {
    const source = "example:instance";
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
  const owner = await person();
  const other = await person();
  const base = `/v1/workspaces/${workspace.id}`;
  const request = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = owner.headers,
  ) => {
    const response = await app.request(`${base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text ? JSON.parse(text) : null) as Record<string, any>,
    };
  };
  const source = async (name: string, visibility?: "workspace") => {
    const made = await request("POST", "/event-sources", {
      kind: "webhook",
      adapter: "standard",
      name,
      ...(visibility ? { visibility } : {}),
    });
    expect(made.status).toBe(201);
    expect(made.body.source.visibility).toBe(visibility ?? "private");
    return made.body.source.id as string;
  };
  const mine = await source("Mine");
  const ours = await source("Ours", "workspace");
  const on = (...sourceIds: string[]) => ({
    triggers: sourceIds.map((sourceId) => ({ sourceId, eventTypes: ["order.created"] })),
  });
  const create = async (body: Record<string, unknown>, headers?: Record<string, string>) =>
    await request(
      "POST",
      "/scheduled-tasks",
      { name: "New orders", schedule: { type: "manual" }, agentConfig, ...body },
      headers,
    );
  const edit = async (id: string, body: Record<string, unknown>) =>
    await request("PATCH", `/scheduled-tasks/${id}`, body);
  const stored = async () =>
    (await shared.admin`select id, name, visibility, reusable_session_id from scheduled_tasks
      where workspace_id = ${workspace.id} order by created_at`) as unknown as Array<
      Record<string, any>
    >;
  /** What another member of the workspace gets for it. */
  const seenByOther = async (id: string) =>
    (await request("GET", `/scheduled-tasks/${id}`, undefined, other.headers)).status;
  /** The first-party tools, as the owner's agent calls them. */
  const call = async (name: string, args: Record<string, unknown>) => {
    const server = buildOpenGeniMcpServer(dependencies as unknown as ApiRouteDeps, {
      accountId,
      workspaceId: workspace.id,
      subjectId: owner.subjectId,
      permissions: ["scheduled_tasks:manage", "scheduled_tasks:run"],
      metadata: {},
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "private-source-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const result = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text?: string }>;
      };
      const text = result.content.map((item) => item.text ?? "").join("\n");
      return result.isError
        ? ({ error: text } as Record<string, any>)
        : (JSON.parse(text) as Record<string, any>);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  };
  const toolCreate = async (body: Record<string, unknown>) =>
    await call("scheduled_tasks_create", {
      name: "New orders",
      runMode: "new_session_per_run",
      agentConfig: { prompt: "Say what arrived", resources: [], metadata: {} },
      ...body,
    });
  return {
    accountId,
    workspaceId: workspace.id,
    service,
    owner,
    mine,
    ours,
    on,
    request,
    create,
    edit,
    stored,
    seenByOther,
    call,
    toolCreate,
  };
}

describe("a new automation", () => {
  test("through the API is Only me on a private source, and shared on a shared one", async () => {
    const f = await fixture();
    const created = await f.create({ events: f.on(f.mine) });
    expect(created.status).toBe(201);
    expect(created.body.visibility).toBe("private");
    expect(await f.seenByOther(created.body.id)).toBe(404);

    const both = await f.create({ events: f.on(f.ours, f.mine) });
    expect(both.body.visibility).toBe("private");

    const team = await f.create({ events: f.on(f.ours) });
    expect(team.body.visibility).toBe("workspace");
    expect(await f.seenByOther(team.body.id)).toBe(200);

    const scheduled = await f.create({ schedule: { type: "interval", everySeconds: 3600 } });
    expect(scheduled.body.visibility).toBe("workspace");

    const chosen = await f.create({ events: f.on(f.mine), visibility: "workspace" });
    expect(chosen.status).toBe(201);
    expect(chosen.body.visibility).toBe("workspace");
    expect(await f.seenByOther(chosen.body.id)).toBe(200);
  });

  test("through the scheduling tool is the same, and the agent is told when it is Only me", async () => {
    const f = await fixture();
    const created = await f.toolCreate({ events: f.on(f.mine) });
    expect(created).toMatchObject({ outcome: "created", facts: { visibility: "private" } });
    expect(await f.seenByOther(created.resource.id)).toBe(404);
    expect(await f.call("scheduled_tasks_get", { id: created.resource.id })).toMatchObject({
      visibility: "private",
    });

    const team = await f.toolCreate({ events: f.on(f.ours) });
    expect(team.outcome).toBe("created");
    expect(team.facts?.visibility).toBeUndefined();
    expect(await f.seenByOther(team.resource.id)).toBe(200);
    expect(await f.call("scheduled_tasks_get", { id: team.resource.id })).not.toHaveProperty(
      "visibility",
    );

    const chosen = await f.toolCreate({ events: f.on(f.mine), visibility: "workspace" });
    expect(chosen.facts?.visibility).toBeUndefined();
    expect((await f.stored()).map((row) => row.visibility)).toEqual([
      "user_private",
      "workspace_shared",
      "workspace_shared",
    ]);
  });

  test("is refused, never shared, where Only me is turned off", async () => {
    const f = await fixture({ onlyMe: false });
    const refused = await f.create({ events: f.on(f.mine) });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({
      message: REFUSAL,
      retryable: false,
      details: { code: "private_event_source_needs_audience" },
    });
    expect((await f.toolCreate({ events: f.on(f.mine) })).error).toContain(REFUSAL);
    expect(await f.stored()).toEqual([]);

    // Doing what the message says works, and a shared source asks nothing.
    const agreed = await f.create({ events: f.on(f.mine), visibility: "workspace" });
    expect(agreed.body.visibility).toBe("workspace");
    expect((await f.create({ events: f.on(f.ours) })).body.visibility).toBe("workspace");
  });

  test("without a person behind it can't use a private source, shared or not", async () => {
    const f = await fixture();
    for (const visibility of [undefined, "workspace"] as const) {
      const refused = await f.create(
        { events: f.on(f.mine), ...(visibility ? { visibility } : {}) },
        f.service,
      );
      expect(refused.status).toBe(422);
      expect(refused.body.error.message).toBe(
        "Trigger 1: a schedule that runs as the workspace can only use workspace event sources, not one only its owner sees",
      );
    }
    expect(await f.stored()).toEqual([]);
    expect((await f.create({ events: f.on(f.ours) }, f.service)).body.visibility).toBe("workspace");
  });

  test("from a ready-made agent's setup leaves who can see it to the rule", () => {
    const request = (agent: "private" | "workspace", trigger: Record<string, unknown>) =>
      agentSetupTriggerRequest(trigger, {
        agent: { id: crypto.randomUUID(), visibility: agent },
        sessionId: crypto.randomUUID(),
        choice: {} as AgentSetupChoice,
      });
    expect(request("workspace", {})).not.toHaveProperty("visibility");
    expect(request("workspace", { visibility: "workspace" }).visibility).toBe("workspace");
    expect(request("private", { visibility: "workspace" }).visibility).toBe("private");
  });
});

describe("an edit", () => {
  test("that starts listening to a private source makes a shared automation Only me", async () => {
    const f = await fixture();
    const { body: task } = await f.create({ events: f.on(f.ours) });
    const moved = await f.edit(task.id, { events: f.on(f.mine) });
    expect(moved.status).toBe(200);
    expect(moved.body.visibility).toBe("private");
    expect(await f.seenByOther(task.id)).toBe(404);
    // Moving it back doesn't share it again by itself.
    expect((await f.edit(task.id, { events: f.on(f.ours) })).body.visibility).toBe("private");

    const byTool = await f.toolCreate({ events: f.on(f.ours) });
    expect(
      await f.call("scheduled_tasks_update", {
        id: byTool.resource.id,
        events: f.on(f.ours, f.mine),
      }),
    ).toMatchObject({ outcome: "updated", facts: { visibility: "private" } });
    expect(await f.seenByOther(byTool.resource.id)).toBe(404);
  });

  test("that says workspace shares it, and later edits keep what was chosen", async () => {
    const f = await fixture();
    const { body: task } = await f.create({ events: f.on(f.ours) });
    const agreed = await f.edit(task.id, { events: f.on(f.mine), visibility: "workspace" });
    expect(agreed.body.visibility).toBe("workspace");
    // It already listens to that source, so neither a rename nor new
    // conditions on it change who can see it.
    expect((await f.edit(task.id, { name: "Orders" })).body.visibility).toBe("workspace");
    const narrowed = {
      triggers: [{ sourceId: f.mine, eventTypes: ["order.created", "order.paid"] }],
    };
    expect((await f.edit(task.id, { events: narrowed })).body.visibility).toBe("workspace");
  });

  test("is refused and changes nothing where Only me is turned off", async () => {
    const f = await fixture({ onlyMe: false });
    const { body: task } = await f.create({ events: f.on(f.ours) });
    const refused = await f.edit(task.id, { name: "Renamed", events: f.on(f.mine) });
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).toBe(REFUSAL);
    const tool = await f.call("scheduled_tasks_update", { id: task.id, events: f.on(f.mine) });
    expect(tool.error).toContain("private_event_source_needs_audience");
    const { body: after } = await f.request("GET", `/scheduled-tasks/${task.id}`);
    expect(after).toMatchObject({ name: "New orders", visibility: "workspace" });
    expect(after.events.triggers.map((trigger: any) => trigger.sourceId)).toEqual([f.ours]);
  });

  test("that turns it Only me leaves the chat it shared with the workspace", async () => {
    const f = await fixture();
    const reusable = async () => {
      const { body: task } = await f.create({
        events: f.on(f.ours),
        runMode: "reusable_session",
      });
      const chat = await createSession(db.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        initialMessage: "Earlier orders",
        resources: [],
        metadata: {},
        createdBy: { kind: "subject", subjectId: f.owner.subjectId },
        subjectId: f.owner.subjectId,
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      await shared.admin`update scheduled_tasks set reusable_session_id = ${chat.id} where id = ${task.id}`;
      return { id: task.id as string, chatId: chat.id };
    };
    const moved = await reusable();
    const result = await f.edit(moved.id, { events: f.on(f.mine) });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ visibility: "private", reusableSessionId: null });

    const kept = await reusable();
    expect(
      (await f.edit(kept.id, { events: f.on(f.mine), visibility: "workspace" })).body,
    ).toMatchObject({ visibility: "workspace", reusableSessionId: kept.chatId });
  });

  test("by an agent that only changes who can see it is saved", async () => {
    const f = await fixture();
    const created = await f.toolCreate({ events: f.on(f.mine) });
    const id = created.resource.id as string;
    expect(await f.call("scheduled_tasks_update", { id, visibility: "workspace" })).toMatchObject({
      outcome: "updated",
      changed: true,
    });
    expect(await f.seenByOther(id)).toBe(200);
    expect(await f.call("scheduled_tasks_update", { id, visibility: "private" })).toMatchObject({
      outcome: "updated",
      facts: { visibility: "private" },
    });
    expect(await f.seenByOther(id)).toBe(404);
  });
});
