// OpenSandbox was removed. Opengeni can no longer reach a box an older version
// left on it, so being unable to find it does not prove it stopped: during a
// rollout an older worker may still renew it. The drain must keep the box's
// open requests unsettled until the longest TTL it could have left has passed,
// and then commit the ordinary loss so the chat restores its saved /workspace
// on the current backend. Real reaper activities and lease/admission ledger
// against PostgreSQL; the provider client is the real retired one.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import {
  advanceWorkspaceGeneration,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  readLease,
  retiredSandboxBoxMayStillRunWriters,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createSandboxLeaseActivities } from "../src/activities/sandbox-lease";
import type { ActivityServices } from "../src/activities/types";
import { sandboxLeaseHolderIdForAttempt } from "../src/sandbox-resume/services";

const EPOCH = 9;
const DAY_MS = 86_400_000;
const SETTINGS = testSettings({
  sandboxBackend: "compute",
  webSearchEnabled: false,
  sandboxOwnershipEnabled: true,
  sandboxLeaseReaperPeriodMs: 30_000,
});

let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-retired-backend-drain");
  if (!shared) throw new Error("Real PostgreSQL required for retired backend drain tests");
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

function services(): () => Promise<ActivityServices> {
  const observability = createObservability(SETTINGS, { component: "worker-test" });
  return async () =>
    ({
      settings: SETTINGS,
      db,
      bus: null as never,
      runtime: null as never,
      objectStorage: null,
      documentServices: null as never,
      observability,
      wakeSessionWorkflow: null,
    }) as never;
}

/** A chat whose turn ran on an OpenSandbox box before the upgrade: one exec
 * was dispatched and never settled, then the turn's holder went away and the
 * lease drained. */
