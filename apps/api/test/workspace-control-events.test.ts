import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createDb,
  createEnrollment,
  createSandbox,
  createSession,
  listWorkspaceControlEvents,
  mutateSessionControlInTransaction,
  withWorkspaceRls,
  type DbClient,
} from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { registerWorkspaceRoutes } from "../src/routes/workspaces";

const SECRET = "workspace-control-events-test-secret";
let shared: SharedTestDatabase;
let client: DbClient;
let app: Hono;
let bus: MemoryEventBus;
let grant: Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];
let postCommitTasks: Array<() => Promise<void>> = [];

beforeAll(async () => {
  const explicitDatabaseUrl = process.env.OPENGENI_WORKSPACE_CONTROL_TEST_DATABASE_URL;
  if (explicitDatabaseUrl) {
    await migrate(explicitDatabaseUrl);
    shared = {
      admin: null as never,
      adminUrl: explicitDatabaseUrl,
      appUrl: explicitDatabaseUrl,
      release: async () => {},
    };
  } else {
    const acquired = await acquireSharedTestDatabase("workspace-control-events");
    if (!acquired) throw new Error("PostgreSQL test database unavailable");
    shared = acquired;
  }
  client = createDb(shared.appUrl);
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `workspace-control-${crypto.randomUUID()}`,
    accountName: "Workspace control events",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-control-${crypto.randomUUID()}`,
    workspaceName: "Workspace control events",
    subjectId: "workspace-controller",
  });
  grant = access.workspaceGrants[0]!;
  bus = new MemoryEventBus();
  const noop = async () => undefined;
  const deps = {
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret: SECRET,
      sandboxOwnershipEnabled: true,
      sandboxSelfhostedEnabled: true,
    }),
    db: client.db,
    bus,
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
    githubStateSecret: "test",
    objectStorage: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
    schedulePromptPostCommit: (task: () => Promise<void>) => {
      postCommitTasks.push(task);
    },
  } as unknown as ApiRouteDeps;
  app = new Hono();
  registerWorkspaceRoutes(app, deps);
}, 180_000);

afterAll(async () => {
  await flushPostCommitTasks();
  await client?.close();
  await shared?.release();
}, 60_000);

async function flushPostCommitTasks(): Promise<void> {
  const tasks = postCommitTasks;
  postCommitTasks = [];
  await Promise.all(tasks.map(async (task) => await task()));
}

async function authorization(subjectId = grant.subjectId): Promise<string> {
  return `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId,
    permissions: ["workspace:read", "workspace:admin"],
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}`;
}

describe("workspace control event API", () => {
  test("workspace default accepts a shared machine and rejects an unavailable replacement", async () => {
    const enrollment = await createEnrollment(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      pubkey: `ed25519:${crypto.randomUUID()}`,
      exposure: "whole-machine",
      os: "linux",
      arch: "x86_64",
      hasDisplay: false,
      allowScreenControl: false,
    });
    const machine = await createSandbox(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      kind: "selfhosted",
      name: "Workspace machine",
      enrollmentId: enrollment.id,
    });
    const auth = await authorization();
    const patch = (target: unknown) =>
      app.request(`http://x/v1/workspaces/${grant.workspaceId}/settings`, {
        method: "PATCH",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ defaultExecutionTarget: target }),
      });
    const target = { kind: "machine", targetSandboxId: machine.id };
    const saved = await patch(target);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ settings: { defaultExecutionTarget: target } });
    expect((await patch({ kind: "machine", targetSandboxId: crypto.randomUUID() })).status).toBe(
      422,
    );
    expect((await patch({ kind: "machine", targetSandboxId: "not-an-id" })).status).toBe(400);
    const cleared = await patch(null);
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ settings: { defaultExecutionTarget: null } });
  });

  test("tool defaults save and reset independently without losing concurrent changes", async () => {
    const auth = await authorization();
    const patch = async (body: unknown) => {
      const response = await app.request(`http://x/v1/workspaces/${grant.workspaceId}/settings`, {
        method: "PATCH",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as {
        settings: { sessionToolDefaults: Record<string, unknown> };
      };
    };
    const plugins = await patch({ sessionToolDefaults: { mcpServerIds: ["files"] } });
    expect(plugins.settings.sessionToolDefaults).toEqual({ mcpServerIds: ["files"] });
    await Promise.all([
      patch({ sessionToolDefaults: { firstPartyMcpTools: ["command_read"] } }),
      patch({ sessionToolDefaults: { mcpServerIds: ["docs"] } }),
    ]);
    const both = await patch({ sessionToolDefaults: {} });
    expect(both.settings.sessionToolDefaults).toEqual({
      mcpServerIds: ["docs"],
      firstPartyMcpTools: ["command_read"],
    });
    const reset = await patch({ sessionToolDefaults: { firstPartyMcpTools: null } });
    expect(reset.settings.sessionToolDefaults).toEqual({ mcpServerIds: ["docs"] });
    const none = await patch({ sessionToolDefaults: { firstPartyMcpTools: [] } });
    expect(none.settings.sessionToolDefaults.firstPartyMcpTools).toEqual([]);
    const clear = await patch({
      sessionToolDefaults: { firstPartyMcpTools: null, mcpServerIds: null },
    });
    expect(clear.settings.sessionToolDefaults).toEqual({});
  });

  test("tool reset requires workspace settings authority", async () => {
    const token = await signDelegatedAccessToken(SECRET, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      permissions: ["workspace:read"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const response = await app.request(`http://x/v1/workspaces/${grant.workspaceId}/settings`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionToolDefaults: { firstPartyMcpTools: null } }),
    });
    expect(response.status).toBe(403);
  });
  test("workspace admin can disable agent structured human input through settings", async () => {
    const auth = await authorization();
    const changed = await app.request(`http://x/v1/workspaces/${grant.workspaceId}/settings`, {
      method: "PATCH",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ agentHumanInputEnabled: false }),
    });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({
      settings: { agentHumanInputEnabled: false },
    });

    const invalid = await app.request(`http://x/v1/workspaces/${grant.workspaceId}/settings`, {
      method: "PATCH",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ agentHumanInputEnabled: "false" }),
    });
    expect(invalid.status).toBe(400);
  });

  test("one committed control revision is durable, published once, and replayable", async () => {
    const auth = await authorization();
    const rejected = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/inference-control`,
      {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({
          action: "pause",
          reason: "x".repeat(8 * 1024 + 1),
          clientEventId: crypto.randomUUID(),
          expectedRevision: 0,
        }),
      },
    );
    expect(rejected.status).toBe(400);
    expect(bus.publishedWorkspaceControl).toHaveLength(0);

    const rejectedActor = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/inference-control`,
      {
        method: "POST",
        headers: {
          authorization: await authorization(`actor-${"x".repeat(1024)}`),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "pause",
          clientEventId: crypto.randomUUID(),
          expectedRevision: 0,
        }),
      },
    );
    expect(rejectedActor.status).toBe(400);
    expect(bus.publishedWorkspaceControl).toHaveLength(0);

    const changed = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/inference-control`,
      {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({
          action: "pause",
          clientEventId: crypto.randomUUID(),
          expectedRevision: 0,
        }),
      },
    );
    expect(changed.status).toBe(200);
    expect(postCommitTasks).toHaveLength(1);
    expect(bus.publishedWorkspaceControl).toHaveLength(0);
    await flushPostCommitTasks();
    expect(bus.publishedWorkspaceControl).toHaveLength(1);
    expect(bus.publishedWorkspaceControl[0]).toMatchObject({
      sequence: 1,
      revision: 1,
      scope: "workspace",
      action: "pause",
    });

    // Someone else changed the workspace meanwhile: a conflict, not a failure.
    const stale = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/inference-control`,
      {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({
          action: "resume",
          clientEventId: crypto.randomUUID(),
          expectedRevision: 0,
        }),
      },
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "CONTROL_CHANGED" });

    const replay = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/control-events?after=0&limit=10`,
      { headers: { authorization: auth } },
    );
    expect(replay.status).toBe(200);
    const replayBody = await replay.text();
    expect(JSON.parse(replayBody)).toEqual(bus.publishedWorkspaceControl);
    expect(replay.headers.get("X-OpenGeni-Page-Bytes")).toBe(
      String(new TextEncoder().encode(replayBody).byteLength),
    );
    expect(replay.headers.get("X-OpenGeni-Page-Truncated")).toBe("false");
    expect(replay.headers.get("X-OpenGeni-Next-After")).toBe("1");

    const streamed = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/control-events/stream?after=0`,
      { headers: { authorization: auth } },
    );
    expect(streamed.status).toBe(200);
    const reader = streamed.body!.getReader();
    const first = await reader.read();
    const text = new TextDecoder().decode(first.value);
    expect(text).toContain("event: workspace.control.changed");
    expect(text).toContain('"revision":1');
    await reader.cancel();

    bus.publishWorkspaceControl = async () => {
      throw new Error("live fanout unavailable");
    };
    const resumed = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/inference-control`,
      {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({
          action: "resume",
          clientEventId: crypto.randomUUID(),
          expectedRevision: 1,
        }),
      },
    );
    expect(resumed.status).toBe(200);
    await flushPostCommitTasks();
    const afterFailure = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/control-events?after=1&limit=10`,
      { headers: { authorization: auth } },
    );
    expect(await afterFailure.json()).toEqual([
      expect.objectContaining({ revision: 2, action: "resume" }),
    ]);

    const countBoundFirst = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/control-events?after=0&limit=1`,
      { headers: { authorization: auth } },
    );
    expect(await countBoundFirst.json()).toEqual([
      expect.objectContaining({ revision: 1, action: "pause" }),
    ]);
    expect(countBoundFirst.headers.get("X-OpenGeni-Page-Truncated")).toBe("true");
    expect(countBoundFirst.headers.get("X-OpenGeni-Next-After")).toBe("1");

    const countBoundSecond = await app.request(
      `http://x/v1/workspaces/${grant.workspaceId}/control-events?after=1&limit=1`,
      { headers: { authorization: auth } },
    );
    expect(await countBoundSecond.json()).toEqual([
      expect.objectContaining({ revision: 2, action: "resume" }),
    ]);
    expect(countBoundSecond.headers.get("X-OpenGeni-Page-Truncated")).toBe("false");
    expect(countBoundSecond.headers.get("X-OpenGeni-Next-After")).toBe("2");
  });
});

