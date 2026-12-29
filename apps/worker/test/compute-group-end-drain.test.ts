// Opengeni compute keeps a sandbox's memory and disk, so its workspace is
// never captured to keep it. When its group ends (the chat or workspace was
// deleted) the drain deletes the sandbox without a capture, still under the
// exact capture fence; a rotation of the same lease still captures first.
// Drives the real drain activity and lease ledger against PostgreSQL; only the
// provider teardown is faked.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import type { Settings } from "@opengeni/config";
import {
  advanceWorkspaceGeneration,
  advanceWorkspaceGenerationForDirectRequest,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  readLease,
  readUnseenSandboxStop,
  reapStaleLeaseHolders,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createSandboxLeaseActivities } from "../src/activities/sandbox-lease";
import {
  type DrainCaptureDisposition,
  type TerminateBoxFn,
} from "../src/activities/sandbox-lease/types";
import type { ActivityServices } from "../src/activities/types";
import { sandboxLeaseHolderIdForAttempt } from "../src/sandbox-resume/services";

const EPOCH = 7;
const SETTINGS = testSettings({
  webSearchEnabled: false,
  sandboxOwnershipEnabled: true,
  sandboxLeaseReaperPeriodMs: 30_000,
});

let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-compute-group-end-drain");
  if (!shared) throw new Error("Real PostgreSQL required for compute group-end drains");
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

function services(settings: Settings = SETTINGS): () => Promise<ActivityServices> {
  return async () => ({
    settings,
    db,
    bus: null as never,
    runtime: null as never,
    objectStorage: null,
    documentServices: null as never,
    observability: createObservability(settings, { component: "worker-test" }),
    wakeSessionWorkflow: null,
  });
}

/** A holderless compute lease already draining, as a deletion or rotation
 * leaves it. */
async function drainingComputeLease(reason: "group_end" | "rotation") {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('compute-group-end') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'compute-group-end')
    returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const ids = { accountId: account!.id, workspaceId: workspace!.id };
  const session = await createSession(db, {
    ...ids,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "compute",
  });
  const instanceId = `sbx-${crypto.randomUUID()}`;
  const [lease] = await admin<{ id: string }[]>`
    insert into sandbox_leases (account_id, workspace_id, sandbox_group_id, liveness, refcount,
      turn_holders, viewer_holders, instance_id, backend, lease_epoch, resume_backend_id,
      resume_state, expires_at, group_end_requested_at, rotation_requested_at, rotation_reason)
    values (${ids.accountId}, ${ids.workspaceId}, ${session.sandboxGroupId}, 'draining', 0, 0, 0,
      ${instanceId}, 'compute', ${EPOCH}, 'compute',
      ${JSON.stringify({
        backendId: "compute",
        sessionState: { sandboxId: instanceId, enrollmentId: crypto.randomUUID() },
      })}::text::jsonb,
      now() - interval '1 second',
      ${reason === "group_end" ? new Date() : null},
      ${reason === "rotation" ? new Date() : null},
      ${reason === "rotation" ? "operator" : null})
    returning id`;
  return {
    ...ids,
    sessionId: session.id,
    sandboxGroupId: session.sandboxGroupId,
    instanceId,
    leaseId: lease!.id,
  };
}

/** The provider seam: records the disposition it was asked for and does what
 * production does with it (fence check only, or a verified capture). */
function terminateSpy(beforeDelete?: () => Promise<void>) {
  const dispositions: Array<DrainCaptureDisposition | undefined> = [];
  const fn: TerminateBoxFn = async (
    _settings,
    _lease,
    _observability,
    persistArchive,
    _requestId,
    captureDisposition,
  ) => {
    dispositions.push(captureDisposition);
    if (captureDisposition === "discard") {
      await beforeDelete?.();
      const { wrote } = await persistArchive(null);
      return wrote;
    }
    return false;
  };
  return { fn, dispositions };
}

/** A Files/Terminal style request on the sandbox whose API process died
 * mid-operation (as during an API rollout), before the chat was deleted: it
 * was admitted on the warm box under its own holder, which then stopped
 * heartbeating and was reaped, leaving the request open with no owner. The
 * lease is then back to how the fixture drained it. */
