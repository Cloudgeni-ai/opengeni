import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AccessGrant } from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  createSession,
  createWorkspace,
  listScheduledTasks,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

// A schedule with no run left is saved, but the scheduler never starts it.
// The agent tools used to answer like for any other schedule; they now say so
// (real PostgreSQL). Nothing is refused.

let shared: SharedTestDatabase;
let db: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("scheduled-task-passed");
  if (!acquired) throw new Error("Passed schedule tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
});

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
    await shared.admin`insert into managed_accounts (name) values ('Passed schedule') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Passed schedule" });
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
          "scheduled_tasks_pause",
          "scheduled_tasks_resume",
        ],
      },
    };
    const server = buildOpenGeniMcpServer(deps, grant);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "passed-schedule-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      client,
      close: async () => await Promise.all([client.close(), server.close()]),
    };
  };
  return { tools, storedTasks: async () => await listScheduledTasks(db.db, workspace.id) };
}

function toolText(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  return content.map((item) => item.text ?? "").join("\n");
}

const PASSED = "This schedule has no run left";
const past = new Date(Date.now() - 3_600_000).toISOString();
const future = new Date(Date.now() + 86_400_000).toISOString();

test("the agent tools say when a schedule has no run left, and still save it", async () => {
  const f = await fixture();
  const connected = await f.tools();
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await connected.client.callTool({ name, arguments: args });
    const text = toolText(result);
    expect(result.isError, `${name}: ${text}`).toBeFalsy();
    return text;
  };
  const create = async (name: string, schedule: Record<string, unknown>) => {
    const text = await call("scheduled_tasks_create", { name, schedule, prompt: "Check" });
    const saved = (await f.storedTasks()).find((task) => task.name === name);
    expect(saved, text).toBeDefined();
    return { text, id: saved!.id };
  };
  try {
    const passed = await create("Passed once", { type: "once", runAt: past, timeZone: "UTC" });
    expect(passed.text).toContain(PASSED);
    const ended = await create("Ended interval", {
      type: "interval",
      everySeconds: 600,
      startAt: new Date(Date.now() - 7_200_000).toISOString(),
      endAt: past,
    });
    expect(ended.text).toContain(PASSED);
    const upcoming = await create("Upcoming", { type: "once", runAt: future, timeZone: "UTC" });
    expect(upcoming.text).not.toContain(PASSED);
    const repeating = await create("Repeating", { type: "interval", everySeconds: 600 });
    expect(repeating.text).not.toContain(PASSED);

    // The schedulers count whole seconds: a run in the second its interval ends
    // still happens, although its start's milliseconds put it past that end.
    const nextMinute = Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000;
    const wholeSeconds = await create("Whole seconds", {
      type: "interval",
      everySeconds: 86_400,
      startAt: new Date(nextMinute - 86_400_000 + 900).toISOString(),
      endAt: new Date(nextMinute + 100).toISOString(),
    });
    expect(wholeSeconds.text).not.toContain(PASSED);
    // Not passed yet, but it ends before its next run.
    const tooShort = await create("Ends first", {
      type: "interval",
      everySeconds: 86_400,
      startAt: new Date(nextMinute - 7_200_000).toISOString(),
      endAt: new Date(nextMinute).toISOString(),
    });
    expect(tooShort.text).toContain(PASSED);
    // No scheduler starts anything after the year 2100.
    const tooLate = await create("After 2100", {
      type: "once",
      runAt: "2150-01-01T00:00:00.000Z",
      timeZone: "UTC",
    });
    expect(tooLate.text).toContain(PASSED);

    // An edit that leaves the schedule alone doesn't repeat it.
    expect(await call("scheduled_tasks_update", { id: passed.id, name: "Renamed" })).not.toContain(
      PASSED,
    );
    expect(
      await call("scheduled_tasks_update", {
        id: upcoming.id,
        schedule: { type: "once", runAt: past, timeZone: "UTC" },
      }),
    ).toContain(PASSED);

    // Paused, it isn't meant to run; switched back on, it won't.
    expect(await call("scheduled_tasks_pause", { id: ended.id })).not.toContain(PASSED);
    expect(await call("scheduled_tasks_resume", { id: ended.id })).toContain(PASSED);
    await call("scheduled_tasks_pause", { id: repeating.id });
    expect(await call("scheduled_tasks_resume", { id: repeating.id })).not.toContain(PASSED);
  } finally {
    await connected.close();
  }
  expect(await f.storedTasks()).toHaveLength(7);
}, 120_000);
