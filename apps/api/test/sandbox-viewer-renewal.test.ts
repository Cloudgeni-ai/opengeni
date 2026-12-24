import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type postgres from "postgres";
import { Hono } from "hono";
import { signDelegatedAccessToken, type Permission } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  acquireLease,
  claimEnrollmentConnection,
  commitWarmingToWarm,
  createDb,
  createEnrollment,
  createSandbox,
  createSession,
  recordStreamAcknowledgment,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { mintStreamToken, verifyStreamToken } from "@opengeni/runtime/sandbox";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { registerSessionRoutes } from "../src/routes/sessions";

// POST /viewers/:viewerId/renew-streams against a real database and the real route: a
// viewer keeps its open relay streams on fresh tokens for exactly the channels it
// holds, and only for as long as it could open them.

const DELEGATION_SECRET = "renewal-delegation-secret";
const STREAM_SECRET = "renewal-stream-secret";
const VIEWER = "33333333-3333-4333-8333-333333333333";
const SUBJECT = "viewer-1";
const settings = testSettings({
  productAccessMode: "managed",
  delegationSecret: DELEGATION_SECRET,
  streamTokenSecret: STREAM_SECRET,
  sandboxBackend: "modal",
  sandboxDesktopEnabled: true,
  sandboxTerminalEnabled: true,
  sandboxOwnershipEnabled: true,
});

let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
let app: Hono;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("sandbox-viewer-renewal");
  if (!shared) return;
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
  app = new Hono();
  registerSessionRoutes(app, {
    settings,
    db,
    bus: new MemoryEventBus(),
    workflowClient: {},
    githubStateSecret: "x",
    objectStorage: null,
  } as unknown as ApiRouteDeps);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

type Seed = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  sandboxGroupId: string;
  /** What the relay addresses: the machine's enrollment, or a box's agent. */
  agentId: string;
  epoch: number;
};

async function seedSession() {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const accountId = account!.id;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'ws') returning id`;
  const workspaceId = workspace!.id;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${accountId})`;
  const session = await createSession(db, {
    accountId,
    workspaceId,
    initialMessage: "hi",
    resources: [],
    metadata: {},
    model: "m",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "modal",
  });
  await recordStreamAcknowledgment(db, {
    accountId,
    workspaceId,
    sandboxGroupId: session.sandboxGroupId,
    subjectId: SUBJECT,
    acknowledgeUnredacted: true,
    acknowledgeShared: false,
  });
  return { accountId, workspaceId, sessionId: session.id, sandboxGroupId: session.sandboxGroupId };
}

/** A session working on a connected machine. */
async function onMachine(): Promise<Seed> {
  const session = await seedSession();
  const { accountId, workspaceId } = session;
  const enrollment = await createEnrollment(db, {
    accountId,
    workspaceId,
    pubkey: `ed25519:${crypto.randomUUID()}`,
    exposure: "whole-machine",
    hasDisplay: true,
    allowScreenControl: true,
    os: "linux",
    arch: "x86_64",
  });
  const claimed = await claimEnrollmentConnection(db, {
    workspaceId,
    enrollmentId: enrollment.id,
    credentialGeneration: enrollment.credentialGeneration,
    connectionInstanceId: crypto.randomUUID(),
    leaseMs: 600_000,
  });
  expect(claimed.claimed).toBe(true);
  const sandbox = await createSandbox(db, {
    accountId,
    workspaceId,
    kind: "selfhosted",
    name: "machine",
    enrollmentId: enrollment.id,
  });
  await admin`update sessions set active_sandbox_id = ${sandbox.id}, active_epoch = 7
    where id = ${session.sessionId}`;
  return { ...session, agentId: enrollment.id, epoch: 7 };
}

/** A session on its group's box, whose agent serves its streams over the relay. */
async function onBox(): Promise<Seed> {
  const session = await seedSession();
  const { accountId, workspaceId, sandboxGroupId } = session;
  const acquired = await acquireLease(db, {
    computePolicy: "unbounded_test_fixture",
    accountId,
    workspaceId,
    sandboxGroupId,
    kind: "viewer",
    holderId: VIEWER,
    subjectId: session.sessionId,
    backend: "modal",
    leaseTtlMs: 600_000,
  });
  const committed = await commitWarmingToWarm(db, {
    accountId,
    workspaceId,
    sandboxGroupId,
    expectedEpoch: acquired.lease.leaseEpoch,
    instanceId: "box-1",
    dataPlaneUrl: null,
    resumeBackendId: "modal",
    resumeState: { backendId: "modal", sessionState: {} },
    leaseTtlMs: 600_000,
  });
  expect(committed.committed).toBe(true);
  const [lease] = await admin<{ lease_epoch: string }[]>`select lease_epoch from sandbox_leases
    where sandbox_group_id = ${sandboxGroupId}`;
  return { ...session, agentId: crypto.randomUUID(), epoch: Number(lease!.lease_epoch) };
}