async function deadApiRequest(fixture: Awaited<ReturnType<typeof drainingComputeLease>>) {
  const [drained] = await admin<
    {
      group_end_requested_at: Date | null;
      rotation_requested_at: Date | null;
      rotation_reason: string | null;
    }[]
  >`
    select group_end_requested_at, rotation_requested_at, rotation_reason
    from sandbox_leases where id = ${fixture.leaseId}`;
  await admin`update sandbox_leases set liveness = 'warm', refcount = 1,
      group_end_requested_at = null, rotation_requested_at = null, rotation_reason = null,
      expires_at = now() + interval '10 minutes'
    where id = ${fixture.leaseId}`;
  const requestId = crypto.randomUUID();
  const holderId = `direct:${requestId}`;
  await admin`insert into sandbox_lease_holders
      (account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at)
    values (${fixture.accountId}, ${fixture.leaseId}, ${fixture.workspaceId}, 'direct',
      ${holderId}, ${fixture.sessionId}, now())`;
  const admission = await advanceWorkspaceGenerationForDirectRequest(db, {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sessionId: fixture.sessionId,
    requestId,
    holderId,
    initiatorSubjectId: "subject:dead-api-request",
    sandboxGroupId: fixture.sandboxGroupId,
    expectedEpoch: EPOCH,
    expectedInstanceId: fixture.instanceId,
    routeTargetId: null,
    routeEpoch: 0,
    operation: "exec",
  });
  await admin`update sandbox_lease_holders set last_heartbeat_at = now() - interval '10 minutes'
    where lease_id = ${fixture.leaseId} and holder_id = ${holderId}`;
  const reaped = await reapStaleLeaseHolders(db, {
    workspaceId: fixture.workspaceId,
    viewerHolderTtlMs: SETTINGS.sandboxViewerHolderTtlMs,
    idleGraceMs: 0,
  });
  expect(reaped.reapedDirect).toBe(1);
  await admin`update sandbox_leases set liveness = 'draining', refcount = 0,
      group_end_requested_at = ${drained!.group_end_requested_at},
      rotation_requested_at = ${drained!.rotation_requested_at},
      rotation_reason = ${drained!.rotation_reason},
      expires_at = now() - interval '1 second'
    where id = ${fixture.leaseId}`;
  return admission.id;
}

/** A turn's credential renewal write on the sandbox that the turn's finalizer
 * could not settle (its outcome became unknown as the turn ended): the attempt
 * closed `completed` without a quiescence receipt and released its holder,
 * leaving the request open. Staging kept two compute sandboxes draining for
 * good in this state. The lease is then back to how the fixture drained it. */