test("pause timers require workspace admin even for an authenticated workspace reader", async () => {
  const token = await signDelegatedAccessToken(SECRET, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    permissions: ["workspace:read"],
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const response = await app.request(`http://x/v1/workspaces/${grant.workspaceId}/pause-timer`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      action: "set",
      pauseInSeconds: 60,
      clientEventId: crypto.randomUUID(),
      expectedRevision: 0,
    }),
  });
  expect(response.status).toBe(403);
});

test("chat control events reach only readers who can see that chat, and never stall their cursor", async () => {
  const workspaceId = grant.workspaceId!;
  const before = await listWorkspaceControlEvents(client.db, workspaceId, 0, 1000);
  const after = before.at(-1)?.sequence ?? 0;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "control visibility",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await withWorkspaceRls(client.db, workspaceId, async (db) =>
    mutateSessionControlInTransaction(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      actor: { type: "human", subjectId: grant.subjectId },
      operationKey: crypto.randomUUID(),
      action: "pause",
      reason: "private reason",
    }),
  );
  const [sessionEvent] = await listWorkspaceControlEvents(client.db, workspaceId, after, 10);
  expect(sessionEvent).toMatchObject({ scope: "session", rootSessionId: session.id });

  const reader = `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: grant.accountId,
    workspaceId,
    subjectId: grant.subjectId,
    permissions: ["workspace:read"],
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}`;
  const hidden = await app.request(
    `http://x/v1/workspaces/${workspaceId}/control-events?after=${after}&limit=10`,
    { headers: { authorization: reader } },
  );
  expect(hidden.status).toBe(200);
  expect(await hidden.json()).toEqual([]);
  // The reader still moves past the event it cannot see.
  expect(hidden.headers.get("X-OpenGeni-Next-After")).toBe(String(sessionEvent!.sequence));

  const hiddenBatch = await app.request(
    `http://x/v1/workspaces/${workspaceId}/control-events/stream?after=${after}&transport=http1-bounded`,
    { headers: { authorization: reader } },
  );
  const hiddenBody = await hiddenBatch.text();
  expect(hiddenBody).not.toContain(session.id);
  expect(hiddenBody).not.toContain("private reason");
  expect(hiddenBody).toContain(
    `"type":"workspace.control.cursor","workspaceId":"${workspaceId}","sequence":${sessionEvent!.sequence}`,
  );

  const visible = await app.request(
    `http://x/v1/workspaces/${workspaceId}/control-events?after=${after}&limit=10`,
    { headers: { authorization: await authorization() } },
  );
  expect(await visible.json()).toEqual([
    expect.objectContaining({ scope: "session", rootSessionId: session.id, action: "pause" }),
  ]);
});
