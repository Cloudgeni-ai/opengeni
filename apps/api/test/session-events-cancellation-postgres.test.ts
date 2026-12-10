import { expect, test } from "bun:test";
import { SESSION_EVENT_STEP_TYPES, signDelegatedAccessToken } from "@opengeni/contracts";
import { bootstrapWorkspace, createDb, createSession } from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createApp } from "../src/app";

test("a disconnected history page cancels its PostgreSQL read", async () => {
  const shared = await acquireSharedTestDatabase("session-events-cancellation");
  if (!shared) throw new Error("History page cancellation requires real PostgreSQL");
  const client = createDb(shared.appUrl);
  try {
    const identity = crypto.randomUUID();
    const subjectId = `user:session-events-cancellation-${identity}`;
    const delegationSecret = "session-events-cancellation-fixture-only";
    const { workspaceGrants } = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: identity,
      accountName: "History page cancellation",
      workspaceExternalSource: "test",
      workspaceExternalId: identity,
      workspaceName: "History page cancellation",
      subjectId,
    });
    const { workspaceId, accountId } = workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId,
      workspaceId,
      initialMessage: "",
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      resources: [],
      metadata: {},
    });
    await shared.admin`
      insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
      values (${accountId}, ${workspaceId}, ${session.id}, 1, 'user.message', '{"text":"question"}')`;
    const token = await signDelegatedAccessToken(delegationSecret, {
      accountId,
      workspaceId,
      subjectId,
      principalKind: "human_session",
      permissions: ["sessions:read", "workspace:read"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const app = createApp({
      db: client.db,
      settings: testSettings({ productAccessMode: "managed", delegationSecret }),
      bus: new MemoryEventBus(),
      managedAuth: null,
      objectStorage: null,
      githubStateSecret: delegationSecret,
    } as Parameters<typeof createApp>[0]);
    const query = new URLSearchParams({
      before: "1000",
      limit: "255",
      compact: "1",
      payloadMode: "full",
      excludeTypes: SESSION_EVENT_STEP_TYPES.join(","),
      presentedToolCalls: "include",
    });
    const path = `/v1/workspaces/${workspaceId}/sessions/${session.id}/events?${query}`;
    const headers = { authorization: `Bearer ${token}` };

    // Hold an exclusive lock on the session's events so the page read blocks
    // inside PostgreSQL, the way a long scan keeps it busy.
    const controller = new AbortController();
    let read: Promise<Response> | undefined;
    const lock = await shared.admin.reserve();
    try {
      await lock`begin`;
      await lock`lock table session_events in access exclusive mode`;
      const [holder] = await lock<{ pid: number }[]>`select pg_backend_pid() as pid`;
      read = Promise.resolve(app.request(path, { headers, signal: controller.signal }));
      const waiting = async () => {
        const [row] = await shared.admin<{ waiting: boolean }[]>`
          select exists (select 1 from pg_stat_activity a
            where a.datname = current_database()
              and ${holder!.pid} = any(pg_blocking_pids(a.pid))) as waiting`;
        return row?.waiting === true;
      };
      const deadline = Date.now() + 5_000;
      while (!(await waiting())) {
        if (Date.now() >= deadline) throw new Error("The page read did not reach PostgreSQL");
        await Bun.sleep(10);
      }

      controller.abort();
      // The lock is still held: the server can only answer by cancelling the
      // PostgreSQL statement.
      const timedOut = Bun.sleep(2_000).then(() => {
        throw new Error("The page read kept running after the caller disconnected");
      });
      const response = await Promise.race([read, timedOut]);
      expect(response.status).toBe(499);
      expect(await response.text()).toBe("");
      expect(await waiting()).toBe(false);
    } finally {
      await lock`rollback`;
      lock.release();
      await read?.catch(() => {});
    }

    const next = await app.request(path, { headers });
    expect(next.status).toBe(200);
    expect((await next.json()).map((event: { sequence: number }) => event.sequence)).toEqual([1]);
  } finally {
    await client.close();
    await shared.release();
  }
}, 60_000);
