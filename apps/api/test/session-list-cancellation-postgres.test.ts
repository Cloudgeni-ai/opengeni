import { expect, test } from "bun:test";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import { bootstrapWorkspace, createDb, createSession } from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createApp } from "../src/app";

test("a disconnected session search cancels its blocked PostgreSQL read", async () => {
  const shared = await acquireSharedTestDatabase("session-list-cancellation");
  if (!shared) throw new Error("Session-list cancellation requires real PostgreSQL");
  const client = createDb(shared.appUrl);
  try {
    const identity = crypto.randomUUID();
    const subjectId = `user:session-list-cancellation-${identity}`;
    const delegationSecret = "session-list-cancellation-fixture-only";
    const { workspaceGrants } = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: identity,
      accountName: "Session search cancellation",
      workspaceExternalSource: "test",
      workspaceExternalId: identity,
      workspaceName: "Session search cancellation",
      subjectId,
    });
    const { workspaceId, accountId } = workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId,
      workspaceId,
      initialMessage: "Matching session",
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      resources: [],
      metadata: {},
    });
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
    const path = `/v1/workspaces/${workspaceId}/sessions?view=page&limit=6&parentSessionId=null&search=matching`;
    const headers = { authorization: `Bearer ${token}` };
    const controller = new AbortController();
    let read: Promise<Response> | undefined;
    const gateKey = `session-personal-state:${workspaceId}:${subjectId}`;
    const lock = await shared.admin.reserve();
    try {
      await lock`select pg_advisory_lock(hashtextextended(${gateKey}, 0))`;
      const [holder] = await lock<{ pid: number }[]>`select pg_backend_pid() as pid`;
      read = Promise.resolve(app.request(path, { headers, signal: controller.signal }));
      const deadline = Date.now() + 5_000;
      for (;;) {
        const [row] = await shared.admin<{ waiting: boolean }[]>`
          select exists (select 1 from pg_stat_activity a
            where a.datname = current_database()
              and ${holder!.pid} = any(pg_blocking_pids(a.pid))) as waiting`;
        if (row?.waiting) break;
        if (Date.now() >= deadline) throw new Error("Search did not reach its PostgreSQL fence");
        await Bun.sleep(10);
      }

      controller.abort();
      // The blocker is still holding the fence. The only way the server can
      // return and release its transaction is to cancel the PostgreSQL query.
      const timedOut = Bun.sleep(2_000).then(() => {
        throw new Error("Search kept waiting for PostgreSQL after the caller disconnected");
      });
      const response = await Promise.race([read, timedOut]);
      expect(response.status).toBe(499);
      expect(await response.text()).toBe("");
      const [remaining] = await shared.admin<{ waiting: boolean }[]>`
          select exists (select 1 from pg_stat_activity a
            where a.datname = current_database()
              and ${holder!.pid} = any(pg_blocking_pids(a.pid))) as waiting`;
      expect(remaining?.waiting).toBe(false);
    } finally {
      await lock`select pg_advisory_unlock(hashtextextended(${gateKey}, 0))`;
      lock.release();
      await read?.catch(() => {});
    }

    const next = await app.request(path, { headers });
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({ sessions: [{ id: session.id }] });
  } finally {
    await client.close();
    await shared.release();
  }
}, 45_000);