async function retiredBoxWithOpenRequest(options: { openRequest: boolean }) {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('retired-backend') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'retired-backend')
    returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const ids = { accountId: account!.id, workspaceId: workspace!.id };
  const session = await createSession(db, {
    ...ids,
    initialMessage: "keep working",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "opensandbox",
  });
  await initializeSessionStartAtomically(db, {
    ...ids,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(db, ids.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `retired-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`fixture turn not claimed: ${claim.reason}`);
  const attempt = {
    sessionId: session.id,
    turnId: claim.turn.id,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
    sandboxGroupId: session.sandboxGroupId,
    holderId: sandboxLeaseHolderIdForAttempt(attemptId),
  };
  const instanceId = `os-${crypto.randomUUID()}`;
  const [lease] = await admin<{ id: string }[]>`
    insert into sandbox_leases (account_id, workspace_id, sandbox_group_id, liveness, refcount,
      turn_holders, viewer_holders, instance_id, backend, lease_epoch, resume_backend_id,
      resume_state, expires_at)
    values (${ids.accountId}, ${ids.workspaceId}, ${attempt.sandboxGroupId}, 'warm', 1, 1, 0,
      ${instanceId}, 'opensandbox', ${EPOCH}, 'opensandbox',
      ${JSON.stringify({
        backendId: "opensandbox",
        sessionState: { providerState: { sandboxId: instanceId }, workspaceReady: true },
      })}::text::jsonb,
      now() + interval '10 minutes')
    returning id`;
  await admin`insert into sandbox_lease_holders
    (account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at)
    values (${ids.accountId}, ${lease!.id}, ${ids.workspaceId}, 'turn', ${attempt.holderId},
      ${attempt.sessionId}, now())`;
  const request = options.openRequest
    ? await advanceWorkspaceGeneration(db, {
        ...ids,
        ...attempt,
        expectedEpoch: EPOCH,
        expectedInstanceId: instanceId,
        operation: "execCommand",
        routeKind: "home",
        routeTargetId: null,
        routeEpoch: 0,
      })
    : null;
  // The older worker stopped: the attempt closed without a receipt and its
  // holder went away. The lease drains.
  await admin`update session_turn_attempts set state = 'closed',
    outcome = 'lease_lost_recoverable', closed_at = now(), quiesced_at = null
    where id = ${attempt.attemptId}`;
  await admin`delete from sandbox_lease_holders where lease_id = ${lease!.id}`;
  await admin`update sandbox_leases set refcount = 0, turn_holders = 0, liveness = 'draining',
    holders_changed_at = now(), expires_at = now() - interval '1 second'
    where id = ${lease!.id}`;
  await admin`update session_turns set status = 'completed', finished_at = now(),
    active_attempt_id = null where id = ${attempt.turnId}`;
  await admin`update sessions set status = 'idle', active_turn_id = null
    where id = ${attempt.sessionId}`;
  return {
    ...ids,
    instanceId,
    leaseId: lease!.id,
    sandboxGroupId: attempt.sandboxGroupId,
    requestId: request?.id ?? null,
  };
}

type Fixture = Awaited<ReturnType<typeof retiredBoxWithOpenRequest>>;

/** Move the last moment an older worker could have renewed the box back. */
async function lastRenewalAgo(fixture: Fixture, ms: number) {
  await admin`update sandbox_leases set holders_changed_at = now() - (${ms}::bigint * interval '1 millisecond'),
    provider_created_at = null where id = ${fixture.leaseId}`;
}

async function drain(fixture: Fixture) {
  const activities = createSandboxLeaseActivities(services());
  return await activities.drainSandboxLease({
    target: {
      workspaceId: fixture.workspaceId,
      sandboxGroupId: fixture.sandboxGroupId,
      instanceId: fixture.instanceId,
      leaseEpoch: EPOCH,
    },
    timeoutClass: "fast",
    snapshotTimeoutMs: 60_000,
    captureTimeoutMs: 120_000,
    operationId: crypto.randomUUID(),
  });
}

async function requestRow(fixture: Fixture) {
  const [row] = await admin<{ provider_outcome: string | null; settled_at: Date | null }[]>`
    select provider_outcome, settled_at from sandbox_workspace_mutation_admissions
    where id = ${fixture.requestId}`;
  return row!;
}

function gate(fixture: Fixture) {
  return retiredSandboxBoxMayStillRunWriters(db, {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sandboxGroupId: fixture.sandboxGroupId,
    expectedEpoch: EPOCH,
    expectedInstanceId: fixture.instanceId,
    maxLifetimeMs: DAY_MS,
  });
}

describe("a box left on the removed OpenSandbox backend", () => {
  test("keeps its open request unsettled while it may still run, then settles it as lost", async () => {
    const fixture = await retiredBoxWithOpenRequest({ openRequest: true });
    // Renewed by an older worker an hour ago: it may still be running.
    await lastRenewalAgo(fixture, 60 * 60_000);
    expect(await gate(fixture)).toMatchObject({ writers: true, mayStillRun: true });
    expect(await drain(fixture)).toEqual({ status: "skipped", reason: "mutation_in_progress" });
    expect(await readLease(db, fixture.workspaceId, fixture.sandboxGroupId)).toMatchObject({
      liveness: "draining",
      instanceId: fixture.instanceId,
    });
    expect(await requestRow(fixture)).toEqual({ provider_outcome: null, settled_at: null });

    // Past the longest TTL it could have had left (plus grace), it cannot be running.
    await lastRenewalAgo(fixture, DAY_MS + 2 * 60 * 60_000);
    expect(await gate(fixture)).toMatchObject({ writers: true, mayStillRun: false });
    expect(await drain(fixture)).toEqual({ status: "terminated" });
    const lease = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
    expect(lease).toMatchObject({ liveness: "cold", instanceId: null });
    const settled = await requestRow(fixture);
    expect(settled.provider_outcome).toBe("rejected");
    expect(settled.settled_at).not.toBeNull();
  }, 60_000);

  test("with no open work it drains at once, as a lost box", async () => {
    const fixture = await retiredBoxWithOpenRequest({ openRequest: false });
    expect(await gate(fixture)).toMatchObject({ writers: false, mayStillRun: false });
    expect(await drain(fixture)).toEqual({ status: "terminated" });
    expect(await readLease(db, fixture.workspaceId, fixture.sandboxGroupId)).toMatchObject({
      liveness: "cold",
      instanceId: null,
    });
  }, 60_000);
});