async function completedTurnOpenRequest(fixture: Awaited<ReturnType<typeof drainingComputeLease>>) {
  const [drained] = await admin<
    {
      group_end_requested_at: Date | null;
      rotation_requested_at: Date | null;
      rotation_reason: string | null;
    }[]
  >`
    select group_end_requested_at, rotation_requested_at, rotation_reason
    from sandbox_leases where id = ${fixture.leaseId}`;
  await admin`update sandbox_leases set liveness = 'warm', refcount = 1, turn_holders = 1,
      group_end_requested_at = null, rotation_requested_at = null, rotation_reason = null,
      expires_at = now() + interval '10 minutes'
    where id = ${fixture.leaseId}`;
  const ids = { accountId: fixture.accountId, workspaceId: fixture.workspaceId };
  await initializeSessionStartAtomically(db, {
    ...ids,
    sessionId: fixture.sessionId,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(db, ids.workspaceId, {
    sessionId: fixture.sessionId,
    workflowId: `session-${fixture.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `completed-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`fixture turn not claimed: ${claim.reason}`);
  const holderId = sandboxLeaseHolderIdForAttempt(attemptId);
  await admin`insert into sandbox_lease_holders
      (account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at)
    values (${fixture.accountId}, ${fixture.leaseId}, ${fixture.workspaceId}, 'turn',
      ${holderId}, ${fixture.sessionId}, now())`;
  const admission = await advanceWorkspaceGeneration(db, {
    ...ids,
    sessionId: fixture.sessionId,
    turnId: claim.turn.id,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
    holderId,
    sandboxGroupId: fixture.sandboxGroupId,
    expectedEpoch: EPOCH,
    expectedInstanceId: fixture.instanceId,
    operation: "gitCredentialRenewal",
    routeKind: "home",
    routeTargetId: null,
    routeEpoch: 0,
  });
  // The turn completed; its finalizer released the holder without the
  // writer-drain proof, so the request stayed open.
  await admin`update session_turn_attempts set state = 'closed', outcome = 'completed',
      closed_at = now(), quiesced_at = null
    where id = ${attemptId}`;
  await admin`update session_turns set status = 'completed', finished_at = now(),
      active_attempt_id = null where id = ${claim.turn.id}`;
  await admin`update sessions set status = 'idle', active_turn_id = null
    where id = ${fixture.sessionId}`;
  await admin`delete from sandbox_lease_holders
    where lease_id = ${fixture.leaseId} and holder_id = ${holderId}`;
  await admin`update sandbox_leases set liveness = 'draining', refcount = 0, turn_holders = 0,
      group_end_requested_at = ${drained!.group_end_requested_at},
      rotation_requested_at = ${drained!.rotation_requested_at},
      rotation_reason = ${drained!.rotation_reason},
      expires_at = now() - interval '1 second'
    where id = ${fixture.leaseId}`;
  return admission.id;
}

async function admissionSettled(id: string): Promise<boolean> {
  const [row] = await admin<{ settled: boolean }[]>`
    select settled_at is not null as settled
    from sandbox_workspace_mutation_admissions where id = ${id}`;
  return row!.settled;
}

async function drain(
  fixture: Awaited<ReturnType<typeof drainingComputeLease>>,
  beforeDelete?: () => Promise<void>,
) {
  const spy = terminateSpy(beforeDelete);
  const activities = createSandboxLeaseActivities(services(), {
    terminateBox: spy.fn,
    probeDrainableProvider: async () => "alive" as never,
  });
  const result = await activities.drainSandboxLease({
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
  return { result, dispositions: spy.dispositions };
}

describe("compute group end", () => {
  test("deletes the sandbox without a capture and settles the lease cold", async () => {
    const fixture = await drainingComputeLease("group_end");
    const drained = await drain(fixture);
    expect(drained.dispositions).toEqual(["discard"]);
    expect(drained.result.status).toBe("terminated");
    expect(await readLease(db, fixture.workspaceId, fixture.sandboxGroupId)).toMatchObject({
      liveness: "cold",
      groupEndRequestedAt: null,
      // Nothing to resume or restore: a chat that goes on (one restored from
      // the archive) starts on a new sandbox.
      instanceId: null,
      resumeState: null,
    });
    // The chat's record says why, so its next turn is told the files are gone.
    const [terminated] = await admin<{ payload: Record<string, unknown> }[]>`
      select payload from session_events
      where workspace_id = ${fixture.workspaceId} and session_id = ${fixture.sessionId}
        and type = 'sandbox.box.terminated'`;
    expect(terminated!.payload).toMatchObject({ persisted: false, drainReason: "group_end" });
    expect(await readUnseenSandboxStop(db, fixture.workspaceId, fixture.sessionId)).toMatchObject({
      kind: "stopped",
      reason: "group_end",
    });
  }, 60_000);

  test("a rotating compute lease still captures before its sandbox goes", async () => {
    const fixture = await drainingComputeLease("rotation");
    const drained = await drain(fixture);
    expect(drained.dispositions).toEqual(["capture_required"]);
  }, 60_000);

  test("a rotation that commits just before the capture claim still gets its capture", async () => {
    const fixture = await drainingComputeLease("group_end");
    // An arrival with another image rotates the lease after the reaper read it
    // and before its capture claim took the row lock. The trigger plays that
    // arrival inside the claim's own row update, ahead of the claim's fence.
    await admin.unsafe(`
      create or replace function test_rotate_before_claim() returns trigger as $$
      begin
        if new.id = '${fixture.leaseId}'::uuid and old.archive_capture_id is null
          and new.archive_capture_id is not null then
          new.rotation_requested_at := now();
          new.rotation_reason := 'operator';
        end if;
        return new;
      end $$ language plpgsql`);
    await admin.unsafe(`
      create trigger a_test_rotate_before_claim before update on sandbox_leases
      for each row execute function test_rotate_before_claim()`);
    try {
      const raced = await drain(fixture);
      expect(raced.dispositions).toEqual(["capture_required"]);
    } finally {
      await admin.unsafe("drop trigger a_test_rotate_before_claim on sandbox_leases");
      await admin.unsafe("drop function test_rotate_before_claim()");
    }
  }, 60_000);

  test("the delete re-checks discard eligibility under the lease lock", async () => {
    const fixture = await drainingComputeLease("group_end");
    // Defence in depth: should a real rotation ever reach a claimed lease, the
    // null-archive fence refuses the delete and gives the claim back.
    const raced = await drain(fixture, async () => {
      await admin`update sandbox_leases
        set rotation_requested_at = now(), rotation_reason = 'operator'
        where id = ${fixture.leaseId}`;
    });
    expect(raced.dispositions).toEqual(["discard"]);
    expect(raced.result.status).not.toBe("terminated");
    const [held] = await admin<{ liveness: string; archive_capture_id: string | null }[]>`
      select liveness, archive_capture_id from sandbox_leases where id = ${fixture.leaseId}`;
    expect(held).toEqual({ liveness: "draining", archive_capture_id: null });

    // The next sweep captures instead of deleting.
    const next = await drain(fixture);
    expect(next.dispositions).toEqual(["capture_required"]);
  }, 60_000);

  test("a request a dead API process left open does not keep the sandbox", async () => {
    const fixture = await drainingComputeLease("group_end");
    const orphan = await deadApiRequest(fixture);
    // Before, the claim refused it for good and every sweep woke the sandbox
    // to probe it instead.
    const drained = await drain(fixture);
    expect(drained.dispositions).toEqual(["discard"]);
    expect(drained.result.status).toBe("terminated");
    expect(await readLease(db, fixture.workspaceId, fixture.sandboxGroupId)).toMatchObject({
      liveness: "cold",
      groupEndRequestedAt: null,
    });
    // Settled only by the cold commit, once the box was gone.
    expect(await admissionSettled(orphan)).toBe(true);
  }, 60_000);

  test("a request a completed turn left open does not keep the sandbox", async () => {
    const fixture = await drainingComputeLease("group_end");
    const open = await completedTurnOpenRequest(fixture);
    // Before, the claim refused it as mutation_in_progress on every sweep and
    // the sandbox stayed draining for good.
    const drained = await drain(fixture);
    expect(drained.dispositions).toEqual(["discard"]);
    expect(drained.result.status).toBe("terminated");
    expect(await readLease(db, fixture.workspaceId, fixture.sandboxGroupId)).toMatchObject({
      liveness: "cold",
      groupEndRequestedAt: null,
    });
    expect(await admissionSettled(open)).toBe(true);
  }, 60_000);

  test("a rotation still waits for a request a dead API process left open", async () => {
    const fixture = await drainingComputeLease("group_end");
    await admin`update sandbox_leases
      set rotation_requested_at = now(), rotation_reason = 'operator'
      where id = ${fixture.leaseId}`;
    const orphan = await deadApiRequest(fixture);
    // A rotation reads the workspace from the running box, which the request
    // may still be writing to.
    const drained = await drain(fixture);
    expect(drained.dispositions).toEqual([]);
    expect(drained.result.status).not.toBe("terminated");
    expect(await admissionSettled(orphan)).toBe(false);
    const [held] = await admin<{ liveness: string; archive_capture_id: string | null }[]>`
      select liveness, archive_capture_id from sandbox_leases where id = ${fixture.leaseId}`;
    expect(held).toEqual({ liveness: "draining", archive_capture_id: null });
  }, 60_000);
});
