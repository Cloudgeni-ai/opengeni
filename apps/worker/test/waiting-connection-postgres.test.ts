// Many requests that wait on one slow machine share the check whether its
// connection was replaced, and each still notices a replacement within seconds.
// The real turn session against PostgreSQL; only the machine is played.

import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { ControlRequest, ControlResponse } from "@opengeni/agent-proto";
import {
  claimEnrollmentConnection,
  createDb,
  createEnrollment,
  createSandbox,
  createSession,
  type Database,
  type DbClient,
} from "@opengeni/db";
import * as dbModule from "@opengeni/db";
import { waitingConnectionInstance } from "@opengeni/core";
import * as schema from "@opengeni/db/schema";
import type { EventBus } from "@opengeni/events";
import { MockAgentResponder } from "@opengeni/runtime/sandbox";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { establishSelfhostedTurnSession } from "../src/sandbox-routing/selfhosted-session";
import { wrapLazyTurnBoxWithRouting } from "../src/sandbox-routing/wrap-lazy-turn-box";
import { wrapTurnBoxWithRouting } from "../src/sandbox-routing/wrap-turn-box";

const ROOT = "/home/user/project";
const WAITING = 60;

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let traced: postgres.Sql | null = null;
let db: Database;
const statements: string[] = [];
const restores: (() => void)[] = [];

afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-waiting-connection");
  if (!shared) throw new Error("Real PostgreSQL required for the waiting connection check");
  client = createDb(shared.appUrl);
  traced = postgres(shared.appUrl, {
    max: 10,
    debug: (_connection, query) => statements.push(query),
  });
  db = drizzle(traced, { schema }) as unknown as Database;
}, 180_000);

afterAll(async () => {
  await traced?.end();
  await client?.close();
  await shared?.release();
}, 180_000);

