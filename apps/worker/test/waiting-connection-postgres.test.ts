// Many requests that wait on one slow machine share the check whether its
// connection was replaced, and each still notices a replacement within seconds.
// The real turn session against PostgreSQL; only the machine is played.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { ControlRequest, ControlResponse } from "@opengeni/agent-proto";
import {
  claimEnrollmentConnection,
  createDb,
  createEnrollment,
  type Database,
  type DbClient,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import type { EventBus } from "@opengeni/events";
import { MockAgentResponder } from "@opengeni/runtime/sandbox";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { establishSelfhostedTurnSession } from "../src/sandbox-routing/selfhosted-session";

const ROOT = "/home/user/project";
const WAITING = 60;

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let traced: postgres.Sql | null = null;
let db: Database;
const statements: string[] = [];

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

test("requests waiting on one slow machine share the check of its connection", async () => {
  const admin = shared!.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('waiting') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'waiting') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const ids = { accountId: account!.id, workspaceId: workspace!.id };
  const enrollment = await createEnrollment(client!.db, { ...ids, pubkey: "ed25519:SLOW" });
  await admin`update enrollments set workspace_root = ${ROOT} where id = ${enrollment.id}`;
  const claim = async (connectionInstanceId: string) =>
    await claimEnrollmentConnection(client!.db, {
      workspaceId: ids.workspaceId,
      enrollmentId: enrollment.id,
      credentialGeneration: enrollment.credentialGeneration,
      connectionInstanceId,
      leaseMs: 60_000,
    });
  const oldInstance = crypto.randomUUID();
  const newInstance = crypto.randomUUID();
  expect(await claim(oldInstance)).toMatchObject({ claimed: true });

  // The first agent process never answers; its successor does.
  const agent = new MockAgentResponder({ files: { [`${ROOT}/a.txt`]: "kept" } });
  let sentToOld = 0;
  const allSent = Promise.withResolvers<void>();
  const bus = {
    getRequestConnection: async () => ({
      request: async (subject: string, payload: Uint8Array) => {
        if (subject.includes(oldInstance)) {
          if (++sentToOld === WAITING) allSent.resolve();
          return await new Promise<never>(() => {});
        }
        const answer = await agent.request(subject, ControlRequest.decode(payload), {
          timeoutMs: 1_000,
        });
        return { data: ControlResponse.encode(answer).finish() };
      },
    }),
  } as unknown as EventBus;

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
      const read = (session as { readFile(input: { path: string }): Promise<Uint8Array> }).readFile(
        { path: `${ROOT}/a.txt` },
      );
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
  await admin`update enrollments set connection_lease_expires_at = now() - interval '1 second'
    where id = ${enrollment.id}`;
  expect(await claim(newInstance)).toMatchObject({ claimed: true });
  const replacedAt = performance.now();
  const contents = await Promise.all(pending.map(async ({ read }) => await read));
  expect(performance.now() - replacedAt).toBeLessThan(10_000);
  expect(contents.map((bytes) => new TextDecoder().decode(bytes))).toEqual(
    Array.from({ length: WAITING }, () => "kept"),
  );
  expect(sentToOld).toBe(WAITING);
}, 120_000);