/** A token the viewer already holds. */
async function held(
  seed: Seed,
  port: 6080 | 7681,
  changes: Partial<Parameters<typeof mintStreamToken>[1]> = {},
): Promise<string> {
  return await mintStreamToken(STREAM_SECRET, {
    workspaceId: seed.workspaceId,
    sessionId: seed.sessionId,
    viewerId: VIEWER,
    leaseEpoch: seed.epoch,
    port,
    mode: port === 7681 ? "control" : "view",
    subjectId: SUBJECT,
    authorityEpoch: 1,
    renews: true,
    relayChannel: {
      workspaceId: seed.workspaceId,
      agentId: seed.agentId,
      channelId: `channel-${port}`,
    },
    ...changes,
  });
}

async function renew(
  seed: Seed,
  body: { streamToken?: string; terminalToken?: string },
  caller: { permissions?: Permission[]; subjectId?: string; viewerId?: string } = {},
): Promise<Response> {
  const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
    accountId: seed.accountId,
    workspaceId: seed.workspaceId,
    subjectId: caller.subjectId ?? SUBJECT,
    permissions: caller.permissions ?? ["stream:view", "terminal:attach"],
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3_600,
  });
  return await app.request(
    `http://x/v1/workspaces/${seed.workspaceId}/sessions/${seed.sessionId}/viewers/${
      caller.viewerId ?? VIEWER
    }/renew-streams`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

for (const [target, seedTarget] of [
  ["a connected machine", onMachine],
  ["the session's box", onBox],
] as const) {
  describe(`renewing streams on ${target}`, () => {
    test("returns later tokens for the same channels, and they can be renewed in turn", async () => {
      if (!shared) return;
      const seed = await seedTarget();
      let streamToken = await held(seed, 6080, { ttlSeconds: 20 });
      let terminalToken = await held(seed, 7681, { ttlSeconds: 20 });
      for (let renewal = 0; renewal < 3; renewal += 1) {
        const response = await renew(seed, { streamToken, terminalToken });
        expect(response.status).toBe(200);
        const body = await response.json();
        for (const [token, expiresAt, port, mode] of [
          [body.streamToken, body.streamExpiresAt, 6080, "view"],
          [body.terminalToken, body.terminalExpiresAt, 7681, "control"],
        ] as const) {
          const claims = (await verifyStreamToken(STREAM_SECRET, token))!;
          expect(claims).toMatchObject({
            workspaceId: seed.workspaceId,
            sessionId: seed.sessionId,
            viewerId: VIEWER,
            subjectId: SUBJECT,
            leaseEpoch: seed.epoch,
            agentId: seed.agentId,
            channelId: `channel-${port}`,
            port,
            mode,
            renews: true,
          });
          expect(claims.exp * 1000).toBe(Date.parse(expiresAt));
          expect(claims.exp).toBeGreaterThan(Date.now() / 1000 + 60);
        }
        ({ streamToken, terminalToken } = body);
      }
    }, 60_000);

    test("renews only the stream that was named", async () => {
      if (!shared) return;
      const seed = await seedTarget();
      const response = await renew(
        seed,
        { terminalToken: await held(seed, 7681) },
        { permissions: ["terminal:attach"] },
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.terminalToken).toStartWith("ogs_");
      expect(body.streamToken).toBeNull();
      expect(body.streamExpiresAt).toBeNull();
    }, 60_000);

    test("a held token that no longer names this viewer's stream asks for a new one", async () => {
      if (!shared) return;
      const seed = await seedTarget();
      const nowSeconds = Math.floor(Date.now() / 1000);
      const channel = { workspaceId: seed.workspaceId, agentId: seed.agentId };
      const tokens: Record<string, string> = {
        "an expired token": await held(seed, 7681, { nowSeconds: nowSeconds - 600 }),
        "another viewer": await held(seed, 7681, { viewerId: crypto.randomUUID() }),
        "another person": await held(seed, 7681, { subjectId: "someone-else" }),
        "another session": await held(seed, 7681, { sessionId: crypto.randomUUID() }),
        "another stream": await held(seed, 6080),
        "an earlier epoch": await held(seed, 7681, { leaseEpoch: seed.epoch - 1 }),
        "another workspace's channel": await held(seed, 7681, {
          relayChannel: { ...channel, channelId: "c", workspaceId: crypto.randomUUID() },
        }),
        "no relay channel": await mintStreamToken(STREAM_SECRET, {
          workspaceId: seed.workspaceId,
          sessionId: seed.sessionId,
          viewerId: VIEWER,
          leaseEpoch: seed.epoch,
          port: 7681,
          subjectId: SUBJECT,
        }),
        "another signature": `${await held(seed, 7681)}x`,
      };
      for (const [label, terminalToken] of Object.entries(tokens)) {
        const response = await renew(seed, { terminalToken });
        expect(response.status, label).toBe(409);
      }
    }, 60_000);

    test("someone who may no longer open the stream gets no new token", async () => {
      if (!shared) return;
      const seed = await seedTarget();
      const streamToken = await held(seed, 6080);
      const terminalToken = await held(seed, 7681);
      const status = async (
        ...args: Parameters<typeof renew> extends [Seed, ...infer R] ? R : []
      ) => (await renew(seed, ...args)).status;
      expect(await status({ streamToken }, { permissions: ["sessions:read"] })).toBe(403);
      expect(await status({ streamToken }, { permissions: ["terminal:attach"] })).toBe(403);
      expect(await status({ terminalToken }, { permissions: ["stream:view"] })).toBe(403);
      expect(await status({})).toBe(400);
      // The desktop's acknowledgment is per person.
      const other = await held(seed, 6080, { subjectId: "viewer-2" });
      expect(await status({ streamToken: other }, { subjectId: "viewer-2" })).toBe(409);
      await admin`delete from sessions where id = ${seed.sessionId}`;
      expect(await status({ terminalToken })).toBe(404);
    }, 60_000);
  });
}

test("a machine that is briefly away is retried; one the session left is not", async () => {
  if (!shared) return;
  const seed = await onMachine();
  const terminalToken = await held(seed, 7681);
  await admin`update enrollments set connection_lease_expires_at = now() - interval '1 minute'
    where id = ${seed.agentId}`;
  expect((await renew(seed, { terminalToken })).status).toBe(503);
  await admin`update enrollments set connection_lease_expires_at = now() + interval '1 minute'
    where id = ${seed.agentId}`;
  expect((await renew(seed, { terminalToken })).status).toBe(200);
  const sameEpoch = await held({ ...seed, agentId: crypto.randomUUID() }, 7681);
  expect((await renew(seed, { terminalToken: sameEpoch })).status).toBe(409);
  await admin`update sessions set active_sandbox_id = null, active_epoch = 8
    where id = ${seed.sessionId}`;
  expect((await renew(seed, { terminalToken })).status).toBe(409);
}, 60_000);

test("a stopped box has no stream to renew", async () => {
  if (!shared) return;
  const seed = await onBox();
  await admin`update sandbox_leases set liveness = 'cold'
    where sandbox_group_id = ${seed.sandboxGroupId}`;
  expect((await renew(seed, { terminalToken: await held(seed, 7681) })).status).toBe(409);
}, 60_000);

for (const [setting, token, port] of [
  ["sandboxDesktopEnabled", "streamToken", 6080],
  ["sandboxTerminalEnabled", "terminalToken", 7681],
] as const) {
  test(`${setting} off ends that stream and leaves the other`, async () => {
    if (!shared) return;
    const { renewViewerStreams } = await import("../src/sandbox/viewer");
    const { getSession } = await import("@opengeni/db");
    for (const seedTarget of [onMachine, onBox]) {
      const seed = await seedTarget();
      const input = {
        accountId: seed.accountId,
        workspaceId: seed.workspaceId,
        session: (await getSession(db, seed.workspaceId, seed.sessionId))!,
        viewerId: VIEWER,
        subjectId: SUBJECT,
        subjectDelegated: true,
      };
      const services = { db, settings: { ...settings, [setting]: false } };
      await expect(
        renewViewerStreams(services, { ...input, [token]: await held(seed, port) }),
      ).rejects.toMatchObject({ status: 409 });
      const other = port === 6080 ? 7681 : 6080;
      const renewed = await renewViewerStreams(services, {
        ...input,
        [other === 6080 ? "streamToken" : "terminalToken"]: await held(seed, other),
      });
      expect(renewed[other === 6080 ? "streamToken" : "terminalToken"]).toStartWith("ogs_");
    }
  }, 60_000);
}

test("a person removed from the workspace gets no new token", async () => {
  if (!shared) return;
  // The mint-time check that opening a stream runs, past the route's own.
  const { renewViewerStreams } = await import("../src/sandbox/viewer");
  const { getSession } = await import("@opengeni/db");
  const seed = await onMachine();
  const subjectId = `user:${crypto.randomUUID()}`;
  const attempt = renewViewerStreams(
    { db, settings },
    {
      accountId: seed.accountId,
      workspaceId: seed.workspaceId,
      session: (await getSession(db, seed.workspaceId, seed.sessionId))!,
      viewerId: VIEWER,
      subjectId,
      subjectDelegated: false,
      terminalToken: await held(seed, 7681, { subjectId }),
    },
  );
  await expect(attempt).rejects.toMatchObject({ status: 403 });
}, 60_000);