async function account(name: string) {
  const [row] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${name}) returning id`;
  return row!.id;
}

async function workspace(accountId: string, name: string) {
  const [row] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, ${name}) returning id`;
  await shared!.admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${row!.id}, ${accountId})`;
  return { accountId, workspaceId: row!.id };
}

/** A machine whose agent runs as `live`, and can be started again as another process. */
async function machine(ids: { accountId: string; workspaceId: string }) {
  const enrollment = await createEnrollment(client!.db, {
    ...ids,
    pubkey: `ed25519:${crypto.randomUUID()}`,
  });
  await shared!.admin`update enrollments set workspace_root = ${ROOT} where id = ${enrollment.id}`;
  const start = async () => {
    const connectionInstanceId = crypto.randomUUID();
    const claimed = await claimEnrollmentConnection(client!.db, {
      workspaceId: ids.workspaceId,
      enrollmentId: enrollment.id,
      credentialGeneration: enrollment.credentialGeneration,
      connectionInstanceId,
      leaseMs: 60_000,
    });
    expect(claimed).toMatchObject({ claimed: true });
    return connectionInstanceId;
  };
  return {
    enrollment,
    live: await start(),
    restart: async () => {
      await shared!.admin`update enrollments
        set connection_lease_expires_at = now() - interval '1 second' where id = ${enrollment.id}`;
      return await start();
    },
  };
}

/** The agent process `silent` never answers; every other one does. */
function busWithSilentAgent(silent: string, onSilentRequest: () => void): EventBus {
  const agent = new MockAgentResponder({ files: { [`${ROOT}/a.txt`]: "kept" } });
  return {
    getRequestConnection: async () => ({
      request: async (subject: string, payload: Uint8Array) => {
        if (subject.includes(silent)) {
          onSilentRequest();
          return await new Promise<never>(() => {});
        }
        const answer = await agent.request(subject, ControlRequest.decode(payload), {
          timeoutMs: 1_000,
        });
        return { data: ControlResponse.encode(answer).finish() };
      },
    }),
  } as unknown as EventBus;
}

type ReadsFiles = { readFile(input: { path: string }): Promise<Uint8Array> };

test("requests waiting on one slow machine share the check of its connection", async () => {
  const ids = await workspace(await account("waiting"), "waiting");
  const { enrollment, live: oldInstance, restart } = await machine(ids);

  // The first agent process never answers; its successor does.
  let sentToOld = 0;
  const allSent = Promise.withResolvers<void>();
  const bus = busWithSilentAgent(oldInstance, () => {
    if (++sentToOld === WAITING) allSent.resolve();
  });

  const pending = await Promise.all(
    Array.from({ length: WAITING }, async () => {
      const { session } = await establishSelfhostedTurnSession(
        { db, settings: testSettings({ sandboxSelfhostedEnabled: true }), bus },
        {
          ...ids,
          sessionId: crypto.randomUUID(),
          agentId: enrollment.id,
          connectionInstanceId: oldInstance,
          workspaceRoot: ROOT,
          opStream: false,
          operationResourcePolicy: enrollment.operationPolicy,
          operationResourcePolicySupported: false,
          operationCpuQuotaSupported: false,
          epoch: 1,
          environment: {},
          workingDir: null,
        },
      );
      const read = (session as ReadsFiles).readFile({ path: `${ROOT}/a.txt` });
      return { read };
    }),
  );
  await allSent.promise;

  // Every request has asked at least twice by now.
  statements.length = 0;
  const watchedFrom = performance.now();
  await Bun.sleep(3_000);
  const seconds = (performance.now() - watchedFrom) / 1_000;
  const checks = statements.filter((statement) => statement.includes('from "enrollments"')).length;
  console.info(`waiting=${WAITING} checksPerSecond=${(checks / seconds).toFixed(1)}`);
  expect(checks).toBeGreaterThanOrEqual(2);
  expect(checks).toBeLessThanOrEqual(Math.ceil(seconds * 2) + 1);

  // The agent restarts: each request ends its wait and reads from the new one.
  await restart();
  const replacedAt = performance.now();
  const contents = await Promise.all(pending.map(async ({ read }) => await read));
  expect(performance.now() - replacedAt).toBeLessThan(10_000);
  expect(contents.map((bytes) => new TextDecoder().decode(bytes))).toEqual(
    Array.from({ length: WAITING }, () => "kept"),
  );
  expect(sentToOld).toBe(WAITING);
}, 120_000);

test("machines waited on at the same time are each told of their own connection", async () => {
  const ids = await workspace(await account("two machines"), "two machines");
  const [first, second] = [await machine(ids), await machine(ids)];
  const ask = () =>
    Promise.all(
      [first, second, first].map(({ enrollment }) =>
        waitingConnectionInstance(db, {
          workspaceId: ids.workspaceId,
          enrollmentId: enrollment.id,
        }),
      ),
    );
  expect(await ask()).toEqual([first.live, second.live, first.live]);
  const restarted = await first.restart();
  expect(await ask()).toEqual([restarted, second.live, restarted]);
}, 60_000);

// A personal or shared machine belongs to another workspace than the chat that
// uses it, and only its own workspace knows its connection.
test.each(["machine chat", "routed chat", "routed chat without a box yet"] as const)(
  "a %s notices that the agent of another workspace's machine was replaced",
  async (kind) => {
    const accountId = await account(kind);
    const home = await workspace(accountId, "home");
    const chat = await workspace(accountId, "chat");
    const { enrollment, live, restart } = await machine(home);
    const session = await createSession(client!.db, {
      ...chat,
      initialMessage: "hi",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const sent = Promise.withResolvers<void>();
    const services = {
      db,
      settings: testSettings({ sandboxSelfhostedEnabled: true }),
      bus: busWithSilentAgent(live, () => sent.resolve()),
    };

    const chatSession = async (): Promise<ReadsFiles> => {
      if (kind === "machine chat") {
        const established = await establishSelfhostedTurnSession(services, {
          ...chat,
          sessionId: session.id,
          controlWorkspaceId: home.workspaceId,
          agentId: enrollment.id,
          connectionInstanceId: live,
          workspaceRoot: ROOT,
          opStream: false,
          operationResourcePolicy: enrollment.operationPolicy,
          operationResourcePolicySupported: false,
          operationCpuQuotaSupported: false,
          epoch: 1,
          environment: {},
          workingDir: null,
        });
        return established.session as ReadsFiles;
      }
      const sandbox = await createSandbox(client!.db, {
        ...home,
        kind: "selfhosted",
        name: "another workspace's machine",
        enrollmentId: enrollment.id,
      });
      await shared!.admin`update sessions
        set active_sandbox_id = ${sandbox.id}, active_epoch = active_epoch + 1
        where id = ${session.id}`;
      // Which chats may use the machine is not the subject: this one may.
      const lookup = spyOn(dbModule, "getSandbox").mockResolvedValue(sandbox);
      restores.push(() => lookup.mockRestore());
      const ids = { workspaceId: chat.workspaceId, sessionId: session.id };
      const box = { client: { backendId: "docker" } as never, backendId: "docker" };
      const routed =
        kind === "routed chat"
          ? wrapTurnBoxWithRouting(services, ids, { ...box, session: {} } as never)
          : wrapLazyTurnBoxWithRouting(
              services,
              { ...ids, environment: {} },
              {
                ...box,
                agentDefaultManifest: {},
                provisioner: { get: async () => await Promise.reject(new Error("no box")) },
              },
            );
      return routed.session as unknown as ReadsFiles;
    };

    const read = (await chatSession()).readFile({ path: `${ROOT}/a.txt` });
    await sent.promise;
    await restart();
    const replacedAt = performance.now();
    expect(new TextDecoder().decode(await read)).toBe("kept");
    expect(performance.now() - replacedAt).toBeLessThan(10_000);
  },
  60_000,
);
