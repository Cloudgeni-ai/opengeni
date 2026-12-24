import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AccessGrant } from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import { createDb, createSession, createWorkspace, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

// A one-time run, or an interval's end, that has already passed when it is
// saved never starts a run. The agent tools used to answer only that the
// automation was created and active; now they say so (real PostgreSQL).

let shared: SharedTestDatabase;
let db: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("scheduled-task-past-schedule");
  if (!acquired) throw new Error("Scheduled task past-schedule tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
});

type Json = Record<string, any>;

function workflowClient(synced: unknown[]): SessionWorkflowClient {
  const noop = async () => undefined;
  return {
    signalUserMessage: noop,
    wakeSessionWorkflow: noop,
    requestSessionWorkflowWakeDispatch: noop,
    signalApprovalDecision: noop,
    signalSessionControl: noop,
    syncScheduledTask: async (input: unknown) => {
      synced.push(input);
    },
    deleteScheduledTaskSchedule: noop,
    triggerScheduledTask: noop,
    startRigVerification: noop,
  } as unknown as SessionWorkflowClient;
}

async function fixture() {
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('Past schedule') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Past schedule" });
  const personal = await createWorkspace(db.db, { accountId, name: "Personal" });
  const subjectId = `subject-${crypto.randomUUID()}`;
  await shared.admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
    values (${accountId}, ${subjectId}, 'active', ${personal.id})`;
  await shared.admin`insert into workspace_memberships (account_id, workspace_id, subject_id)
    values (${accountId}, ${workspace.id}, ${subjectId})`;
  const synced: unknown[] = [];
  const bus = new MemoryEventBus();
  const settings = testSettings({ productAccessMode: "configured", sandboxBackend: "none" });
  const session = await createSession(db.db, {
    accountId,
    workspaceId: workspace.id,
    subjectId,
    initialMessage: "Work",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const deps = {
    settings,
    db: db.db,
    bus,
    workflowClient: workflowClient(synced),
    objectStorage: null,
    githubStateSecret: "test-state-secret",
    documentIndexer: { indexDocument: async () => undefined },
    getDocumentServices: () => {
      throw new Error("document services not used");
    },
    resumeBoxById: async () => {
      throw new Error("resumeBoxById not used");
    },
  } as unknown as ApiRouteDeps;
  const tools = async () => {
    const grant: AccessGrant = {
      accountId,
      workspaceId: workspace.id,
      subjectId,
      permissions: ["scheduled_tasks:manage", "sessions:control"],
      metadata: {
        sessionId: session.id,
        firstPartyMcpTools: [
          "scheduled_tasks_create",
          "scheduled_tasks_update",
          "scheduled_tasks_resume",
          "scheduled_tasks_pause",
        ],
      },
    };
    const server = buildOpenGeniMcpServer(deps, grant);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "past-schedule-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      client,
      close: async () => await Promise.all([client.close(), server.close()]),
    };
  };
  return { tools };
}

async function call(client: Client, name: string, args: Json): Promise<Json> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text?: string }>).map((item) => item.text ?? "").join("");
  expect(result.isError, text).toBeFalsy();
  return JSON.parse(text) as Json;
}

const PAST = "2020-01-01T09:00:00Z";
const FUTURE = "2099-01-01T09:00:00Z";
const once = (runAt: string) => ({ type: "once", runAt, timeZone: "UTC" });
const passed = (time: string) => expect.stringContaining(`${time} had already passed`);

test("creating a schedule whose last run has passed says it starts no run", async () => {
  const connected = await (await fixture()).tools();
  const create = async (schedule: Json, status?: string) =>
    await call(connected.client, "scheduled_tasks_create", {
      name: "Reminder",
      schedule,
      prompt: "Check the invoices",
      ...(status ? { status } : {}),
    });
  try {
    expect((await create(once(PAST))).warnings).toEqual([passed(PAST)]);
    const interval = { type: "interval", everySeconds: 3600 };
    expect((await create({ ...interval, endAt: PAST })).warnings).toEqual([passed(PAST)]);

    for (const schedule of [once(FUTURE), { ...interval, endAt: FUTURE }, interval]) {
      expect((await create(schedule)).warnings ?? []).toEqual([]);
    }
    // A paused one runs nothing yet anyway; resuming it is when it matters.
    expect((await create(once(PAST), "paused")).warnings ?? []).toEqual([]);
  } finally {
    await connected.close();
  }
});

test("editing or resuming a schedule whose run has passed says it starts no run", async () => {
  const connected = await (await fixture()).tools();
  const run = async (name: string, args: Json) => await call(connected.client, name, args);
  try {
    const created = await run("scheduled_tasks_create", {
      name: "Reminder",
      schedule: once(FUTURE),
      prompt: "Check the invoices",
    });
    const id = created.resource.id as string;
    const update = async (args: Json) => await run("scheduled_tasks_update", { id, ...args });

    expect((await update({ schedule: once(PAST) })).warnings).toEqual([passed(PAST)]);
    // An edit that isn't about when it runs doesn't repeat it.
    expect((await update({ name: "Renamed" })).warnings ?? []).toEqual([]);

    await run("scheduled_tasks_pause", { id });
    expect((await run("scheduled_tasks_resume", { id })).warnings).toEqual([passed(PAST)]);

    expect((await update({ schedule: once(FUTURE) })).warnings ?? []).toEqual([]);
    await run("scheduled_tasks_pause", { id });
    expect((await run("scheduled_tasks_resume", { id })).warnings ?? []).toEqual([]);
  } finally {
    await connected.close();
  }
});
