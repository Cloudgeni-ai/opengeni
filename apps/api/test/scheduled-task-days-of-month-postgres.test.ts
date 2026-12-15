import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AccessGrant } from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  createOrganizationApiKey,
  createScheduledTask,
  createSession,
  createWorkspace,
  getScheduledTask,
  listScheduledTasks,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp, type AppDependencies } from "../src/app";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

// No schedule runs on a day of the month yet. A daysOfMonth sent to the API
// used to be dropped, so a "monthly" automation ran every day with no error.
// Every way in (REST create and edit, the agent tools) now refuses it with a
// plain message and saves nothing (real PostgreSQL).

let shared: SharedTestDatabase;
let db: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("scheduled-task-days-of-month");
  if (!acquired) throw new Error("Scheduled task day-of-month tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
});

const REFUSAL = "Schedules can't run on days of the month yet";
const calendar = { type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 0 } as const;
const agentConfig = { prompt: "Send the monthly report", resources: [], tools: [], metadata: {} };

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
    await shared.admin`insert into managed_accounts (name) values ('Day of month') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Day of month" });
  const personal = await createWorkspace(db.db, { accountId, name: "Personal" });
  const subjectId = `subject-${crypto.randomUUID()}`;
  await shared.admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
    values (${accountId}, ${subjectId}, 'active', ${personal.id})`;
  await shared.admin`insert into workspace_memberships (account_id, workspace_id, subject_id)
    values (${accountId}, ${workspace.id}, ${subjectId})`;
  const token = crypto.randomUUID();
  await createOrganizationApiKey(db.db, {
    accountId,
    name: "Service fixture",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: ["workspace:admin", "scheduled_tasks:manage", "scheduled_tasks:run"],
  });
  const synced: unknown[] = [];
  const bus = new MemoryEventBus();
  const settings = testSettings({ productAccessMode: "configured", sandboxBackend: "none" });
  const app = createApp({
    db: db.db,
    bus,
    settings,
    workflowClient: workflowClient(synced),
    managedAuth: null,
  } as unknown as AppDependencies);
  const root = `/v1/workspaces/${workspace.id}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(`${root}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, json: (text ? JSON.parse(text) : {}) as Json };
  };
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
        firstPartyMcpTools: ["scheduled_tasks_create", "scheduled_tasks_update"],
      },
    };
    const server = buildOpenGeniMcpServer(deps, grant);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "days-of-month-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      client,
      close: async () => await Promise.all([client.close(), server.close()]),
    };
  };
  const existingTask = async () =>
    await createScheduledTask(db.db, {
      accountId,
      workspaceId: workspace.id,
      name: "Weekly report",
      status: "paused",
      schedule: { ...calendar, daysOfWeek: ["MONDAY"] },
      temporalScheduleId: crypto.randomUUID(),
      runMode: "new_session_per_run",
      overlapPolicy: "buffer_one",
      agentConfig,
      createdBy: { kind: "subject", subjectId },
      metadata: {},
    });
  const storedTasks = async () => await listScheduledTasks(db.db, workspace.id);
  return { workspace, session, call, tools, existingTask, storedTasks, synced };
}

function refusedAt(json: Json, field: string) {
  const error = json.error as Json;
  expect(error.code).toBe("validation_failed");
  expect(error.message).toContain(REFUSAL);
  expect(error.details.issues).toEqual([
    {
      path: `schedule.${field}`,
      message: `${REFUSAL}, so ${field} can't be saved. Use daysOfWeek for a weekly schedule, or an interval.`,
    },
  ]);
}

function toolText(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  return content.map((item) => item.text ?? "").join("\n");
}

test("REST create refuses a day of the month instead of scheduling it daily", async () => {
  const f = await fixture();
  const agentTask = await f.call("POST", "/scheduled-tasks", {
    name: "Monthly report",
    schedule: { ...calendar, daysOfMonth: [1] },
    runMode: "new_session_per_run",
    agentConfig,
  });
  expect(agentTask.status, JSON.stringify(agentTask.json)).toBe(400);
  refusedAt(agentTask.json, "daysOfMonth");

  // The existing-chat kind of create, and Temporal's own field name.
  const chatTask = await f.call("POST", "/scheduled-tasks", {
    name: "Monthly nudge",
    schedule: { ...calendar, dayOfMonth: 15 },
    prompt: "Check the invoices",
    targetSessionId: f.session.id,
  });
  expect(chatTask.status, JSON.stringify(chatTask.json)).toBe(400);
  refusedAt(chatTask.json, "dayOfMonth");

  expect(await f.storedTasks()).toEqual([]);
  expect(f.synced).toEqual([]);
});

test("REST create keeps accepting no day restriction, saved without the field", async () => {
  const f = await fixture();
  for (const daysOfMonth of [[], null]) {
    const created = await f.call("POST", "/scheduled-tasks", {
      name: "Daily report",
      schedule: { ...calendar, daysOfMonth },
      runMode: "new_session_per_run",
      agentConfig,
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(created.json.schedule).toEqual(calendar);
    const stored = await getScheduledTask(db.db, f.workspace.id, created.json.id);
    expect(stored!.schedule).toEqual(calendar);
  }
});

test("REST edit refuses a day of the month and leaves the schedule as it was", async () => {
  const f = await fixture();
  const task = await f.existingTask();
  const edited = await f.call("PATCH", `/scheduled-tasks/${task.id}`, {
    expectedExecutionDigest: task.executionDigest,
    schedule: { ...calendar, daysOfMonth: [1] },
  });
  expect(edited.status, JSON.stringify(edited.json)).toBe(400);
  refusedAt(edited.json, "daysOfMonth");
  const stored = await getScheduledTask(db.db, f.workspace.id, task.id);
  expect(stored!.schedule).toEqual({ ...calendar, daysOfWeek: ["MONDAY"] });
  expect(stored!.executionDigest).toBe(task.executionDigest);
  expect(f.synced).toEqual([]);
});

test("agent tools refuse a day of the month in plain words and save nothing", async () => {
  const f = await fixture();
  const task = await f.existingTask();
  const connected = await f.tools();
  try {
    // The published tool schema is unchanged: it never offered the field.
    const listed = await connected.client.listTools();
    for (const name of ["scheduled_tasks_create", "scheduled_tasks_update"]) {
      const tool = listed.tools.find((candidate) => candidate.name === name);
      expect(tool, name).toBeDefined();
      expect(JSON.stringify(tool!.inputSchema)).not.toContain("ofMonth");
    }

    const created = await connected.client.callTool({
      name: "scheduled_tasks_create",
      arguments: {
        name: "Monthly nudge",
        schedule: { ...calendar, daysOfMonth: [1] },
        prompt: "Check the invoices",
      },
    });
    expect(created.isError).toBe(true);
    expect(toolText(created)).toContain(`${REFUSAL}, so daysOfMonth can't be saved`);

    const updated = await connected.client.callTool({
      name: "scheduled_tasks_update",
      arguments: { id: task.id, schedule: { ...calendar, daysOfMonth: [1] } },
    });
    expect(updated.isError).toBe(true);
    expect(toolText(updated)).toContain(`${REFUSAL}, so daysOfMonth can't be saved`);
  } finally {
    await connected.close();
  }
  const stored = await f.storedTasks();
  expect(stored.map((saved) => saved.id)).toEqual([task.id]);
  expect(stored[0]!.schedule).toEqual({ ...calendar, daysOfWeek: ["MONDAY"] });
  expect(f.synced).toEqual([]);
});
