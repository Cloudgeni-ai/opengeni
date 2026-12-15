// P1.3 — the ONE global reaper. Drives the REAL reapSandboxLeases activity (via
// createSandboxLeaseActivities) + the real P1.1 lease (reapStaleLeaseHoldersGlobal
// SECURITY-DEFINER sweep + confirmDrainCold) against a THROWAWAY postgres. The
// provider terminate is spied (no live provider) so the drain/CAS logic is
// exercised end-to-end. We prove:
//
//   (1) the sweep TTL-reaps a stale viewer holder, resets a warming-death row to
//       cold, and identifies a refcount=0 draining-past-grace row → calls the
//       provider stop() spy on it → confirmDrainCold runs → the lease goes cold.
//   (2) provider stop() fires ONLY past the drain grace at refcount=0 — NOT while
//       a turn holds the box, NOT while a viewer holds it, NOT during the grace.
//   (3) a crashed-turn holder (the founder activity is confirmed dead, so its
//       turn holder is released) is reapable: once the turn holder is gone the
//       lease drains and the box is terminated — TTL-exemption protects a *live*
//       turn, not a dead one's leaked holder.
//   (3b) the drain grace (settings.sandboxIdleGraceMs) holds a refcount-0 box WARM:
//        younger-than-grace is NOT terminated, grace-elapsed IS.
//   (4) the boot invariant (reaperPeriod < viewerHolderTTL; reaperPeriod + idleGrace
//       < providerLifetime) rejects a misconfigured cadence (validated in @opengeni/config).
//   (5) the Schedule registration is idempotent — registers exactly once (a
//       second create() collides on ScheduleAlreadyRunning and no-ops).
//
// Plus a gated live-Modal terminate (opt-in via RUN_MODAL_LIVE=1) that stands up
// a real box, drains its lease, and asserts the reaper's real terminate path
// stops it — terminating the box in `finally` regardless.
//
// pgvector/pgvector:pg16 (the migration baseline does CREATE EXTENSION vector). The package
// fns connect as opengeni_app (non-superuser → FORCE RLS applies; the global
// sweep rides the SECURITY-DEFINER fn). Container torn down in afterAll.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { dropScratchBypassRole, reapStaleBypassRoles } from "./scratch-bypass-role";
import {
  captureRetainedRouterOutput,
  createProviderCommandRetainer,
} from "@opengeni/db/retained-provider-commands";
import {
  backgroundCommandActivityForSessions,
  getSessionBackgroundCommand,
  listSessionBackgroundCommands,
} from "../../../packages/db/src/session-background-commands";
import { getSettings, type Settings, admitSandboxCreate } from "@opengeni/config";
import {
  acquireLease,
  authorizeAutomaticSandboxCheckpointRecovery,
  getSandboxRecoveryDiscontinuity,
  retainedProviderCommandPersistence,
  appendSessionEvents,
  authorizeHistoricalSandboxCheckpointRecovery,
  registerSandboxCheckpointArtifact,
  enrollRetainedCommandContainment,
  reapStaleLeaseHoldersGlobal,
  advanceWorkspaceGeneration,
  advanceWorkspaceGenerationForDirectRequest,
  advanceWorkspaceGenerationForRetainedProcess,
  verifyRetainedProcessMutationSettlement,
  beginSandboxRematerialization,
  beginModalProviderCreate,
  claimWorkspaceArchiveCapture,
  claimSessionWorkForAttempt,
  commitWarmingToWarm,
  confirmDrainCold,
  createEnrollment,
  createSandbox,
  createSession,
  createDb,
  deferRetainedProcessReconciliation,
  getRetainedProcess,
  initializeSessionStartAtomically,
  mutateSessionControlInTransaction,
  listLiveModalSandboxLeaseAttributions,
  markSandboxRestoreVerifying,
  markWarmLeaseInstanceLost,
  persistDrainSnapshot as persistDrainSnapshotRaw,
  persistWarmSnapshot as persistWarmSnapshotRaw,
  previewColdLostLeaseInstanceBlockers,
  readWorkspaceArchiveCapturePreflight,
  recordWarmingSandboxCreated,
  releaseLeaseHolder,
  releaseWorkspaceArchiveCapture,
  replaceWorkspaceArchiveCaptureAfterProof,
  readActiveSandbox,
  readLease,
  readRecentSandboxRecoveryObservations,
  reconcileColdLostLeaseInstanceBlockers,
  retainWorkspaceMutationProcess,
  retainedProcessSettlementIdentity,
  SandboxRetainedProcessPromotionFencedError,
  SandboxWorkspaceMutationFencedError,
  SandboxWorkspaceMutationOutputRejectedError,
  setActiveSandbox,
  settleRetainedProcess,
  touchLeaseHolder,
  verifyWorkspaceMutationSettlement,
  withWorkspaceSessionActivityRls,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { RoutingSandboxSession } from "@opengeni/runtime";
import { workspaceArchiveObjectKey } from "@opengeni/contracts";
import {
  acquireSharedTestDatabase,
  recordTestRoleOwner,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { testSettings } from "@opengeni/testing/settings";
import {
  createSandboxLeaseActivities,
  sandboxLeaseTelemetryKey,
  type SweepModalOrphansFn,
  type TerminateBoxFn,
} from "../src/activities/sandbox-lease";
import {
  maybePersistWarmWorkspaceSnapshot,
  persistSandboxDeadlineRotationCheckpoint,
  sandboxLeaseHolderIdForAttempt,
} from "../src/sandbox-resume";
import type { ActivityServices } from "../src/activities/types";

const TEST_SANDBOX_CREATE_ADMISSION = {
  accountId: "test-account",
  workspaceId: "test-workspace",
  sandboxGroupId: "test-group",
  leaseId: "test-lease",
  leaseEpoch: 1,
  bounded: false,
};

const MODAL_PROVIDER_BINDING = {
  key: '{"version":1,"serverUrl":"https://modal.test","workspaceName":"opengeni-test","environment":"test"}',
  binding: {
    version: 1 as const,
    serverUrl: "https://modal.test",
    workspaceName: "opengeni-test",
    environment: "test",
  },
};

test("sandbox lease telemetry keys are stable, scoped, and contain no raw identifiers", () => {
  const workspaceId = "c77bf2b8-3d09-4963-a40d-30588f5139f7";
  const groupId = "9725b1c3-0d87-44a8-aa63-f6cbee2a1bc9";
  const key = sandboxLeaseTelemetryKey(workspaceId, groupId);

  expect(key).toMatch(/^slk_[0-9a-f]{32}$/);
  expect(key).toBe(sandboxLeaseTelemetryKey(workspaceId, groupId));
  expect(key).not.toContain(workspaceId);
  expect(key).not.toContain(groupId);
  expect(key).not.toBe(sandboxLeaseTelemetryKey(workspaceId, crypto.randomUUID()));
});

// Swap process.env for the duration of a getSettings() parse (mirrors the
// @opengeni/config test harness; getSettings reads process.env, not an arg).
function withEnv<T>(env: NodeJS.ProcessEnv, fn: () => T): T {
  const original = process.env;
  process.env = { ...env };
  try {
    return fn();
  } finally {
    process.env = original;
  }
}

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

async function acquireDatabase(): Promise<SharedTestDatabase | null> {
  const adminUrl = process.env.OPENGENI_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_TEST_POSTGRES_APP_URL;
  if (!adminUrl && !appUrl) {
    return await acquireSharedTestDatabase("worker-sandbox-lease");
  }
  if (!adminUrl || !appUrl) {
    throw new Error(
      "OPENGENI_TEST_POSTGRES_ADMIN_URL and OPENGENI_TEST_POSTGRES_APP_URL must be set together",
    );
  }
  const nativeAdmin = postgres(adminUrl, { max: 8 });
  return {
    admin: nativeAdmin,
    adminUrl,
    appUrl,
    release: async () => await nativeAdmin.end().catch(() => undefined),
  };
}

const REAPER_SETTINGS = testSettings({
  sandboxBackend: "local",
  webSearchEnabled: false,
  sandboxOwnershipEnabled: true,
  sandboxViewerHolderTtlMs: 90_000,
  sandboxIdleGraceMs: 45_000,
  sandboxLeaseReaperPeriodMs: 30_000,
});

// A lean ActivityServices the reaper actually reads from (db/settings/observability).
function reaperServices(
  settings: Settings = REAPER_SETTINGS,
  observability = createObservability(settings, { component: "worker-test" }),
): () => Promise<ActivityServices> {
  return async () => ({
    settings,
    db,
    bus: null as never,
    runtime: null as never,
    objectStorage: null,
    documentServices: null as never,
    observability,
    wakeSessionWorkflow: null,
  });
}

// A spy provider-terminate: records every (group, epoch) it was asked to stop.
function makeTerminateSpy(): {
  fn: TerminateBoxFn;
  calls: { group: string; epoch: number }[];
  persisted: { group: string; wrote: boolean }[];
} {
  const calls: { group: string; epoch: number }[] = [];
  const persisted: { group: string; wrote: boolean }[] = [];
  const fn: TerminateBoxFn = async (_settings, lease, _observability, persistArchive) => {
    calls.push({ group: lease.sandboxGroupId, epoch: lease.leaseEpoch });
    // Exercise the real epoch-fenced persist CAS against the live DB (the seam's
    // production order is resume -> persistWorkspace -> persistArchive -> stop).
    // A re-armed lease returns wrote:false and the production seam leaves the box
    // running; mirror that so the spy never colds a re-armed lease either.
    const archive = Buffer.from("TERMINATE_SPY_TEST_ARCHIVE").toString("base64");
    const { wrote } = await persistArchive(archive, archiveDescriptor(archive, 1_900_000_000_000));
    persisted.push({ group: lease.sandboxGroupId, wrote });
    return wrote;
  };
  return { fn, calls, persisted };
}

async function freshWorkspace(): Promise<{
  accountId: string;
  workspaceId: string;
  groupId: string;
}> {
  const [a] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const [w] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${a!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${w!.id}, ${a!.id})`;
  return { accountId: a!.id, workspaceId: w!.id, groupId: crypto.randomUUID() };
}

async function freshWarmSnapshotAttempt(ids: {
  accountId: string;
  workspaceId: string;
  sandboxGroupId?: string;
}): Promise<{
  sessionId: string;
  turnId: string;
  executionGeneration: number;
  attemptId: string;
  sandboxGroupId: string;
  holderId: `turn-attempt:${string}`;
}> {
  const session = await createSession(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    initialMessage: "persist this workspace",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    sandboxGroupId: ids.sandboxGroupId,
  });
  await initializeSessionStartAtomically(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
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
    dispatchId: `snapshot-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") {
    throw new Error(`Warm snapshot fixture did not claim its turn: ${claim.reason}`);
  }
  return {
    sessionId: session.id,
    turnId: claim.turn.id,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
    sandboxGroupId: session.sandboxGroupId,
    holderId: sandboxLeaseHolderIdForAttempt(attemptId),
  };
}

async function verifyPendingQuiescenceBlocks(
  ids: { accountId: string; workspaceId: string },
  attempt: Awaited<ReturnType<typeof freshWarmSnapshotAttempt>>,
  check: () => Promise<void>,
): Promise<void> {
  const [receipt] = await admin`insert into session_command_receipts (
    account_id,workspace_id,actor_type,actor_subject_id,action,target_session_id,
    target_turn_id,operation_key,canonical_request_hash) values (
    ${ids.accountId},${ids.workspaceId},'human','quiescence-fixture','session.queue.steer',
    ${attempt.sessionId},${attempt.turnId},${crypto.randomUUID()},'quiescence-fixture') returning id`;
  const [interruption] = await admin`insert into session_attempt_interruptions (
    account_id,workspace_id,session_id,operation_id,attempt_id,kind,control_revision,state)
    values (${ids.accountId},${ids.workspaceId},${attempt.sessionId},${receipt!.id},
      ${attempt.attemptId},'steer',1,'settled') returning id`;
  await check();
  await admin`delete from session_attempt_interruptions where id = ${interruption!.id}`;
  await admin`delete from session_command_receipts where id = ${receipt!.id}`;
  await admin`update session_turn_attempts set outcome = 'interrupted_recoverable' where id = ${attempt.attemptId}`;
  const [event] = await appendSessionEvents(db, ids.workspaceId, attempt.sessionId, [
    {
      type: "turn.recovery.requested",
      turnId: attempt.turnId,
      turnAttemptId: attempt.attemptId,
    },
  ]);
  await check();
  await admin`delete from session_events where id = ${event!.id}`;
  await admin`update session_turn_attempts set outcome = 'completed' where id = ${attempt.attemptId}`;
}

type LeaseFixture = {
  liveness: "cold" | "warming" | "warm" | "draining";
  refcount?: number;
  turnHolders?: number;
  viewerHolders?: number;
  leaseEpoch?: number;
  expiresInMs?: number; // relative to now(); negative = already lapsed
  instanceId?: string | null;
  backend?: string;
  resumeBackendId?: string | null;
  resumeState?: Record<string, unknown> | null;
};

// Insert a lease row directly (so we control liveness/expiry/refcount/epoch).
// NOTE: resume_state binds the JSON string CAST ::text::jsonb so it stores as a
// real jsonb OBJECT (matching production commitWarmingToWarm). A bare ::jsonb cast
// makes postgres.js send the param AS jsonb, wrapping the JS string into a jsonb
// STRING SCALAR — then the drain-persist path's jsonb_set/`-> key` treats it as a
// scalar (throws "cannot set path in scalar" / drops the envelope). ::text first
// forces a text param the server casts to a jsonb object.
async function insertLease(
  ids: { accountId: string; workspaceId: string; groupId: string },
  f: LeaseFixture,
): Promise<string> {
  const [row] = await admin<{ id: string }[]>`
    insert into sandbox_leases (
      account_id, workspace_id, sandbox_group_id, liveness, refcount,
      turn_holders, viewer_holders, instance_id, backend, lease_epoch,
      resume_backend_id, resume_state, expires_at
    ) values (
      ${ids.accountId}, ${ids.workspaceId}, ${ids.groupId}, ${f.liveness},
      ${f.refcount ?? 0}, ${f.turnHolders ?? 0}, ${f.viewerHolders ?? 0},
      ${f.instanceId ?? null}, ${f.backend ?? "local"}, ${f.leaseEpoch ?? 1},
      ${f.resumeBackendId ?? null},
      ${f.resumeState ? JSON.stringify(f.resumeState) : null}::text::jsonb,
      now() + (${String(f.expiresInMs ?? 60_000)} || ' milliseconds')::interval
    ) returning id`;
  return row!.id;
}

async function insertHolder(
  ids: { accountId: string; workspaceId: string },
  leaseId: string,
  kind: "turn" | "viewer" | "direct",
  holderId: string,
  heartbeatAgoMs: number,
  subjectId?: string,
): Promise<void> {
  await admin`
    insert into sandbox_lease_holders (
      account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at
    )
    values (${ids.accountId}, ${leaseId}, ${ids.workspaceId}, ${kind}, ${holderId}, ${subjectId ?? null},
            now() - (${String(heartbeatAgoMs)} || ' milliseconds')::interval)`;
}

function archiveDescriptor(archive: string, capturedAtMs: number) {
  const bytes = Buffer.from(archive, "base64");
  const archiveSha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return {
    version: 1 as const,
    revision: `wa1:${capturedAtMs}:${archiveSha256}`,
    archiveSha256,
    archiveBytes: bytes.length,
    capturedAt: new Date(capturedAtMs).toISOString(),
    workspace: {
      algorithm: "sha256" as const,
      sha256: archiveSha256,
      entryCount: 1,
      fileCount: 1,
      totalFileBytes: bytes.length,
    },
  };
}

async function persistDrainSnapshot(
  _db: Database,
  input: Omit<Parameters<typeof persistDrainSnapshotRaw>[1], "captureId">,
): ReturnType<typeof persistDrainSnapshotRaw> {
  const captureId = crypto.randomUUID();
  const claimed = await claimWorkspaceArchiveCapture(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sandboxGroupId: input.sandboxGroupId,
    captureId,
    expectedEpoch: input.expectedEpoch,
    expectedInstanceId: input.expectedInstanceId,
    liveness: "draining",
    captureTimeoutMs: 60_000,
    minIntervalMs: 0,
  });
  if (claimed.status !== "claimed") {
    throw new Error(`Drain capture fixture was not admitted: ${claimed.status}`);
  }
  try {
    return await persistDrainSnapshotRaw(db, { ...input, captureId } as Parameters<
      typeof persistDrainSnapshotRaw
    >[1]);
  } finally {
    await releaseWorkspaceArchiveCapture(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sandboxGroupId: input.sandboxGroupId,
      captureId,
      expectedEpoch: input.expectedEpoch,
      expectedInstanceId: input.expectedInstanceId,
    });
  }
}

async function persistWarmSnapshot(
  _db: Database,
  input: Omit<Parameters<typeof persistWarmSnapshotRaw>[1], "captureId"> & {
    holderId: string;
  },
): ReturnType<typeof persistWarmSnapshotRaw> {
  const [lease] = await admin<{ id: string }[]>`
    select id from sandbox_leases
    where workspace_id = ${input.workspaceId}
      and sandbox_group_id = ${input.sandboxGroupId}`;
  if (!lease) throw new Error("Warm capture fixture lease is missing");
  const [existingHolder] = await admin<{ present: boolean }[]>`
    select exists (
      select 1 from sandbox_lease_holders
      where lease_id = ${lease.id}
        and kind = 'turn'
        and holder_id = ${input.holderId}
    ) as present`;
  await admin`
    insert into sandbox_lease_holders (
      account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at
    ) values (
      ${input.accountId}, ${lease.id}, ${input.workspaceId}, 'turn',
      ${input.holderId}, ${input.sessionId}, now()
    )
    on conflict (lease_id, kind, holder_id)
      do update set last_heartbeat_at = now()`;
  const captureId = crypto.randomUUID();
  const claimed = await claimWorkspaceArchiveCapture(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sandboxGroupId: input.sandboxGroupId,
    captureId,
    expectedEpoch: input.expectedEpoch,
    expectedInstanceId: input.expectedInstanceId,
    liveness: "warm",
    captureTimeoutMs: 60_000,
    minIntervalMs: 0,
    warmAttempt: {
      sessionId: input.sessionId,
      turnId: input.turnId,
      attemptId: input.attemptId,
      holderId: input.holderId,
    },
  });
  if (claimed.status !== "claimed") {
    throw new Error(`Warm capture fixture was not admitted: ${claimed.status}`);
  }
  const { holderId: _holderId, ...persistInput } = input;
  try {
    return await persistWarmSnapshotRaw(db, { ...persistInput, captureId });
  } finally {
    await releaseWorkspaceArchiveCapture(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sandboxGroupId: input.sandboxGroupId,
      captureId,
      expectedEpoch: input.expectedEpoch,
      expectedInstanceId: input.expectedInstanceId,
    });
    if (!existingHolder?.present) {
      await admin`
        delete from sandbox_lease_holders
        where lease_id = ${lease.id}
          and kind = 'turn'
          and holder_id = ${input.holderId}`;
    }
  }
}

async function readRow(workspaceId: string, groupId: string) {
  const [r] = await admin`
    select liveness, refcount, turn_holders, viewer_holders, lease_epoch, instance_id
    from sandbox_leases where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
  return r as
    | {
        liveness: string;
        refcount: number;
        turn_holders: number;
        viewer_holders: number;
        lease_epoch: number;
        instance_id: string | null;
      }
    | undefined;
}

async function holderCount(
  workspaceId: string,
  groupId: string,
  kind: "turn" | "viewer",
): Promise<number> {
  const [r] = await admin<{ n: number }[]>`
    select count(*)::int as n from sandbox_lease_holders h
    join sandbox_leases l on l.id = h.lease_id
    where l.workspace_id = ${workspaceId} and l.sandbox_group_id = ${groupId} and h.kind = ${kind}`;
  return r!.n;
}

beforeAll(async () => {
  shared = await acquireDatabase();
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error(
        "[worker-sandbox-lease] OPENGENI_REQUIRE_REAL_DB=1 but the real PostgreSQL harness is unavailable",
      );
    }
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[worker-sandbox-lease] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
  // Earlier runs killed before their cleanup can leave a bypass role behind.
  await reapStaleBypassRoles(admin, shared.adminUrl);
}, 180_000);

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    /* noop */
  }
  await shared?.release();
}, 180_000);

describe("P1.3 reapSandboxLeases — the one global reaper (real lease + RLS, spied provider stop)", () => {
  test("ownership-off owner-death recovery attributes first, then ordinary draining stops the exact instance", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const identity = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
    };
    const acquired = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      ...identity,
      kind: "turn",
      holderId: "dead-create",
      backend: "modal",
      leaseTtlMs: 45000,
    });
    const operationId = crypto.randomUUID();
    await beginModalProviderCreate(db, {
      ...identity,
      expectedEpoch: acquired.lease.leaseEpoch,
      operationId,
      providerBindingKey: MODAL_PROVIDER_BINDING.key,
      rematerializationId: null,
      selectedRevision: null,
      imageId: "im-fixture",
      imageRef: null,
      appId: "ap-fixture",
      providerName: `opengeni-create-${operationId}`,
      requestSha256: "a".repeat(64),
    });
    await admin`update sandbox_leases set expires_at=now()-interval '1 hour',updated_at=now()-interval '1 hour'
      where workspace_id=${ids.workspaceId} and sandbox_group_id=${ids.groupId}`;
    await admin`update sandbox_lease_holders set last_heartbeat_at=now()-interval '1 hour' where workspace_id=${ids.workspaceId}`;
    let discovered = 0;
    const stopped: string[] = [];
    const activities = createSandboxLeaseActivities(
      reaperServices(testSettings({ sandboxBackend: "modal", sandboxOwnershipEnabled: false })),
      {
        findModalProviderCreateReceipt: async (_settings, attempt) => {
          expect(attempt.operationId).toBe(operationId);
          discovered++;
          return "sb-recovered-worker";
        },
        terminateBox: async (_settings, lease, _observability, persistArchive) => {
          const receipt = await persistArchive(null);
          if (receipt.wrote) stopped.push(lease.instanceId!);
          return receipt.wrote;
        },
      },
    );
    await activities.reapSandboxLeases();
    expect(discovered).toBe(1);
    expect(stopped).toHaveLength(0);
    expect((await readLease(db, ids.workspaceId, ids.groupId))!.instanceId).toBe(
      "sb-recovered-worker",
    );
    await activities.reapSandboxLeases();
    expect(stopped).toEqual(["sb-recovered-worker"]);
    expect((await readLease(db, ids.workspaceId, ids.groupId))!.liveness).toBe("cold");
  }, 60_000);

  test("a create whose outcome stayed unknown past the provider's maximum lifetime settles without discovery and restarts cold", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const identity = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
    };
    const acquired = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      ...identity,
      kind: "turn",
      holderId: "lost-reply",
      backend: "modal",
      leaseTtlMs: 45000,
    });
    const operationId = crypto.randomUUID();
    await beginModalProviderCreate(db, {
      ...identity,
      expectedEpoch: acquired.lease.leaseEpoch,
      operationId,
      providerBindingKey: MODAL_PROVIDER_BINDING.key,
      rematerializationId: null,
      selectedRevision: null,
      imageId: "im-fixture",
      imageRef: null,
      appId: "ap-fixture",
      providerName: `opengeni-create-${operationId}`,
      requestSha256: "d".repeat(64),
    });
    await admin.begin(async (tx) => {
      // Fixture only: record the create as started 26 hours ago.
      await tx`set local session_replication_role = replica`;
      await tx`update sandbox_leases set expires_at=now()-interval '1 hour',updated_at=now()-interval '1 hour',
        provider_create_attempt = jsonb_set(provider_create_attempt, '{startedAt}',
          to_jsonb(to_char((now() - interval '26 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
        where workspace_id=${ids.workspaceId} and sandbox_group_id=${ids.groupId}`;
    });
    await admin`update sandbox_lease_holders set last_heartbeat_at=now()-interval '1 hour' where workspace_id=${ids.workspaceId}`;
    let discovered = 0;
    const settings = testSettings({ sandboxBackend: "modal", sandboxOwnershipEnabled: false });
    const observability = createObservability(settings, { component: "worker-test" });
    const activities = createSandboxLeaseActivities(reaperServices(settings, observability), {
      findModalProviderCreateReceipt: async () => {
        discovered++;
        return null;
      },
      terminateBox: async () => true,
    });
    await activities.reapSandboxLeases();
    await activities.reapSandboxLeases();
    expect(discovered).toBe(0);
    const lease = (await readLease(db, ids.workspaceId, ids.groupId))!;
    expect(lease.providerCreateAttempt).toBeNull();
    expect(lease.liveness).toBe("cold");
    expect(lease.leaseEpoch).toBe(acquired.lease.leaseEpoch + 1);
    expect(await observability.prometheusMetrics()).toMatch(
      /opengeni_sandbox_modal_create_recovery_checks_total\{[^}]*outcome="settled_expired"[^}]*\} 1/,
    );
  }, 60_000);

  test("ownership-off keeps read-only inventory fresh without provider mutation", async () => {
    if (!available) return;
    const settings = testSettings({
      sandboxBackend: "local",
      webSearchEnabled: false,
      sandboxOwnershipEnabled: false,
      sandboxLeaseReaperPeriodMs: 30_000,
    });
    const observability = createObservability(settings, { component: "worker-test" });
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(
      reaperServices(settings, observability),
      { terminateBox: spy.fn },
    );

    const result = await reapSandboxLeases();
    const metrics = await observability.prometheusMetrics();

    expect(result.metered).toBe(0);
    expect(result.forceDrained).toBe(0);
    for (const domain of [
      "leases",
      "checkpoint_artifacts",
      "rotation_backlog",
      "retained_processes",
      "expired_drains",
    ]) {
      expect(metrics).toContain(
        `opengeni_sandbox_inventory_refresh_timestamp_seconds{domain="${domain}",`,
      );
    }
  });

  test("ownership-off refreshes bounded OpenSandbox Kubernetes inventory without provider mutation", async () => {
    if (!available) return;
    const settings = testSettings({
      sandboxBackend: "opensandbox",
      openSandboxBaseUrl: "http://opensandbox-server.opensandbox-system.svc.cluster.local",
      openSandboxApiKey: "test-key",
      openSandboxImage: `registry.example.com/opengeni@sha256:${"a".repeat(64)}`,
      openSandboxKubernetesInventoryNamespace: "opensandbox",
      webSearchEnabled: false,
      sandboxOwnershipEnabled: false,
      sandboxLeaseReaperPeriodMs: 30_000,
    });
    const observability = createObservability(settings, { component: "worker-test" });
    const spy = makeTerminateSpy();
    let inventoryReads = 0;
    const { reapSandboxLeases } = createSandboxLeaseActivities(
      reaperServices(settings, observability),
      {
        terminateBox: spy.fn,
        inspectOpenSandboxKubernetesInventory: async ({ namespace }) => {
          inventoryReads += 1;
          expect(namespace).toBe("opensandbox");
          return {
            batchSandboxPhases: {
              pending: 2,
              running: 3,
              pausing: 0,
              paused: 0,
              resuming: 0,
              failed: 1,
              unknown: 0,
            },
            workloadPodConditions: { pending: 2, image_pull: 1, unschedulable: 1 },
            cleanupStuck: 1,
            expirationOverdue: 1,
          };
        },
      },
    );

    await reapSandboxLeases();
    const metrics = await observability.prometheusMetrics();

    expect(inventoryReads).toBe(1);
    expect(spy.calls).toHaveLength(0);
    expect(metrics).toContain(
      'opengeni_sandbox_inventory_refresh_timestamp_seconds{domain="opensandbox_kubernetes",',
    );
    expect(metrics).toMatch(/opengeni_opensandbox_batchsandboxes\{[^}]*phase="running"[^}]*\} 3\b/);
    expect(metrics).toMatch(/opengeni_opensandbox_cleanup_stuck\{[^}]*\} 1\b/);
  });

  test("ownership-off still terminates drainable leases created by interaction attach", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    await insertLease(ids, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: 1,
      expiresInMs: -1_000,
      instanceId: "box-ownership-off-drain",
      backend: "local",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    const settings = testSettings({
      sandboxBackend: "local",
      webSearchEnabled: false,
      sandboxOwnershipEnabled: false,
      sandboxLeaseReaperPeriodMs: 30_000,
    });
    const observability = createObservability(settings, { component: "worker-test" });
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(
      reaperServices(settings, observability),
      { terminateBox: spy.fn },
    );
    const result = await reapSandboxLeases();
    expect(spy.calls).toContainEqual({ group: ids.groupId, epoch: 1 });
    expect(result.terminated).toBeGreaterThanOrEqual(1);
    expect((await readRow(ids.workspaceId, ids.groupId))?.liveness).toBe("cold");
  }, 60_000);

  test("reaping a chat's idle box during a turn on its Connected Machine leaves the machine selected", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const session = await createSession(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      initialMessage: "work on my desktop",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "selfhosted",
      sandboxGroupId: ids.groupId,
    });
    const enrollment = await createEnrollment(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      pubkey: `ed25519:${crypto.randomUUID()}`,
      exposure: "whole-machine",
      hasDisplay: true,
      allowScreenControl: true,
      os: "windows",
      arch: "x86_64",
    });
    const machine = await createSandbox(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      kind: "selfhosted",
      name: "desktop",
      enrollmentId: enrollment.id,
    });
    const moved = await setActiveSandbox(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      targetSandboxId: machine.id,
      expectedEpoch: session.activeEpoch,
    });
    expect(moved.swapped).toBe(true);
    await initializeSessionStartAtomically(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const claim = await claimSessionWorkForAttempt(db, ids.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `machine-turn-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("claimed");
    // The chat's own managed box, opened by a viewer, sits idle past its grace
    // while the turn works on the machine.
    await insertLease(ids, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: 1,
      expiresInMs: -1_000,
      instanceId: "box-idle-beside-machine",
      backend: "local",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: spy.fn,
    });

    await reapSandboxLeases();

    expect(spy.calls).toContainEqual({ group: ids.groupId, epoch: 1 });
    expect((await readRow(ids.workspaceId, ids.groupId))?.liveness).toBe("cold");
    // The turn keeps the machine: same pointer, same route epoch.
    expect(await readActiveSandbox(db, ids.workspaceId, session.id)).toMatchObject({
      activeSandboxId: machine.id,
      activeEpoch: moved.pointer!.activeEpoch,
    });
  }, 60_000);

  test("(1) one pass reaps stale holders and bounded subsequent passes terminate every due box", async () => {
    if (!available) return;
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: spy.fn,
    });

    // (a) a WARM lease with a single STALE viewer holder (heartbeat older than
    //     the viewer TTL) → the sweep reaps the holder, refcount→0, warm→draining.
    const staleViewer = await freshWorkspace();
    const wLease = await insertLease(staleViewer, {
      liveness: "warm",
      refcount: 1,
      viewerHolders: 1,
      leaseEpoch: 2,
      instanceId: "box-viewer",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    await insertHolder(staleViewer, wLease, "viewer", "viewer-stale", 120_000); // > 90s TTL

    // (b) a WARMING lease whose lease TTL has LAPSED before provider create
    //     returned (no instance_id) → reset to cold.
    const warmingDeath = await freshWorkspace();
    await insertLease(warmingDeath, {
      liveness: "warming",
      leaseEpoch: 1,
      expiresInMs: -1_000,
    });

    // (c) a WARMING lease whose lease TTL has LAPSED after provider create
    //     returned (instance_id recorded) → convert to drainable and terminate.
    const warmingCreated = await freshWorkspace();
    await insertLease(warmingCreated, {
      liveness: "warming",
      leaseEpoch: 4,
      expiresInMs: -1_000,
      instanceId: "box-warming-created",
      backend: "local",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });

    // (d) a DRAINING lease, refcount 0, grace ELAPSED → terminate + confirm cold.
    const drainable = await freshWorkspace();
    await insertLease(drainable, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: 5,
      expiresInMs: -1_000,
      instanceId: "box-drain",
      backend: "local",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });

    let terminated = (await reapSandboxLeases()).terminated;

    // The stale viewer holder is gone; that lease entered draining (refcount 0).
    expect(await holderCount(staleViewer.workspaceId, staleViewer.groupId, "viewer")).toBe(0);
    const viewerRow = await readRow(staleViewer.workspaceId, staleViewer.groupId);
    expect(viewerRow?.liveness).toBe("draining");
    expect(viewerRow?.refcount).toBe(0);

    // The warming-death row reset to cold.
    const warmingRow = await readRow(warmingDeath.workspaceId, warmingDeath.groupId);
    expect(warmingRow?.liveness).toBe("cold");
    expect(warmingRow?.instance_id).toBeNull();

    // Provider-facing teardown uses a configuration-derived bounded batch.
    // Consecutive Schedule fires must drain both due rows even if unrelated
    // global work consumes this sweep's capture capacity.
    for (let sweep = 0; sweep < 4; sweep += 1) {
      const warmingCreatedRow = await readRow(warmingCreated.workspaceId, warmingCreated.groupId);
      const drainRow = await readRow(drainable.workspaceId, drainable.groupId);
      if (warmingCreatedRow?.liveness === "cold" && drainRow?.liveness === "cold") break;
      terminated += (await reapSandboxLeases()).terminated;
    }

    // The post-create warming-death row kept its instance_id long enough for the
    // provider terminate seam, then went cold.
    expect(spy.calls.some((c) => c.group === warmingCreated.groupId && c.epoch === 5)).toBe(true);
    const warmingCreatedRow = await readRow(warmingCreated.workspaceId, warmingCreated.groupId);
    expect(warmingCreatedRow?.liveness).toBe("cold");
    expect(warmingCreatedRow?.instance_id).toBeNull();

    // The draining-past-grace box was terminated (spy called for its group/epoch)
    // and the lease went cold via confirmDrainCold.
    expect(spy.calls.some((c) => c.group === drainable.groupId && c.epoch === 5)).toBe(true);
    const drainRow = await readRow(drainable.workspaceId, drainable.groupId);
    expect(drainRow?.liveness).toBe("cold");
    expect(drainRow?.instance_id).toBeNull();
    expect(terminated).toBeGreaterThanOrEqual(2);
  }, 60_000);

  test("(1a) independent due boxes enter provider teardown concurrently", async () => {
    if (!available) return;
    const targets = await Promise.all([freshWorkspace(), freshWorkspace()]);
    for (const [index, ids] of targets.entries()) {
      await insertLease(ids, {
        liveness: "draining",
        refcount: 0,
        leaseEpoch: 9,
        expiresInMs: -1_000,
        instanceId: `box-concurrent-${index}`,
        backend: "local",
        resumeBackendId: "local",
        resumeState: { backendId: "local", sessionState: {} },
      });
    }
    let entered = 0;
    let releaseGate!: () => void;
    let bothEntered!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const concurrent = new Promise<void>((resolve) => {
      bothEntered = resolve;
    });
    const targetGroups = new Set(targets.map((ids) => ids.groupId));
    const terminateBox: TerminateBoxFn = async (
      _settings,
      lease,
      _observability,
      persistArchive,
    ) => {
      if (targetGroups.has(lease.sandboxGroupId)) {
        entered += 1;
        if (entered === targetGroups.size) bothEntered();
        await gate;
      }
      const archive = Buffer.from(`CONCURRENT_DRAIN_${lease.sandboxGroupId}`).toString("base64");
      return (await persistArchive(archive, archiveDescriptor(archive, Date.now()))).wrote;
    };
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox,
    });

    const run = reapSandboxLeases();
    await Promise.race([
      concurrent,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("drains did not overlap")), 2_000),
      ),
    ]);
    releaseGate();
    const result = await run;

    expect(entered).toBe(2);
    expect(result.terminated).toBeGreaterThanOrEqual(2);
    for (const ids of targets) {
      expect((await readRow(ids.workspaceId, ids.groupId))?.liveness).toBe("cold");
    }
  }, 60_000);

  test("(1a-rotation) a due zero-holder provider rotation drains in the same sweep", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    await insertLease(ids, {
      liveness: "warm",
      refcount: 0,
      leaseEpoch: 14,
      expiresInMs: 600_000,
      instanceId: "box-same-sweep-rotation",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-same-sweep-rotation" } },
      },
    });
    await admin`
      update sandbox_leases set
        provider_created_at = now() - interval '30 minutes',
        provider_deadline_at = now() + interval '30 minutes'
      where workspace_id = ${ids.workspaceId}
        and sandbox_group_id = ${ids.groupId}`;

    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: spy.fn,
    });
    const result = await reapSandboxLeases();

    expect(spy.calls).toContainEqual({ group: ids.groupId, epoch: 14 });
    expect(result.terminated).toBeGreaterThanOrEqual(1);
    expect((await readRow(ids.workspaceId, ids.groupId))?.liveness).toBe("cold");
  }, 60_000);

  test("(1b) persist-before-terminate: persistDrainSnapshot folds the /workspace archive onto the lease under the epoch fence", async () => {
    if (!available) return;
    // A draining lease carrying the production envelope shape (sessionState with
    // providerState). This is exactly the row the reaper persists onto BEFORE it
    // terminates (the seam's resume -> persistWorkspace -> persistArchive order).
    const ids = await freshWorkspace();
    // Grace NOT elapsed (positive expiry) so the GLOBAL cross-workspace reaper
    // sweep in sibling tests does not pick this leftover draining row up — we are
    // unit-testing persistDrainSnapshot directly, not via a sweep.
    await insertLease(ids, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: 7,
      expiresInMs: 600_000,
      instanceId: "box-persist",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: {
          providerState: { sandboxId: "sb-old" },
          workspaceReady: true,
        },
      },
    });
    // First persist: folds the archive, no prior snapshot to GC.
    const archive1 = Buffer.from('MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"im-1"}').toString(
      "base64",
    );
    const r1 = await persistDrainSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 7,
      expectedInstanceId: "box-persist",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive1,
      workspaceArchiveMeta: archiveDescriptor(archive1, 1_900_000_000_000),
    });
    expect(r1.wrote).toBe(true);
    // The archive is folded at resume_state.sessionState.workspaceArchive AND the
    // existing providerState sibling is preserved (resume-by-id still works).
    const [row1] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    const ss1 = (row1!.resume_state as any).sessionState;
    expect(ss1.workspaceArchive).toBe(archive1);
    expect(ss1.providerState.sandboxId).toBe("sb-old");
    expect(
      (await readLease(db, ids.workspaceId, ids.groupId))?.archiveCapture?.publishedAt,
    ).toBeInstanceOf(Date);

    // Epoch fence: a stale-epoch persist writes ZERO rows (wrote:false) so the
    // reaper leaves the (re-armed/superseded) box RUNNING — never terminates it.
    const r3 = await persistDrainSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 999,
      expectedInstanceId: "box-persist",
      expectedWorkspaceGeneration: 0,
      captureId: crypto.randomUUID(),
      workspaceArchive: archive1,
      workspaceArchiveMeta: archiveDescriptor(archive1, 1_900_000_001_000),
    });
    expect(r3.wrote).toBe(false);
  }, 60_000);

  test("object-storage tar refs complete the archive without inline base64", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    await insertLease(ids, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: 7,
      expiresInMs: 600_000,
      instanceId: "box-archive-ref",
      backend: "opensandbox",
      resumeBackendId: "opensandbox",
      resumeState: {
        backendId: "opensandbox",
        sessionState: {
          providerState: { sandboxId: "sb-ref" },
          workspaceReady: true,
        },
      },
    });
    const archive1 = Buffer.from("portable-tar-bytes-v1").toString("base64");
    const meta1 = archiveDescriptor(archive1, 1_900_000_000_000);
    const ref1 = {
      schema: "sandbox_archive_object_v1" as const,
      key: workspaceArchiveObjectKey({
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        revision: meta1.revision,
      }),
      sha256: meta1.archiveSha256,
      bytes: meta1.archiveBytes,
      backend: "s3-compatible",
    };
    const r1 = await persistDrainSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 7,
      expectedInstanceId: "box-archive-ref",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive1,
      workspaceArchiveMeta: meta1,
      workspaceArchiveRef: ref1,
    });
    expect(r1.wrote).toBe(true);
    const [row1] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    const ss1 = (row1!.resume_state as any).sessionState;
    expect(ss1.workspaceArchive).toBeUndefined();
    expect(ss1.workspaceArchiveRef).toEqual(ref1);
    expect(ss1.workspaceArchiveMeta).toEqual(meta1);
    const lease = await readLease(db, ids.workspaceId, ids.groupId);
    expect(lease?.archiveGeneration).toBe(0);
    expect(lease?.archiveComplete).toBe(true);
    expect(JSON.stringify(row1!.resume_state)).not.toContain(archive1);
  });

  test("warm persist rotates object-storage tar refs without inline bytes", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    const leaseIds = { ...ids, groupId: attempt.sandboxGroupId };
    await insertLease(leaseIds, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 5,
      expiresInMs: 600_000,
      instanceId: "box-warm-ref",
      backend: "opensandbox",
      resumeBackendId: "opensandbox",
      resumeState: {
        backendId: "opensandbox",
        sessionState: {
          providerState: { sandboxId: "sb-warm-ref" },
          workspaceReady: true,
        },
      },
    });
    const t0 = 1_900_000_000_000;
    const archive1 = Buffer.from("warm-tar-v1").toString("base64");
    const meta1 = archiveDescriptor(archive1, t0);
    const ref1 = {
      schema: "sandbox_archive_object_v1" as const,
      key: workspaceArchiveObjectKey({
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: attempt.sandboxGroupId,
        revision: meta1.revision,
      }),
      sha256: meta1.archiveSha256,
      bytes: meta1.archiveBytes,
      backend: "s3-compatible",
    };
    const r1 = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      expectedEpoch: 5,
      expectedInstanceId: "box-warm-ref",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive1,
      workspaceArchiveMeta: meta1,
      workspaceArchiveRef: ref1,
      minIntervalMs: 0,
      capturedAtMs: t0,
    });
    expect(r1.wrote).toBe(true);
    const archive2 = Buffer.from("warm-tar-v2").toString("base64");
    const meta2 = archiveDescriptor(archive2, t0 + 1_000);
    const ref2 = {
      schema: "sandbox_archive_object_v1" as const,
      key: workspaceArchiveObjectKey({
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: attempt.sandboxGroupId,
        revision: meta2.revision,
      }),
      sha256: meta2.archiveSha256,
      bytes: meta2.archiveBytes,
      backend: "s3-compatible",
    };
    const r2 = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      expectedEpoch: 5,
      expectedInstanceId: "box-warm-ref",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive2,
      workspaceArchiveMeta: meta2,
      workspaceArchiveRef: ref2,
      minIntervalMs: 0,
      capturedAtMs: t0 + 1_000,
    });
    expect(r2.wrote).toBe(true);
    const [row] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${attempt.sandboxGroupId}`;
    const ss = (row!.resume_state as any).sessionState;
    expect(ss.workspaceArchive).toBeUndefined();
    expect(ss.workspaceArchivePrev).toBeUndefined();
    expect(ss.workspaceArchiveRef).toEqual(ref2);
    expect(ss.workspaceArchivePrevRef).toEqual(ref1);
    expect(JSON.stringify(row!.resume_state)).not.toContain(archive1);
    expect(JSON.stringify(row!.resume_state)).not.toContain(archive2);
  });

  test("warm persist accepts an object-storage ref without inline bytes", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    await insertLease(
      { ...ids, groupId: attempt.sandboxGroupId },
      {
        liveness: "warm",
        refcount: 1,
        turnHolders: 1,
        leaseEpoch: 5,
        expiresInMs: 600_000,
        instanceId: "box-ref-only",
        backend: "opensandbox",
        resumeBackendId: "opensandbox",
        resumeState: {
          backendId: "opensandbox",
          sessionState: {
            providerState: { sandboxId: "sb-ref-only" },
            workspaceReady: true,
          },
        },
      },
    );
    const archive = Buffer.from("ref-only-tar").toString("base64");
    const meta = archiveDescriptor(archive, 1_900_000_000_000);
    const ref = {
      schema: "sandbox_archive_object_v1" as const,
      key: workspaceArchiveObjectKey({
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: attempt.sandboxGroupId,
        revision: meta.revision,
      }),
      sha256: meta.archiveSha256,
      bytes: meta.archiveBytes,
      backend: "s3-compatible",
    };
    const result = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      expectedEpoch: 5,
      expectedInstanceId: "box-ref-only",
      expectedWorkspaceGeneration: 0,
      workspaceArchiveMeta: meta,
      workspaceArchiveRef: ref,
      minIntervalMs: 0,
      capturedAtMs: 1_900_000_000_000,
    });
    expect(result.wrote).toBe(true);
    const [row] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${attempt.sandboxGroupId}`;
    const ss = (row!.resume_state as { sessionState?: Record<string, unknown> }).sessionState;
    expect(ss?.workspaceArchive).toBeUndefined();
    expect(ss?.workspaceArchiveRef).toEqual(ref);
    expect(JSON.stringify(row!.resume_state)).not.toContain(archive);
  });

  test("warm persist fails closed when inline bytes disagree with the object ref", async () => {
    const accountId = "11111111-1111-4111-8111-111111111111";
    const workspaceId = "22222222-2222-4222-8222-222222222222";
    const sandboxGroupId = "33333333-3333-4333-8333-333333333333";
    const archive = Buffer.from("left-bytes").toString("base64");
    // Keep the locator and descriptor valid together so this exercises the
    // independent inline-byte comparison, not descriptor/ref validation.
    const meta = archiveDescriptor(
      Buffer.from("right-bytes").toString("base64"),
      1_900_000_000_000,
    );
    await expect(
      persistWarmSnapshotRaw(db, {
        accountId,
        workspaceId,
        sessionId: "44444444-4444-4444-8444-444444444444",
        turnId: "55555555-5555-4555-8555-555555555555",
        attemptId: "66666666-6666-4666-8666-666666666666",
        sandboxGroupId,
        expectedEpoch: 5,
        expectedInstanceId: "box-mismatch",
        expectedWorkspaceGeneration: 0,
        captureId: "77777777-7777-4777-8777-777777777777",
        workspaceArchive: archive,
        workspaceArchiveMeta: meta,
        workspaceArchiveRef: {
          schema: "sandbox_archive_object_v1",
          key: workspaceArchiveObjectKey({
            accountId,
            workspaceId,
            sandboxGroupId,
            revision: meta.revision,
          }),
          sha256: meta.archiveSha256,
          bytes: meta.archiveBytes,
          backend: "s3-compatible",
        },
        minIntervalMs: 0,
        capturedAtMs: 1_900_000_000_000,
      }),
    ).rejects.toThrow(/disagree/);
  });

  test("(1b-recovery) published capture resumes teardown immediately without recapture or claim replacement", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const observability = createObservability(REAPER_SETTINGS, { component: "worker-test" });
    const epoch = 12;
    const instanceId = "box-published-recovery";
    const operationId = crypto.randomUUID();
    await insertLease(ids, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: epoch,
      expiresInMs: -1_000,
      instanceId,
      backend: "local",
      resumeBackendId: "local",
      resumeState: {
        backendId: "local",
        sessionState: { providerState: { workspaceRootPath: instanceId } },
      },
    });
    const claimed = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId: operationId,
      operationId,
      attempt: 1,
      expectedEpoch: epoch,
      expectedInstanceId: instanceId,
      liveness: "draining",
      captureTimeoutMs: 120_000,
      minIntervalMs: 0,
    });
    expect(claimed.status).toBe("claimed");
    const archive = Buffer.from("PUBLISHED_RECOVERY_ARCHIVE").toString("base64");
    expect(
      (
        await persistDrainSnapshotRaw(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.groupId,
          expectedEpoch: epoch,
          expectedInstanceId: instanceId,
          expectedWorkspaceGeneration: 0,
          captureId: operationId,
          workspaceArchive: archive,
          workspaceArchiveMeta: archiveDescriptor(archive, Date.now()),
        })
      ).wrote,
    ).toBe(true);

    let persistCalls = 0;
    let observedDisposition: string | undefined;
    const terminateBox: TerminateBoxFn = async (
      _settings,
      _lease,
      _observability,
      _persistArchive,
      _providerCaptureRequestId,
      disposition,
    ) => {
      observedDisposition = disposition;
      persistCalls += 0;
      return { terminated: true, providerMissingBeforeCapture: false };
    };
    const { drainSandboxLease } = createSandboxLeaseActivities(
      reaperServices(REAPER_SETTINGS, observability),
      { terminateBox },
    );
    const result = await drainSandboxLease({
      target: {
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        instanceId,
        leaseEpoch: epoch,
      },
      timeoutClass: "fast",
      snapshotTimeoutMs: 60_000,
      captureTimeoutMs: 120_000,
      operationId,
    });

    expect(result.status).toBe("terminated");
    expect(observedDisposition).toBe("archive_published");
    expect(persistCalls).toBe(0);
    expect((await readLease(db, ids.workspaceId, ids.groupId))?.liveness).toBe("cold");
    expect(await observability.prometheusMetrics()).not.toContain(
      "opengeni_sandbox_provider_missing_before_capture_total",
    );
  }, 60_000);

  test("(1b-recovery-gone) a published drain whose Modal box is already gone commits cold on the next tick", async () => {
    // Production regression (OpenGeniSandboxDrainExpiredLong): an earlier
    // attempt published the workspace capture but never stopped the box; by
    // the next attempt the box was gone. Resume-by-id reported NotFound before
    // any stop cutoff was stamped, and the drain threw on every tick, keeping
    // the lease draining (and fenced) forever.
    if (!available) return;
    const ids = await freshWorkspace();
    const observability = createObservability(REAPER_SETTINGS, { component: "worker-test" });
    const epoch = 12;
    const instanceId = "box-published-gone";
    const operationId = crypto.randomUUID();
    await insertLease(ids, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: epoch,
      expiresInMs: -1_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: {
          providerState: { sandboxId: instanceId, workspacePersistence: "snapshot_filesystem" },
        },
      },
    });
    await admin`update sandbox_leases set last_meter_at = now() - interval '10 minutes'
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.groupId}`;
    const claimed = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId: operationId,
      operationId,
      attempt: 1,
      expectedEpoch: epoch,
      expectedInstanceId: instanceId,
      liveness: "draining",
      captureTimeoutMs: 120_000,
      minIntervalMs: 0,
      providerReplaySafe: true,
      takeoverSafe: true,
    });
    expect(claimed.status).toBe("claimed");
    const archive = Buffer.from("PUBLISHED_BEFORE_BOX_VANISHED").toString("base64");
    expect(
      (
        await persistDrainSnapshotRaw(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.groupId,
          expectedEpoch: epoch,
          expectedInstanceId: instanceId,
          expectedWorkspaceGeneration: 0,
          captureId: operationId,
          workspaceArchive: archive,
          workspaceArchiveMeta: archiveDescriptor(archive, Date.now()),
        })
      ).wrote,
    ).toBe(true);

    const goneClient = {
      backendId: "modal",
      async deserializeSessionState(state: Record<string, unknown>) {
        return { ...state };
      },
      async resume(): Promise<never> {
        const error = new Error(`Sandbox ${instanceId} was not found`);
        Object.assign(error, { status: 404, code: "NOT_FOUND" });
        throw error;
      },
      async resumeExact(): Promise<never> {
        return await this.resume();
      },
    };
    // The real terminate seam; only the provider client is replaced. (The
    // `terminateBox` test seam stamps the stop cutoff itself, which hid this.)
    const { drainSandboxLease } = createSandboxLeaseActivities(
      reaperServices(REAPER_SETTINGS, observability),
      { createClientForBackend: (() => goneClient) as never },
    );
    const result = await drainSandboxLease({
      target: {
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        instanceId,
        leaseEpoch: epoch,
      },
      timeoutClass: "fast",
      snapshotTimeoutMs: 60_000,
      captureTimeoutMs: 120_000,
      operationId: crypto.randomUUID(),
    });

    expect(result.status).toBe("terminated");
    const cold = await readLease(db, ids.workspaceId, ids.groupId);
    expect(cold?.liveness).toBe("cold");
    expect(cold?.instanceId).toBeNull();
    expect(cold?.leaseEpoch).toBe(epoch + 1);
    // The capture was published before the box vanished: the workspace is
    // restorable, never recorded as lost.
    expect(cold?.recovery.archive.status).toBe("available");
    expect(cold?.recovery.restore.status).toBe("pending");
    expect(cold?.recovery.provider.status).not.toBe("missing");
    expect(await observability.prometheusMetrics()).not.toContain(
      "opengeni_sandbox_provider_missing_before_capture_total",
    );
    expect(await observability.prometheusMetrics()).toMatch(
      /opengeni_sandbox_provider_gone_after_save_total\{backend="modal"[^}]*\} 1\n/,
    );
    // No attempt recorded a stop cutoff: the box's unknown end after its last
    // meter tick is not charged.
    const warm = await admin<{ n: number }[]>`select count(*)::int as n from usage_events
      where workspace_id = ${ids.workspaceId}
        and source_resource_id = ${`${ids.groupId}:${epoch}`}
        and event_type in ('sandbox.warm_seconds', 'sandbox.warm_cost')`;
    expect(warm[0]?.n).toBe(0);
  }, 60_000);

  test("(1b-recovery-replay) a replay-safe Modal capture replaces a dead unexpired activity immediately", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const epoch = 13;
    const instanceId = "box-ready-recovery";
    await insertLease(ids, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: epoch,
      expiresInMs: -1_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: {
          providerState: { sandboxId: instanceId, workspacePersistence: "snapshot_filesystem" },
        },
      },
    });
    const priorOperationId = crypto.randomUUID();
    const priorClaim = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId: priorOperationId,
      operationId: priorOperationId,
      attempt: 1,
      expectedEpoch: epoch,
      expectedInstanceId: instanceId,
      liveness: "draining",
      captureTimeoutMs: 120_000,
      minIntervalMs: 0,
      providerReplaySafe: true,
      takeoverSafe: true,
    });
    expect(priorClaim.status).toBe("claimed");
    if (priorClaim.status !== "claimed") throw new Error("Modal capture was not claimed");

    let probes = 0;
    let captured = 0;
    const { drainSandboxLease } = createSandboxLeaseActivities(reaperServices(), {
      probeDrainableProvider: async () => {
        probes += 1;
        return "ready";
      },
      terminateBox: async (
        _settings,
        _lease,
        _observability,
        persistArchive,
        providerCaptureRequestId,
        disposition,
      ) => {
        expect(disposition).toBe("capture_required");
        expect(providerCaptureRequestId).toBe(priorClaim.claim.providerRequestId);
        captured += 1;
        const archive = Buffer.from("READY_RECOVERY_ARCHIVE").toString("base64");
        return (await persistArchive(archive, archiveDescriptor(archive, Date.now()))).wrote;
      },
    });
    const result = await drainSandboxLease({
      target: {
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        instanceId,
        leaseEpoch: epoch,
      },
      timeoutClass: "fast",
      snapshotTimeoutMs: 60_000,
      captureTimeoutMs: 120_000,
      operationId: crypto.randomUUID(),
    });

    expect(result.status).toBe("terminated");
    // Modal's caller-owned snapshot id is provider-idempotent. A recovered
    // activity can replay it immediately; command readiness cannot prove a
    // timed-out snapshot RPC has settled and is intentionally not consulted.
    expect(probes).toBe(0);
    expect(captured).toBe(1);
    expect((await readLease(db, ids.workspaceId, ids.groupId))?.liveness).toBe("cold");
  }, 60_000);

  for (const backend of ["local", "docker"] as const) {
    test(`(1b-recovery-host) ${backend} capture failure preserves admission fencing and exact successor lineage through publication`, async () => {
      if (!available) return;
      const ids = await freshWorkspace();
      const instanceId = `box-${backend}-capture-failure`;
      const epoch = 15;
      await insertLease(ids, {
        liveness: "draining",
        leaseEpoch: epoch,
        expiresInMs: -1_000,
        instanceId,
        backend,
        resumeBackendId: backend,
        resumeState: {
          backendId: backend,
          sessionState: {
            providerState:
              backend === "local" ? { workspaceRootPath: instanceId } : { containerId: instanceId },
          },
        },
      });
      const target = {
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        instanceId,
        leaseEpoch: epoch,
      };
      const input = {
        target,
        timeoutClass: "fast" as const,
        snapshotTimeoutMs: 60_000,
        captureTimeoutMs: 120_000,
      };
      let providerLive = true;
      let captureCalls = 0;
      let stopCalls = 0;
      let providerRequestId: string | undefined;
      let priorCaptureId: string | undefined;
      let successorCaptureId: string | undefined;
      const assertAdmissionFenced = async () => {
        const arrival = await acquireLease(db, {
          computePolicy: "unbounded_test_fixture",
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.groupId,
          kind: "viewer",
          holderId: `viewer-${backend}-during-capture`,
          backend,
          leaseTtlMs: 60_000,
        });
        expect(arrival).toMatchObject({ role: "fenced", reason: "capture_in_progress" });
      };
      const terminateBox: TerminateBoxFn = async (
        _settings,
        lease,
        _observability,
        persistArchive,
        requestId,
        disposition,
      ) => {
        expect(providerLive).toBe(true);
        expect(lease.instanceId).toBe(instanceId);
        expect(lease.leaseEpoch).toBe(epoch);
        const current = await readLease(db, ids.workspaceId, ids.groupId);
        expect(current?.liveness).toBe("draining");
        await assertAdmissionFenced();
        if (captureCalls === 0) {
          expect(disposition).toBe("capture_required");
          providerRequestId = requestId;
          priorCaptureId = current?.archiveCapture?.id;
          expect(priorCaptureId).toBeTruthy();
          expect(current?.archiveCapture).toMatchObject({
            providerRequestId: requestId,
            takeoverSafe: true,
            providerReplaySafe: false,
          });
          captureCalls += 1;
          throw new Error("synthetic host capture failed before publication");
        }
        expect(requestId).toBe(providerRequestId);
        expect(current?.archiveCapture?.providerRequestId).toBe(providerRequestId);
        if (captureCalls === 1) {
          expect(disposition).toBe("capture_required");
          successorCaptureId = current?.archiveCapture?.id;
          expect(successorCaptureId).toBeTruthy();
          expect(successorCaptureId).not.toBe(priorCaptureId);
          captureCalls += 1;
          const archive = Buffer.from(`${backend} verified successor archive`).toString("base64");
          expect(
            (await persistArchive(archive, archiveDescriptor(archive, Date.now()))).wrote,
          ).toBe(true);
          const published = await readLease(db, ids.workspaceId, ids.groupId);
          expect(published?.archiveCapture?.publishedAt).toBeTruthy();
          expect(published?.archiveComplete).toBe(true);
          await assertAdmissionFenced();
          // Publication succeeded but teardown did not. Its durable claim must
          // survive this interruption, too; never manually remove the fence.
          throw new Error("synthetic interruption after verified publication");
        }
        expect(disposition).toBe("archive_published");
        expect(current?.archiveCapture?.id).toBe(successorCaptureId);
        expect(current?.archiveCapture?.publishedAt).toBeTruthy();
        stopCalls += 1;
        providerLive = false;
        return { terminated: true, providerMissingBeforeCapture: false };
      };
      const { drainSandboxLease } = createSandboxLeaseActivities(reaperServices(), {
        terminateBox,
        probeDrainableProvider: async () => {
          throw new Error("readiness is not capture settlement proof");
        },
      });
      await expect(
        drainSandboxLease({ ...input, operationId: crypto.randomUUID() }),
      ).rejects.toThrow("synthetic host capture failed before publication");
      const failed = await readLease(db, ids.workspaceId, ids.groupId);
      expect(failed).toMatchObject({
        liveness: "draining",
        instanceId,
        leaseEpoch: epoch,
        archiveComplete: false,
        archiveCapture: { id: priorCaptureId, providerRequestId, publishedAt: null },
      });
      expect(providerLive).toBe(true);
      expect(stopCalls).toBe(0);
      await assertAdmissionFenced();

      await expect(
        drainSandboxLease({ ...input, operationId: crypto.randomUUID() }),
      ).rejects.toThrow("synthetic interruption after verified publication");
      expect(providerLive).toBe(true);
      expect(stopCalls).toBe(0);
      await assertAdmissionFenced();
      expect(await drainSandboxLease({ ...input, operationId: crypto.randomUUID() })).toEqual({
        status: "terminated",
      });
      expect(captureCalls).toBe(2);
      expect(stopCalls).toBe(1);
      expect(providerLive).toBe(false);
      expect(await readLease(db, ids.workspaceId, ids.groupId)).toMatchObject({
        liveness: "cold",
        archiveCapture: null,
        archiveComplete: true,
      });
    }, 60_000);
  }

  test("(1b-recovery-directory) Modal directory capture waits for predecessor cleanup before retry", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const epoch = 14;
    const instanceId = "box-directory-recovery";
    await insertLease(ids, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: epoch,
      expiresInMs: -1_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: {
          providerState: { sandboxId: instanceId, workspacePersistence: "snapshot_directory" },
        },
      },
    });
    const priorOperationId = crypto.randomUUID();
    const priorClaim = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId: priorOperationId,
      operationId: priorOperationId,
      attempt: 1,
      expectedEpoch: epoch,
      expectedInstanceId: instanceId,
      liveness: "draining",
      captureTimeoutMs: 120_000,
      minIntervalMs: 0,
    });
    expect(priorClaim.status).toBe("claimed");
    if (priorClaim.status !== "claimed") throw new Error("Modal directory capture was not claimed");
    expect(priorClaim.claim.providerReplaySafe).toBe(false);

    let providerCalls = 0;
    const { drainSandboxLease } = createSandboxLeaseActivities(reaperServices(), {
      probeDrainableProvider: async () => {
        providerCalls += 1;
        return "ready";
      },
      terminateBox: async () => {
        providerCalls += 1;
        return { terminated: true, providerMissingBeforeCapture: false };
      },
    });
    await expect(
      drainSandboxLease({
        target: {
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.groupId,
          instanceId,
          leaseEpoch: epoch,
        },
        timeoutClass: "fast",
        snapshotTimeoutMs: 60_000,
        captureTimeoutMs: 120_000,
        operationId: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/still within its recovery window/);
    expect(providerCalls).toBe(0);
    expect((await readLease(db, ids.workspaceId, ids.groupId))?.liveness).toBe("draining");
  }, 60_000);

  test("(1b-warm) persistWarmSnapshot folds a MID-SESSION snapshot onto a WARM lease: atomic throttle, epoch fence, liveness guard", async () => {
    if (!available) return;
    // The warm sibling of (1b): a turn HOLDS the live box and folds a snapshot
    // without draining anything (sandbox-file-persistence, mid-session tier).
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 5,
      expiresInMs: 600_000,
      instanceId: "box-warm-persist",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: {
          providerState: { sandboxId: "sb-warm" },
          workspaceReady: true,
        },
      },
    });
    // Explicit capture clocks so ordering is deterministic (persistWarmSnapshot
    // orders by capture-initiation, not wall-clock-of-call).
    const t0 = 1_900_000_000_000;
    // First warm persist: folds archive + workspaceArchiveAt; providerState preserved.
    const archive1 = Buffer.from('MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"im-w1"}').toString(
      "base64",
    );
    const r1 = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 5,
      expectedInstanceId: "box-warm-persist",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive1,
      workspaceArchiveMeta: archiveDescriptor(archive1, t0),
      minIntervalMs: 60_000,
      capturedAtMs: t0,
    });
    expect(r1.wrote).toBe(true);
    expect(r1.throttled).toBe(false);
    const [row1] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    const ss1 = (row1!.resume_state as any).sessionState;
    expect(ss1.workspaceArchive).toBe(archive1);
    expect(Number.isFinite(Date.parse(ss1.workspaceArchiveAt))).toBe(true);
    expect(ss1.providerState.sandboxId).toBe("sb-warm");

    // Immediate second persist inside the interval: ATOMIC throttle skips it.
    const archive2 = Buffer.from('MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"im-w2"}').toString(
      "base64",
    );
    const r2 = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 5,
      expectedInstanceId: "box-warm-persist",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive2,
      workspaceArchiveMeta: archiveDescriptor(archive2, t0 + 1_000),
      minIntervalMs: 60_000,
      capturedAtMs: t0 + 1_000,
    });
    expect(r2.wrote).toBe(false);
    expect(r2.throttled).toBe(true);

    // MONOTONIC guard: a capture that STARTED at/before the stored archive's
    // capture is stale (the bounded-wait race — a slow heartbeat capture landing
    // after a fresher turn-end one) and is a no-op: no overwrite, no throttle-clock
    // advance, nothing to GC.
    const staleArchive = Buffer.from(
      'MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"im-stale"}',
    ).toString("base64");
    const rStale = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 5,
      expectedInstanceId: "box-warm-persist",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: staleArchive,
      workspaceArchiveMeta: archiveDescriptor(staleArchive, t0 - 5_000),
      minIntervalMs: 0,
      capturedAtMs: t0 - 5_000,
    });
    expect(rStale.wrote).toBe(false);
    expect(rStale.superseded).toBe(true);
    const [rowStale] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    expect((rowStale!.resume_state as any).sessionState.workspaceArchive).toBe(archive1);

    // Interval 0 = always write and retains a two-deep restore fallback.
    const r3 = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 5,
      expectedInstanceId: "box-warm-persist",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive2,
      workspaceArchiveMeta: archiveDescriptor(archive2, t0 + 2_000),
      minIntervalMs: 0,
      capturedAtMs: t0 + 2_000,
    });
    expect(r3.wrote).toBe(true);
    const [row3] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    const ss3 = (row3!.resume_state as any).sessionState;
    expect(ss3.workspaceArchive).toBe(archive2);
    expect(ss3.workspaceArchivePrev).toBe(archive1);

    const archive3 = Buffer.from('MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"im-w3"}').toString(
      "base64",
    );
    const r3b = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 5,
      expectedInstanceId: "box-warm-persist",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive3,
      workspaceArchiveMeta: archiveDescriptor(archive3, t0 + 3_000),
      minIntervalMs: 0,
      capturedAtMs: t0 + 3_000,
    });
    expect(r3b.wrote).toBe(true);
    const [row3b] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    const ss3b = (row3b!.resume_state as any).sessionState;
    expect(ss3b.workspaceArchive).toBe(archive3);
    expect(ss3b.workspaceArchivePrev).toBe(archive2);

    // Epoch fence: a stale-epoch persist writes ZERO rows.
    const r4 = await persistWarmSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 999,
      expectedInstanceId: "box-warm-persist",
      expectedWorkspaceGeneration: 0,
      captureId: crypto.randomUUID(),
      workspaceArchive: archive1,
      workspaceArchiveMeta: archiveDescriptor(archive1, t0 + 4_000),
      minIntervalMs: 0,
      capturedAtMs: t0 + 4_000,
    });
    expect(r4.wrote).toBe(false);
    expect(r4.throttled).toBe(false);

    // Liveness guard: a draining lease is the REAPER's to persist (drain seam),
    // never the warm path's — zero rows written.
    await admin`update sandbox_leases set liveness = 'draining', refcount = 0, turn_holders = 0 where sandbox_group_id = ${ids.groupId}`;
    const r5 = await persistWarmSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 5,
      expectedInstanceId: "box-warm-persist",
      expectedWorkspaceGeneration: 0,
      captureId: crypto.randomUUID(),
      workspaceArchive: archive1,
      workspaceArchiveMeta: archiveDescriptor(archive1, t0 + 5_000),
      minIntervalMs: 0,
      capturedAtMs: t0 + 5_000,
    });
    expect(r5.wrote).toBe(false);
  }, 60_000);

  test("(1b-warm-control) a committed attempt interruption fences a late warm snapshot", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 6,
      expiresInMs: 600_000,
      instanceId: "box-warm-control-fence",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: { backendId: "modal", sessionState: { workspaceReady: true } },
    });
    const paused = await withWorkspaceSessionActivityRls(db, ids.workspaceId, (scopedDb) =>
      mutateSessionControlInTransaction(scopedDb, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        actor: { type: "human", subjectId: "snapshot-control-test" },
        operationKey: crypto.randomUUID(),
        action: "pause",
        reason: "prove warm snapshot control fence",
      }),
    );
    expect(paused.interruptionCount).toBe(1);

    const fenced = await persistWarmSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 6,
      expectedInstanceId: "box-warm-control-fence",
      expectedWorkspaceGeneration: 0,
      captureId: crypto.randomUUID(),
      workspaceArchive: Buffer.from("must-not-land").toString("base64"),
      workspaceArchiveMeta: archiveDescriptor(
        Buffer.from("must-not-land").toString("base64"),
        Date.now(),
      ),
      minIntervalMs: 0,
    });
    expect(fenced).toMatchObject({ wrote: false, superseded: true });
    const [row] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    expect((row!.resume_state as any).sessionState.workspaceArchive).toBeUndefined();
  }, 60_000);

  test("(1b-generation) exact group admission invalidates stale capture and preserves the bounded checkpoint interval while dirty", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 9,
      expiresInMs: 600_000,
      instanceId: "box-generation",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: {
          providerState: { sandboxId: "box-generation" },
          workspaceReady: true,
        },
      },
    });

    const t0 = 1_905_000_000_000;
    const archive0 = Buffer.from("generation-zero").toString("base64");
    const descriptor0 = archiveDescriptor(archive0, t0);
    const first = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      expectedInstanceId: "box-generation",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive0,
      workspaceArchiveMeta: descriptor0,
      minIntervalMs: 60_000,
      capturedAtMs: t0,
    });
    expect(first).toMatchObject({ wrote: true, throttled: false });

    const missingHolder = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      expectedInstanceId: "box-generation",
      operation: "missingHolder",
    }).catch((error) => error);
    expect(missingHolder).toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect((missingHolder as SandboxWorkspaceMutationFencedError).code).toBe("holder_fenced");

    const wrongHolderId = sandboxLeaseHolderIdForAttempt(crypto.randomUUID());
    await insertHolder(ids, leaseId, "turn", wrongHolderId, 0, attempt.sessionId);
    const wrongHolder = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      expectedInstanceId: "box-generation",
      operation: "wrongHolder",
    }).catch((error) => error);
    expect(wrongHolder).toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect((wrongHolder as SandboxWorkspaceMutationFencedError).code).toBe("holder_fenced");
    await admin`
      delete from sandbox_lease_holders
      where lease_id = ${leaseId}
        and kind = 'turn'
        and holder_id = ${wrongHolderId}`;
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    const wrongGroup = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: crypto.randomUUID(),
      expectedEpoch: 9,
      expectedInstanceId: "box-generation",
      operation: "wrongGroup",
    }).catch((error) => error);
    expect(wrongGroup).toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect((wrongGroup as SandboxWorkspaceMutationFencedError).code).toBe("attempt_fenced");

    const generation = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      expectedInstanceId: "box-generation",
      operation: "providerMutation",
    });
    expect(generation).toMatchObject({ workspaceGeneration: 1 });

    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 9,
        expectedInstanceId: "box-generation",
        liveness: "warm",
      }),
    ).toBeNull();

    // This capture read generation 0 before the mutation was admitted. Its fold
    // must lose the generation CAS even though epoch/provider still match.
    const stale = await persistWarmSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      expectedInstanceId: "box-generation",
      expectedWorkspaceGeneration: 0,
      captureId: crypto.randomUUID(),
      workspaceArchive: Buffer.from("stale-capture").toString("base64"),
      workspaceArchiveMeta: archiveDescriptor(
        Buffer.from("stale-capture").toString("base64"),
        t0 + 1_000,
      ),
      minIntervalMs: 60_000,
      capturedAtMs: t0 + 1_000,
    });
    expect(stale).toMatchObject({ wrote: false, throttled: false });

    const blockedInFlight = await persistWarmSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      expectedInstanceId: "box-generation",
      expectedWorkspaceGeneration: 1,
      captureId: crypto.randomUUID(),
      workspaceArchive: Buffer.from("in-flight-capture").toString("base64"),
      workspaceArchiveMeta: archiveDescriptor(
        Buffer.from("in-flight-capture").toString("base64"),
        t0 + 1_500,
      ),
      minIntervalMs: 0,
      capturedAtMs: t0 + 1_500,
    });
    expect(blockedInFlight).toMatchObject({ wrote: false, throttled: false });

    await verifyWorkspaceMutationSettlement(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      expectedInstanceId: "box-generation",
      admission: generation,
      operation: "providerMutation",
      outcome: "resolved",
    });
    const [resolvedSettlement] = await admin<
      { provider_outcome: string | null; settled_at: Date | null }[]
    >`
      select provider_outcome, settled_at
      from sandbox_workspace_mutation_admissions
      where id = ${generation.id}`;
    expect(resolvedSettlement?.provider_outcome).toBe("resolved");
    expect(resolvedSettlement?.settled_at).not.toBeNull();

    // A dirty generation does not bypass the bounded-loss interval. Otherwise
    // every ordinary command would trigger a provider snapshot at turn end.
    const archive1 = Buffer.from("generation-one").toString("base64");
    const descriptor1 = archiveDescriptor(archive1, t0 + 2_000);
    const throttled = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      expectedInstanceId: "box-generation",
      expectedWorkspaceGeneration: 1,
      workspaceArchive: archive1,
      workspaceArchiveMeta: descriptor1,
      minIntervalMs: 60_000,
      capturedAtMs: t0 + 2_000,
    });
    expect(throttled).toMatchObject({ wrote: false, throttled: true, superseded: false });

    // A forced rotation bypasses only the interval and publishes the exact
    // current generation before provider teardown.
    const current = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      expectedInstanceId: "box-generation",
      expectedWorkspaceGeneration: 1,
      workspaceArchive: archive1,
      workspaceArchiveMeta: descriptor1,
      minIntervalMs: 0,
      capturedAtMs: t0 + 2_001,
    });
    expect(current).toMatchObject({ wrote: true, throttled: false, superseded: false });

    const lease = await readLease(db, ids.workspaceId, ids.groupId);
    expect(lease).toMatchObject({
      workspaceGeneration: 1,
      archiveGeneration: 1,
      archiveComplete: true,
    });
  }, 60_000);

  test("(1b-capture-cadence) failed captures retain durable periodic cadence without holding admission", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 14,
      expiresInMs: 600_000,
      instanceId: "box-capture-cadence",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-capture-cadence" } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
    const identity = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 14,
      expectedInstanceId: "box-capture-cadence",
    };
    const input = {
      ...identity,
      liveness: "warm" as const,
      captureTimeoutMs: 60_000,
      minIntervalMs: 900_000,
      warmAttempt: {
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
      },
    };
    const captureId = crypto.randomUUID();
    expect(await claimWorkspaceArchiveCapture(db, { ...input, captureId })).toMatchObject({
      status: "claimed",
    });
    // Provider failure: release the exact claim without publishing an archive.
    expect(await releaseWorkspaceArchiveCapture(db, { ...identity, captureId })).toBe(true);
    const [record] =
      await admin`select archive_capture_last_attempt_at, archive_capture_id, archive_generation from sandbox_leases where id=${leaseId}`;
    expect(record?.archive_capture_last_attempt_at).not.toBeNull();
    expect(record?.archive_capture_id).toBeNull();
    expect(record?.archive_generation).toBeNull();
    expect(
      await claimWorkspaceArchiveCapture(db, { ...input, captureId: crypto.randomUUID() }),
    ).toEqual({ status: "throttled" });
    // This decision lives in PostgreSQL, not a worker-local retry timer. Neither
    // throttling nor a stale release may re-establish a capture lock or clock.
    expect(
      await releaseWorkspaceArchiveCapture(db, { ...identity, captureId: crypto.randomUUID() }),
    ).toBe(false);
    const [afterStale] =
      await admin`select archive_capture_last_attempt_at, archive_capture_id from sandbox_leases where id=${leaseId}`;
    expect(afterStale?.archive_capture_last_attempt_at).toEqual(
      record?.archive_capture_last_attempt_at,
    );
    expect(afterStale?.archive_capture_id).toBeNull();
    // Forced recovery bypasses cadence, never an active capture owner.
    const forcedId = crypto.randomUUID();
    expect(
      await claimWorkspaceArchiveCapture(db, { ...input, minIntervalMs: 0, captureId: forcedId }),
    ).toMatchObject({ status: "claimed" });
    expect(
      await claimWorkspaceArchiveCapture(db, {
        ...input,
        minIntervalMs: 0,
        captureId: crypto.randomUUID(),
      }),
    ).toEqual({ status: "capture_in_progress" });
    expect(await releaseWorkspaceArchiveCapture(db, { ...identity, captureId: forcedId })).toBe(
      true,
    );
    // Advance only this throwaway fixture clock; a new periodic owner can run.
    await admin`update sandbox_leases set archive_capture_last_attempt_at=now()-interval '16 minutes' where id=${leaseId}`;
    const nextId = crypto.randomUUID();
    expect(await claimWorkspaceArchiveCapture(db, { ...input, captureId: nextId })).toMatchObject({
      status: "claimed",
    });
    expect(await releaseWorkspaceArchiveCapture(db, { ...identity, captureId: nextId })).toBe(true);
    expect(
      await claimWorkspaceArchiveCapture(db, { ...input, captureId: crypto.randomUUID() }),
    ).toEqual({ status: "throttled" });
  }, 180_000);

  test("(1b-capture-gate) provider capture durably fences holders and mutations until exact publication", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 14,
      expiresInMs: 600_000,
      instanceId: "box-capture-gate",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-capture-gate" } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    await insertHolder(ids, leaseId, "viewer", "competing-holder", 0);
    expect(
      await claimWorkspaceArchiveCapture(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        captureId: crypto.randomUUID(),
        expectedEpoch: 14,
        expectedInstanceId: "box-capture-gate",
        liveness: "warm",
        captureTimeoutMs: 60_000,
        minIntervalMs: 0,
        warmAttempt: {
          sessionId: attempt.sessionId,
          turnId: attempt.turnId,
          attemptId: attempt.attemptId,
          holderId: attempt.holderId,
        },
      }),
    ).toEqual({ status: "holder_in_progress" });
    // A viewer owns a potentially interactive noVNC/PTY tunnel. The capture
    // claim must preserve its row and refuse to pause/snapshot behind that
    // still-valid data plane.
    expect(await readLease(db, ids.workspaceId, ids.groupId)).toMatchObject({
      archiveCapture: null,
    });
    const [preservedViewer] = await admin<{ count: number }[]>`
      select count(*)::integer as count
      from sandbox_lease_holders
      where lease_id = ${leaseId}
        and kind = 'viewer'
        and holder_id = 'competing-holder'`;
    expect(preservedViewer?.count).toBe(1);
    await admin`
      delete from sandbox_lease_holders
      where lease_id = ${leaseId}
        and kind = 'viewer'
        and holder_id = 'competing-holder'`;

    await insertHolder(ids, leaseId, "turn", "competing-turn-holder", 0);
    expect(
      await claimWorkspaceArchiveCapture(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        captureId: crypto.randomUUID(),
        expectedEpoch: 14,
        expectedInstanceId: "box-capture-gate",
        liveness: "warm",
        captureTimeoutMs: 60_000,
        minIntervalMs: 0,
        warmAttempt: {
          sessionId: attempt.sessionId,
          turnId: attempt.turnId,
          attemptId: attempt.attemptId,
          holderId: attempt.holderId,
        },
      }),
    ).toEqual({ status: "holder_in_progress" });
    await admin`
      delete from sandbox_lease_holders
      where lease_id = ${leaseId}
        and kind = 'turn'
        and holder_id = 'competing-turn-holder'`;

    const captureId = crypto.randomUUID();
    const claim = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId,
      expectedEpoch: 14,
      expectedInstanceId: "box-capture-gate",
      liveness: "warm",
      captureTimeoutMs: 60_000,
      minIntervalMs: 0,
      warmAttempt: {
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
      },
    });
    expect(claim).toMatchObject({
      status: "claimed",
      claim: { id: captureId, workspaceGeneration: 0 },
    });

    const immediate = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 14,
      expectedInstanceId: "box-capture-gate",
      operation: "mustWaitForCapture",
      captureWaitMs: 0,
    }).catch((error) => error);
    expect(immediate).toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect((immediate as SandboxWorkspaceMutationFencedError).code).toBe("capture_in_progress");

    const blockedAcquire = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      kind: "viewer",
      holderId: "viewer-during-provider-pause",
      backend: "modal",
      leaseTtlMs: 60_000,
    });
    expect(blockedAcquire.role).toBe("fenced");
    let acquireWaitSettled = false;
    const waitingAcquire = acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      kind: "viewer",
      holderId: "viewer-waits-for-provider-pause",
      backend: "modal",
      leaseTtlMs: 60_000,
      // The active child froze a 60s claim before this lower-config caller
      // arrived. The persisted deadline, not this now-short local budget, owns
      // how long an opted-in lifecycle waiter may keep observing.
      captureWaitMs: 25,
    }).finally(() => {
      acquireWaitSettled = true;
    });
    const [duringCapture] = await admin<
      { workspaceGeneration: number; refcount: number; viewerPresent: boolean }[]
    >`
      select
        lease.workspace_generation as "workspaceGeneration",
        lease.refcount,
        exists (
          select 1 from sandbox_lease_holders holder
          where holder.lease_id = lease.id
            and holder.kind = 'viewer'
            and holder.holder_id = 'viewer-during-provider-pause'
        ) as "viewerPresent"
      from sandbox_leases lease
      where lease.id = ${leaseId}`;
    expect(duringCapture).toMatchObject({
      workspaceGeneration: 0,
      refcount: 1,
      viewerPresent: false,
    });

    let waitSettled = false;
    const waitingAdmission = advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 14,
      expectedInstanceId: "box-capture-gate",
      operation: "waitsForExactCapture",
      captureWaitMs: 25,
    }).finally(() => {
      waitSettled = true;
    });
    await Bun.sleep(75);
    expect(waitSettled).toBe(false);
    expect(acquireWaitSettled).toBe(false);
    const mutationWaitController = new AbortController();
    const cancelledAdmission = advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 14,
      expectedInstanceId: "box-capture-gate",
      operation: "cancelledCaptureWait",
      captureWaitMs: 1_000,
      waitSignal: mutationWaitController.signal,
    });
    mutationWaitController.abort(new Error("turn cancelled capture wait"));
    await expect(cancelledAdmission).rejects.toThrow("turn cancelled capture wait");
    expect((await readLease(db, ids.workspaceId, ids.groupId))?.workspaceGeneration).toBe(0);
    expect(
      await releaseWorkspaceArchiveCapture(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        captureId: crypto.randomUUID(),
        expectedEpoch: 14,
        expectedInstanceId: "box-capture-gate",
      }),
    ).toBe(false);
    expect(waitSettled).toBe(false);
    expect(
      await releaseWorkspaceArchiveCapture(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        captureId,
        expectedEpoch: 14,
        expectedInstanceId: "box-capture-gate",
      }),
    ).toBe(true);
    // Capture release racing the waiter's UPDATE/diagnostic must not manufacture
    // lease_fenced while the same epoch, instance and holder remain current.
    const admission = await waitingAdmission;
    expect(admission.workspaceGeneration).toBe(1);
    const acquiredAfterCapture = await waitingAcquire;
    expect(acquiredAfterCapture.role).toBe("attached");
    await releaseLeaseHolder(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      kind: "viewer",
      holderId: "viewer-waits-for-provider-pause",
      idleGraceMs: 60_000,
    });

    const captureDuringMutation = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId: crypto.randomUUID(),
      expectedEpoch: 14,
      expectedInstanceId: "box-capture-gate",
      liveness: "warm",
      captureTimeoutMs: 60_000,
      minIntervalMs: 0,
      warmAttempt: {
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
      },
    });
    expect(captureDuringMutation).toMatchObject({ status: "mutation_in_progress" });
    await verifyWorkspaceMutationSettlement(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 14,
      expectedInstanceId: "box-capture-gate",
      admission,
      operation: "waitsForExactCapture",
      outcome: "resolved",
    });

    const publishCaptureId = crypto.randomUUID();
    const publishClaim = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId: publishCaptureId,
      expectedEpoch: 14,
      expectedInstanceId: "box-capture-gate",
      liveness: "warm",
      captureTimeoutMs: 60_000,
      minIntervalMs: 0,
      warmAttempt: {
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
      },
    });
    expect(publishClaim.status).toBe("claimed");

    let rawGenerationError: unknown;
    try {
      await admin`
        update sandbox_leases
        set workspace_generation = workspace_generation + 1
        where id = ${leaseId}`;
    } catch (error) {
      rawGenerationError = error;
    }
    expect((rawGenerationError as { code?: string } | undefined)?.code).toBe("23514");

    const archive = Buffer.from("capture-gate-current").toString("base64");
    const wrongPublisher = await persistWarmSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 14,
      expectedInstanceId: "box-capture-gate",
      expectedWorkspaceGeneration: 1,
      captureId: crypto.randomUUID(),
      workspaceArchive: archive,
      workspaceArchiveMeta: archiveDescriptor(archive, Date.now()),
      minIntervalMs: 0,
    });
    expect(wrongPublisher.wrote).toBe(false);
    expect((await readLease(db, ids.workspaceId, ids.groupId))?.archiveCapture?.id).toBe(
      publishCaptureId,
    );

    const published = await persistWarmSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 14,
      expectedInstanceId: "box-capture-gate",
      expectedWorkspaceGeneration: 1,
      captureId: publishCaptureId,
      workspaceArchive: archive,
      workspaceArchiveMeta: archiveDescriptor(archive, Date.now() + 1),
      minIntervalMs: 0,
    });
    expect(published.wrote).toBe(true);
    expect(await readLease(db, ids.workspaceId, ids.groupId)).toMatchObject({
      workspaceGeneration: 1,
      archiveGeneration: 1,
      archiveComplete: true,
      archiveCapture: null,
    });
  }, 60_000);

  test("turn-end warm capture may claim after the completed attempt clears active_attempt_id", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const instanceId = "box-closed-attempt-capture";
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 7,
      expiresInMs: 600_000,
      instanceId,
      backend: "opensandbox",
      resumeBackendId: "opensandbox",
      resumeState: {
        backendId: "opensandbox",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    await admin`
      update session_turn_attempts set
        state = 'closed', outcome = 'completed',
        closed_at = now(), updated_at = now()
      where id = ${attempt.attemptId}`;
    await admin`
      update session_turns set
        status = 'completed', active_attempt_id = null, updated_at = now()
      where workspace_id = ${ids.workspaceId} and id = ${attempt.turnId}`;

    const claimed = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId: crypto.randomUUID(),
      expectedEpoch: 7,
      expectedInstanceId: instanceId,
      liveness: "warm",
      captureTimeoutMs: 60_000,
      minIntervalMs: 0,
      warmAttempt: {
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
      },
    });
    expect(claimed.status).toBe("claimed");
  }, 60_000);

  test("turn-end capture may persist after the attempt holder has already flipped draining", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const instanceId = "box-draining-turn-end-capture";
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 8,
      expiresInMs: 600_000,
      instanceId,
      backend: "opensandbox",
      resumeBackendId: "opensandbox",
      resumeState: {
        backendId: "opensandbox",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    await admin`
      update session_turn_attempts set
        state = 'closed', outcome = 'completed',
        closed_at = now(), updated_at = now()
      where id = ${attempt.attemptId}`;
    await admin`
      update session_turns set
        status = 'completed', active_attempt_id = null, updated_at = now()
      where workspace_id = ${ids.workspaceId} and id = ${attempt.turnId}`;
    await admin`delete from sandbox_lease_holders where lease_id = ${leaseId}`;
    await admin`
      update sandbox_leases set
        liveness = 'draining',
        refcount = 0,
        turn_holders = 0,
        updated_at = now()
      where id = ${leaseId}`;

    const captureId = crypto.randomUUID();
    const claimed = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId,
      expectedEpoch: 8,
      expectedInstanceId: instanceId,
      liveness: "draining",
      captureTimeoutMs: 60_000,
      minIntervalMs: 0,
    });
    expect(claimed.status).toBe("claimed");

    const archive = Buffer.from("draining-turn-end-archive").toString("base64");
    const persisted = await persistWarmSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      turnId: attempt.turnId,
      attemptId: attempt.attemptId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 8,
      expectedInstanceId: instanceId,
      expectedWorkspaceGeneration: 0,
      captureId,
      workspaceArchive: archive,
      workspaceArchiveMeta: archiveDescriptor(archive, Date.now()),
      minIntervalMs: 0,
    });
    expect(persisted.wrote).toBe(true);
    const lease = await readLease(db, ids.workspaceId, ids.groupId);
    expect(lease?.liveness).toBe("draining");
    expect(lease?.archiveComplete).toBe(true);
  }, 60_000);

  test("(1b-capture-provider-race) a command cannot reach the provider while its checkpoint promise is paused", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 16,
      expiresInMs: 600_000,
      instanceId: "box-provider-pause",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-provider-pause" } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    let persistStartedResolve: (() => void) | undefined;
    const persistStarted = new Promise<void>((resolve) => {
      persistStartedResolve = resolve;
    });
    let finishPersist: ((bytes: Uint8Array) => void) | undefined;
    const persistedBytes = new Promise<Uint8Array>((resolve) => {
      finishPersist = resolve;
    });
    const fingerprint = `OPENGENI_WORKSPACE_FINGERPRINT_V1 ${"a".repeat(64)} 1 1 7\n`;
    let providerReadCalls = 0;
    const mockSession = {
      state: { workspacePersistence: "tar" },
      exec: async () => ({ stdout: fingerprint, exitCode: 0 }),
      readFile: async () => {
        providerReadCalls += 1;
        return "read-after-capture";
      },
      persistWorkspace: async () => {
        persistStartedResolve?.();
        return await persistedBytes;
      },
    };
    const routed = new RoutingSandboxSession({
      defaultResolved: {
        session: mockSession,
        sandboxId: null,
        kind: "modal",
        leaseEpoch: 16,
        providerInstanceId: "box-provider-pause",
      },
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        session: mockSession,
        sandboxId: null,
        kind: "modal",
        leaseEpoch: 16,
        providerInstanceId: "box-provider-pause",
      }),
    });
    const settings = testSettings({
      sandboxSnapshotIntervalMs: 1,
      sandboxSnapshotTimeoutMs: 25,
    });
    const captureMeasurements: Array<{
      backend: string;
      outcome: string;
      durationSeconds: number;
    }> = [];
    const capture = maybePersistWarmWorkspaceSnapshot(
      {
        db,
        settings,
        sandboxMetrics: {
          onWorkspaceCapture: (measurement) => {
            captureMeasurements.push(measurement);
            throw new Error("metrics must not affect capture settlement");
          },
        },
      },
      {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        sandboxGroupId: ids.groupId,
      },
      mockSession,
      16,
    );
    await persistStarted;
    expect((await readLease(db, ids.workspaceId, ids.groupId))?.archiveCapture).not.toBeNull();
    const read = routed.readFile({ path: "/workspace/repository-state" });

    let providerCommandCalls = 0;
    const command = (async () => {
      const admission = await advanceWorkspaceGeneration(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        ...attempt,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 16,
        expectedInstanceId: "box-provider-pause",
        operation: "readGitHubDuringCheckpoint",
        captureWaitMs: 5_000,
      });
      providerCommandCalls += 1;
      await verifyWorkspaceMutationSettlement(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        ...attempt,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 16,
        expectedInstanceId: "box-provider-pause",
        admission,
        operation: "readGitHubDuringCheckpoint",
        outcome: "resolved",
      });
      return admission;
    })();
    await Bun.sleep(75);
    expect(await capture).toBe(false);
    let capturePhysicallySettled = false;
    void capture.settled.then(() => {
      capturePhysicallySettled = true;
    });
    await Bun.sleep(0);
    expect(capturePhysicallySettled).toBe(false);
    expect(captureMeasurements).toHaveLength(0);
    expect(providerReadCalls).toBe(0);
    expect(providerCommandCalls).toBe(0);

    finishPersist?.(new TextEncoder().encode("tar-test-archive"));
    await capture.settled;
    expect(capturePhysicallySettled).toBe(true);
    expect(captureMeasurements).toHaveLength(1);
    expect(captureMeasurements[0]).toMatchObject({ backend: "modal", outcome: "completed" });
    expect(captureMeasurements[0]!.durationSeconds).toBeGreaterThanOrEqual(0.075);
    expect(await read).toBe("read-after-capture");
    expect(providerReadCalls).toBe(1);
    const admission = await command;
    expect(providerCommandCalls).toBe(1);
    expect(admission.workspaceGeneration).toBe(1);
    expect(await readLease(db, ids.workspaceId, ids.groupId)).toMatchObject({
      workspaceGeneration: 1,
      archiveGeneration: 0,
      archiveComplete: false,
      archiveCapture: null,
    });
  }, 60_000);

  test("(1b-modal-warm) filesystem snapshots checkpoint without terminating the live Modal box", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const instanceId = "box-modal-warm-checkpoint";
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 17,
      expiresInMs: 600_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    const snapshotBytes = new TextEncoder().encode(
      'MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"im-warm-checkpoint","workspace_persistence":"snapshot_filesystem"}',
    );
    let providerRequestId: string | null = null;
    let captureCalls = 0;
    const mockSession = {
      state: { workspacePersistence: "snapshot_filesystem" },
      modal: {
        cpClient: {
          workspaceNameLookup: async () => ({ workspaceName: "opengeni-test", username: "" }),
        },
        profile: { serverUrl: "https://modal.test" },
        environmentName: () => "main",
      },
      persistWorkspace: async (options?: { requestId: string }) => {
        captureCalls += 1;
        providerRequestId = options?.requestId ?? null;
        return snapshotBytes;
      },
    };
    const persisted = await maybePersistWarmWorkspaceSnapshot(
      {
        db,
        settings: testSettings({
          sandboxSnapshotIntervalMs: 1,
          sandboxSnapshotTimeoutMs: 5_000,
        }),
      },
      {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        sandboxGroupId: ids.groupId,
      },
      mockSession,
      17,
    );
    expect(persisted).toBe(true);
    expect(providerRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    const lease = await readLease(db, ids.workspaceId, ids.groupId);
    expect(lease).toMatchObject({
      liveness: "warm",
      instanceId,
      leaseEpoch: 17,
      archiveGeneration: 0,
      archiveComplete: true,
      archiveCapture: null,
    });
    expect(lease?.currentCheckpointArtifactId).not.toBeNull();
    const [artifact] = await admin<Array<{ state: string; object_id: string }>>`
      select state, object_id
      from sandbox_checkpoint_artifacts
      where id = ${lease!.currentCheckpointArtifactId}`;
    expect(artifact).toEqual({ state: "current", object_id: "im-warm-checkpoint" });

    // Wall-clock expiry cannot make an unchanged generation more durable. A
    // second checkpoint attempt must stop before calling the provider.
    await Bun.sleep(2);
    expect(
      await maybePersistWarmWorkspaceSnapshot(
        {
          db,
          settings: testSettings({
            sandboxSnapshotIntervalMs: 1,
            sandboxSnapshotTimeoutMs: 5_000,
          }),
        },
        {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          turnId: attempt.turnId,
          attemptId: attempt.attemptId,
          sandboxGroupId: ids.groupId,
        },
        mockSession,
        17,
      ),
    ).toBe(false);
    expect(captureCalls).toBe(1);
  }, 60_000);

  test("(1b-capture-recovery) an expired drain claim is replaced only under its exact zero-holder identity", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const leaseId = await insertLease(ids, {
      liveness: "draining",
      refcount: 0,
      turnHolders: 0,
      leaseEpoch: 15,
      expiresInMs: 600_000,
      instanceId: "box-expired-capture",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: {
          providerState: {
            sandboxId: "box-expired-capture",
            workspacePersistence: "snapshot_filesystem",
          },
        },
      },
    });
    const priorCaptureId = crypto.randomUUID();
    const claimed = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId: priorCaptureId,
      expectedEpoch: 15,
      expectedInstanceId: "box-expired-capture",
      liveness: "draining",
      captureTimeoutMs: 60_000,
      minIntervalMs: 0,
    });
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") throw new Error("capture was not claimed");
    await admin`
      update sandbox_leases
      set archive_capture_started_at = now() - interval '2 minutes',
          archive_capture_deadline_at = now() - interval '1 minute'
      where id = ${leaseId}`;
    await insertHolder(ids, leaseId, "viewer", "late-holder", 0);

    expect(
      await replaceWorkspaceArchiveCaptureAfterProof(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        priorCaptureId,
        captureId: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        attempt: 1,
        expectedEpoch: 15,
        expectedInstanceId: "box-expired-capture",
        captureTimeoutMs: 60_000,
      }),
    ).toBeNull();
    await admin`
      delete from sandbox_lease_holders
      where lease_id = ${leaseId} and holder_id = 'late-holder'`;

    const successorCaptureId = crypto.randomUUID();
    expect(
      await replaceWorkspaceArchiveCaptureAfterProof(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        priorCaptureId: crypto.randomUUID(),
        captureId: successorCaptureId,
        operationId: successorCaptureId,
        attempt: 1,
        expectedEpoch: 15,
        expectedInstanceId: "box-expired-capture",
        captureTimeoutMs: 60_000,
      }),
    ).toBeNull();
    const replacement = await replaceWorkspaceArchiveCaptureAfterProof(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      priorCaptureId,
      captureId: successorCaptureId,
      operationId: successorCaptureId,
      attempt: 1,
      expectedEpoch: 15,
      expectedInstanceId: "box-expired-capture",
      captureTimeoutMs: 60_000,
    });
    expect(replacement).toMatchObject({
      id: successorCaptureId,
      leaseId,
      leaseEpoch: 15,
      instanceId: "box-expired-capture",
      workspaceGeneration: 0,
      providerRequestId: claimed.claim.providerRequestId,
      providerReplaySafe: false,
      takeoverSafe: false,
    });
    expect((await readLease(db, ids.workspaceId, ids.groupId))?.archiveCapture?.id).toBe(
      successorCaptureId,
    );
    expect(
      await releaseWorkspaceArchiveCapture(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        captureId: priorCaptureId,
        expectedEpoch: 15,
        expectedInstanceId: "box-expired-capture",
      }),
    ).toBe(false);
    expect(
      await releaseWorkspaceArchiveCapture(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        captureId: successorCaptureId,
        expectedEpoch: 15,
        expectedInstanceId: "box-expired-capture",
      }),
    ).toBe(true);
  }, 60_000);

  test("(1b-settlement) rejected promises unblock capture and abandoned admissions require exact quiescence", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 10,
      expiresInMs: 600_000,
      instanceId: "box-settlement",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-settlement" } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    const rejected = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 10,
      expectedInstanceId: "box-settlement",
      operation: "providerRejected",
    });
    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 10,
        expectedInstanceId: "box-settlement",
        liveness: "warm",
      }),
    ).toBeNull();
    await verifyWorkspaceMutationSettlement(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 10,
      expectedInstanceId: "box-settlement",
      admission: rejected,
      operation: "providerRejected",
      outcome: "rejected",
    });
    const [rejectedSettlement] = await admin<
      { provider_outcome: string | null; settled_at: Date | null }[]
    >`
      select provider_outcome, settled_at
      from sandbox_workspace_mutation_admissions
      where id = ${rejected.id}`;
    expect(rejectedSettlement?.provider_outcome).toBe("rejected");
    expect(rejectedSettlement?.settled_at).not.toBeNull();
    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 10,
        expectedInstanceId: "box-settlement",
        liveness: "warm",
      }),
    ).toMatchObject({ workspaceGeneration: 1 });

    await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 10,
      expectedInstanceId: "box-settlement",
      operation: "abandonedProviderPromise",
    });
    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 10,
        expectedInstanceId: "box-settlement",
        liveness: "warm",
      }),
    ).toBeNull();

    // This column is the existing durable physical-quiescence authority. The
    // production writer is markSessionAttemptQuiesced; the fixture stamps the
    // exact row directly so this test isolates capture-ledger behavior.
    await admin`
      update session_turn_attempts
      set quiesced_at = now(), updated_at = now()
      where workspace_id = ${ids.workspaceId}
        and id = ${attempt.attemptId}`;
    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 10,
        expectedInstanceId: "box-settlement",
        liveness: "warm",
      }),
    ).toMatchObject({ workspaceGeneration: 2 });
  }, 60_000);

  test("(1b-release-settlement) eager turn release stays fenced until the exact writer-drained release", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 11,
      expiresInMs: 600_000,
      instanceId: "box-staged-release",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-staged-release" } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
    const admission = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 11,
      expectedInstanceId: "box-staged-release",
      operation: "providerPromiseLostSettlement",
    });

    // Temporal cancellation eagerly drops the holder to prevent a liveness
    // leak. It has not proven provider writer quiescence, so the admission must
    // remain the archive-capture fence.
    expect(
      await releaseLeaseHolder(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        kind: "turn",
        holderId: attempt.holderId,
        idleGraceMs: 45_000,
      }),
    ).toEqual({ liveness: "draining", refcount: 0 });
    const [stillFenced] = await admin<
      { provider_outcome: string | null; settled_at: Date | null }[]
    >`
      select provider_outcome, settled_at
      from sandbox_workspace_mutation_admissions
      where id = ${admission.id}`;
    expect(stillFenced).toEqual({ provider_outcome: null, settled_at: null });
    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 11,
        expectedInstanceId: "box-staged-release",
        liveness: "draining",
      }),
    ).toBeNull();

    // The activity's non-detachable writer drain is stronger authority. Its
    // second idempotent release must work even though the holder is already
    // gone, close only this exact turn's null-outcome admissions, and unblock
    // generation-complete capture.
    expect(
      await releaseLeaseHolder(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        kind: "turn",
        holderId: attempt.holderId,
        idleGraceMs: 45_000,
        workspaceWritersQuiesced: true,
      }),
    ).toEqual({ liveness: "draining", refcount: 0 });
    const [settled] = await admin<{ provider_outcome: string | null; settled_at: Date | null }[]>`
      select provider_outcome, settled_at
      from sandbox_workspace_mutation_admissions
      where id = ${admission.id}`;
    expect(settled?.provider_outcome).toBe("rejected");
    expect(settled?.settled_at).not.toBeNull();
    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 11,
        expectedInstanceId: "box-staged-release",
        liveness: "draining",
      }),
    ).toMatchObject({ workspaceGeneration: admission.workspaceGeneration });
  }, 60_000);

  test("(1b-home-route) a home command's output survives the session moving to another machine", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 11,
      expiresInMs: 600_000,
      instanceId: "box-home-swap",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-home-swap" } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    // A command admitted on the session's own home sandbox, the way routed
    // home mutations are admitted: no explicit route, so the route epoch is
    // the session's epoch at admission.
    const admission = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 11,
      expectedInstanceId: "box-home-swap",
      operation: "execCommand",
    });
    expect(admission.routeKind).toBe("home");
    expect(admission.routeEpoch).toBe(0);
    // While it runs, the same turn moves the session to another machine.
    await admin`
      update sessions set active_epoch = active_epoch + 1
      where workspace_id = ${ids.workspaceId} and id = ${attempt.sessionId}`;

    // The home command still settles with its output accepted: moving the
    // session's active route does not touch what ran on its home sandbox.
    await verifyWorkspaceMutationSettlement(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 11,
      expectedInstanceId: "box-home-swap",
      admission,
      operation: "execCommand",
      outcome: "resolved",
    });
    const [settled] = await admin<{ providerOutcome: string | null; settledAt: Date | null }[]>`
      select provider_outcome as "providerOutcome", settled_at as "settledAt"
      from sandbox_workspace_mutation_admissions where id = ${admission.id}`;
    expect(settled?.providerOutcome).toBe("resolved");
    expect(settled?.settledAt).toBeInstanceOf(Date);
  }, 60_000);

  test("(1b-settlement-race) provider success settles once before a stale-route rejection", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 11,
      expiresInMs: 600_000,
      instanceId: "box-settlement-race",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-settlement-race" } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    const admission = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 11,
      expectedInstanceId: "box-settlement-race",
      operation: "providerResolvedBeforeRouteMove",
      routeKind: "active",
      routeTargetId: null,
      routeEpoch: 0,
    });
    await admin`
      update sessions set active_epoch = 1
      where workspace_id = ${ids.workspaceId} and id = ${attempt.sessionId}`;

    const settle = () =>
      verifyWorkspaceMutationSettlement(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        ...attempt,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 11,
        expectedInstanceId: "box-settlement-race",
        admission,
        operation: "providerResolvedBeforeRouteMove",
        outcome: "resolved",
        routeKind: "active",
        routeTargetId: null,
        routeEpoch: 0,
      });
    const stale = await settle().catch((error) => error);
    expect(stale).toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect((stale as SandboxWorkspaceMutationFencedError).code).toBe("route_fenced");
    expect(stale).toBeInstanceOf(SandboxWorkspaceMutationOutputRejectedError);
    expect((stale as SandboxWorkspaceMutationOutputRejectedError).physicalSettlement).toEqual({
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      admission,
      operation: "providerResolvedBeforeRouteMove",
      outcome: "resolved",
    });

    const [first] = await admin<{ providerOutcome: string | null; settledAt: Date | null }[]>`
      select provider_outcome as "providerOutcome", settled_at as "settledAt"
      from sandbox_workspace_mutation_admissions where id = ${admission.id}`;
    expect(first?.providerOutcome).toBe("resolved");
    expect(first?.settledAt).toBeInstanceOf(Date);
    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 11,
        expectedInstanceId: "box-settlement-race",
        liveness: "warm",
      }),
    ).toMatchObject({ workspaceGeneration: admission.workspaceGeneration });

    // Model a caller crash after receiving the stale-authority error. Replaying
    // the exact physical result reports the same fence without rewriting or
    // reopening its durable settlement.
    const replay = await settle().catch((error) => error);
    expect(replay).toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect((replay as SandboxWorkspaceMutationFencedError).code).toBe("route_fenced");
    const [afterReplay] = await admin<{ providerOutcome: string | null; settledAt: Date | null }[]>`
      select provider_outcome as "providerOutcome", settled_at as "settledAt"
      from sandbox_workspace_mutation_admissions where id = ${admission.id}`;
    expect(afterReplay?.providerOutcome).toBe("resolved");
    expect(afterReplay?.settledAt?.getTime()).toBe(first?.settledAt?.getTime());
    expect(replay).toBeInstanceOf(SandboxWorkspaceMutationOutputRejectedError);
    const mismatch = await verifyWorkspaceMutationSettlement(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 11,
      expectedInstanceId: "box-settlement-race",
      admission: { ...admission, workspaceGeneration: admission.workspaceGeneration + 1 },
      operation: "providerResolvedBeforeRouteMove",
      outcome: "resolved",
      routeKind: "active",
      routeTargetId: null,
      routeEpoch: 0,
    }).catch((error) => error);
    expect(mismatch).toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect(mismatch).not.toBeInstanceOf(SandboxWorkspaceMutationOutputRejectedError);
  }, 60_000);

  test("(1b-lock-order) settlement and retained promotion lock authority before admission", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 12,
      expiresInMs: 600_000,
      instanceId: "box-canonical-mutation-locks",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-canonical-mutation-locks" } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    const settlementAdmission = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 12,
      expectedInstanceId: "box-canonical-mutation-locks",
      operation: "parallelCompletedExec",
    });
    const promotionAdmission = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 12,
      expectedInstanceId: "box-canonical-mutation-locks",
      operation: "parallelYieldedExec",
    });

    const assertAuthorityFirst = async <T>(
      admissionId: string,
      start: () => Promise<T>,
    ): Promise<T> => {
      let pending: Promise<T> | undefined;
      await admin.begin(async (tx) => {
        const [locker] = await tx<{ pid: number }[]>`
          select pg_backend_pid()::integer as pid`;
        await tx`
          select id from sessions
          where workspace_id = ${ids.workspaceId} and id = ${attempt.sessionId}
          for update`;

        pending = start();
        let authorityWaitObserved = false;
        for (let pollIndex = 0; pollIndex < 200; pollIndex += 1) {
          const [state] = await admin<{ blocked: boolean }[]>`
            select exists (
              select 1 from pg_stat_activity
              where ${locker!.pid} = any(pg_blocking_pids(pid))
                and wait_event_type = 'Lock'
            ) as blocked`;
          if (state?.blocked) {
            authorityWaitObserved = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(authorityWaitObserved).toBe(true);

        // While the operation is blocked on canonical session authority, its
        // admission row must remain unlocked. The old admission-first order
        // deadlocked here against retained-process promotion in production.
        await tx`set local lock_timeout = '2s'`;
        const [lockedAdmission] = await tx<{ id: string }[]>`
          select id from sandbox_workspace_mutation_admissions
          where id = ${admissionId}
          for update`;
        expect(lockedAdmission?.id).toBe(admissionId);
      });
      if (!pending) throw new Error("Mutation lock-order probe did not start");
      return await pending;
    };

    await assertAuthorityFirst(settlementAdmission.id, async () => {
      await verifyWorkspaceMutationSettlement(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        ...attempt,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 12,
        expectedInstanceId: "box-canonical-mutation-locks",
        admission: settlementAdmission,
        operation: "parallelCompletedExec",
        outcome: "resolved",
      });
    });

    const processId = crypto.randomUUID();
    const retained = await assertAuthorityFirst(
      promotionAdmission.id,
      async () =>
        await retainWorkspaceMutationProcess(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          processId,
          providerSessionId: 42,
          admissionId: promotionAdmission.id,
          admittedWorkspaceGeneration: promotionAdmission.workspaceGeneration,
          operation: "parallelYieldedExec",
          providerBinding: MODAL_PROVIDER_BINDING,
          owner: {
            kind: "turn",
            turnId: attempt.turnId,
            executionGeneration: attempt.executionGeneration,
            attemptId: attempt.attemptId,
            holderId: attempt.holderId,
            sandboxGroupId: ids.groupId,
            expectedEpoch: 12,
            expectedInstanceId: "box-canonical-mutation-locks",
            routeKind: promotionAdmission.routeKind,
            routeTargetId: promotionAdmission.routeTargetId,
            routeEpoch: promotionAdmission.routeEpoch,
          },
        }),
    );
    expect(retained).toMatchObject({ id: processId, state: "active" });
    await settleRetainedProcess(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      processId,
      expected: retainedProcessSettlementIdentity(retained),
      outcome: "exited",
      exitCode: 0,
      reason: "canonical lock-order regression cleanup",
      idleGraceMs: REAPER_SETTINGS.sandboxIdleGraceMs,
    });

    const rows = await admin<
      { id: string; providerOutcome: string | null; settledAt: Date | null }[]
    >`
      select id, provider_outcome as "providerOutcome", settled_at as "settledAt"
      from sandbox_workspace_mutation_admissions
      where id in (${settlementAdmission.id}, ${promotionAdmission.id})
      order by workspace_generation`;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.providerOutcome === "resolved")).toBe(true);
    expect(rows.every((row) => row.settledAt instanceof Date)).toBe(true);
  }, 60_000);

  test("(1b-settlement-retry) a provider-terminal admission retries only its deadlocked DB settlement", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 13,
      expiresInMs: 600_000,
      instanceId: "box-settlement-retry",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-settlement-retry" } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
    const admission = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 13,
      expectedInstanceId: "box-settlement-retry",
      operation: "providerAlreadyReturned",
    });

    const sequenceName = `sandbox_mutation_retry_${admission.id.replaceAll("-", "")}`;
    const functionName = `${sequenceName}_fn`;
    const triggerName = `${sequenceName}_trigger`;
    await admin.unsafe(`create sequence ${sequenceName}`);
    await admin.unsafe(`
      create function ${functionName}() returns trigger
      language plpgsql as $$
      begin
        if new.id = '${admission.id}'::uuid and nextval('${sequenceName}') = 1 then
          raise exception 'injected retryable settlement deadlock' using errcode = '40P01';
        end if;
        return new;
      end
      $$`);
    await admin.unsafe(`
      create trigger ${triggerName}
      before update on sandbox_workspace_mutation_admissions
      for each row execute function ${functionName}()`);
    try {
      await verifyWorkspaceMutationSettlement(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        ...attempt,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 13,
        expectedInstanceId: "box-settlement-retry",
        admission,
        operation: "providerAlreadyReturned",
        outcome: "resolved",
      });
      const [row] = await admin<
        { providerOutcome: string | null; settledAt: Date | null; retryAttempts: number }[]
      >`
        select admission.provider_outcome as "providerOutcome",
          admission.settled_at as "settledAt",
          (select last_value::integer from ${admin(sequenceName)}) as "retryAttempts"
        from sandbox_workspace_mutation_admissions admission
        where admission.id = ${admission.id}`;
      expect(row).toMatchObject({ providerOutcome: "resolved", retryAttempts: 2 });
      expect(row?.settledAt).toBeInstanceOf(Date);
    } finally {
      await admin.unsafe(
        `drop trigger if exists ${triggerName} on sandbox_workspace_mutation_admissions`,
      );
      await admin.unsafe(`drop function if exists ${functionName}()`);
      await admin.unsafe(`drop sequence if exists ${sequenceName}`);
    }
  }, 60_000);

  for (const supervision of ["native", "null", "unknown", "string"] as const) {
    test(`supervised ${supervision} command never enters legacy containment or stale capture teardown`, async () => {
      if (!available) throw new Error("Real PostgreSQL required for supervision containment");
      const ids = await freshWorkspace();
      const attempt = await freshWarmSnapshotAttempt(ids);
      ids.groupId = attempt.sandboxGroupId;
      const instanceId = "box-supervised-containment";
      const leaseId = await insertLease(ids, {
        liveness: "warm",
        refcount: 1,
        turnHolders: 1,
        leaseEpoch: 12,
        expiresInMs: 600_000,
        instanceId,
        backend: "modal",
        resumeBackendId: "modal",
        resumeState: {
          backendId: "modal",
          sessionState: { providerState: { sandboxId: instanceId } },
        },
      });
      await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
      const admission = await advanceWorkspaceGeneration(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        ...attempt,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 12,
        expectedInstanceId: instanceId,
        operation: "supervisedContainment",
        routeKind: "home",
        routeTargetId: null,
        routeEpoch: 0,
      });
      const processId = crypto.randomUUID();
      const retain = createProviderCommandRetainer(retainWorkspaceMutationProcess, () => null);
      await retain(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        processId,
        providerSessionId: 42,
        admissionId: admission.id,
        admittedWorkspaceGeneration: admission.workspaceGeneration,
        operation: "supervisedContainment",
        providerBinding: MODAL_PROVIDER_BINDING,
        backgroundCommand: { commandId: processId, command: "supervised command" },
        owner: {
          kind: "turn",
          ...attempt,
          expectedEpoch: 12,
          expectedInstanceId: instanceId,
          routeKind: "home",
          routeTargetId: null,
          routeEpoch: 0,
        },
        providerCommand: {
          kind: "modal-router-v1",
          sandboxId: instanceId,
          taskId: "task",
          execId: crypto.randomUUID(),
          supervision: {
            protocol: "native-subreaper-v1",
            invocationId: crypto.randomUUID(),
            nonce: "a".repeat(64),
            controlPath: `/tmp/opengeni-supervision/${crypto.randomUUID()}.sock`,
          },
          streams: {
            stdout: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
            stderr: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
          },
        },
      });
      await admin`delete from sandbox_lease_holders where lease_id=${leaseId} and kind='turn'`;
      await admin`update sandbox_leases set refcount=1,turn_holders=0 where id=${leaseId}`;
      await admin`update session_turn_attempts set state='closed',outcome='completed',
        closed_at=now()-interval '2 minutes',quiesced_at=now()-interval '2 minutes' where id=${attempt.attemptId}`;
      await admin`update sandbox_retained_processes set started_at=now()-interval '2 minutes',
        last_reconcile_outcome='provider_error',reconcile_attempts=5 where id=${processId}`;
      await admin`update session_background_commands set state='stopping',
        cancel_requested_at=now()-interval '2 minutes',cancel_requested_by='test:stop' where id=${processId}`;
      if (supervision !== "native") {
        // Simulate old/corrupt data. Current writers reject these descriptors;
        // readers must still fence on presence rather than parser success.
        await admin.begin(async (tx) => {
          await tx`set constraints all immediate`;
          await tx`alter table sandbox_retained_processes disable trigger supervised_command_guard`;
          await tx`update sandbox_retained_processes set provider_command=provider_command ||
            ${tx.json({ supervision: supervision === "null" ? null : supervision === "string" ? "malformed" : { protocol: "future-v99" } })}::jsonb where id=${processId}`;
          await tx`alter table sandbox_retained_processes enable trigger supervised_command_guard`;
        });
      }
      const scope = {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
      };
      expect(
        await enrollRetainedCommandContainment(db, { ...scope, idleCommandContainmentMs: 1 }),
      ).toBeNull();
      // Model enrollment from an older worker/rollout, not fresh authority.
      // Current DB writers must reject it even if application checks are skipped.
      await expect(
        Promise.resolve(admin`update sandbox_leases set liveness='draining',
        unobservable_command_drain_ids=array[${processId}::uuid] where id=${leaseId}`),
      ).rejects.toThrow("Supervised command blocks");
      const oldLeaseWrite = async (
        write: (tx: postgres.TransactionSql) => PromiseLike<unknown>,
      ) => {
        await admin.begin(async (tx) => {
          await tx`set constraints all immediate`;
          await tx`alter table sandbox_leases disable trigger supervised_command_capture_guard`;
          await write(tx);
          await tx`alter table sandbox_leases enable trigger supervised_command_capture_guard`;
        });
      };
      await oldLeaseWrite(
        (tx) => tx`update sandbox_leases set liveness='draining',
        unobservable_command_drain_ids=array[${processId}::uuid] where id=${leaseId}`,
      );
      expect(
        await enrollRetainedCommandContainment(db, { ...scope, idleCommandContainmentMs: 1 }),
      ).toBeNull();
      const captureId = crypto.randomUUID();
      const capture = {
        ...scope,
        expectedEpoch: 12,
        expectedInstanceId: instanceId,
        liveness: "draining" as const,
      };
      expect(await readWorkspaceArchiveCapturePreflight(db, capture)).toBeNull();
      expect(
        await claimWorkspaceArchiveCapture(db, {
          ...capture,
          captureId,
          captureTimeoutMs: 120_000,
          minIntervalMs: 0,
        }),
      ).toMatchObject({ status: "mutation_in_progress", blocker: "supervised_command" });
      const operationId = crypto.randomUUID();
      const providerRequestId = crypto.randomUUID();
      await oldLeaseWrite(
        (tx) => tx`update sandbox_leases set archive_capture_id=${captureId},
        archive_capture_operation_id=${operationId},archive_capture_provider_request_id=${providerRequestId},
        archive_capture_attempt=1,archive_capture_generation=workspace_generation,
        archive_capture_started_at=now()-interval '2 minutes',archive_capture_deadline_at=now()-interval '1 minute',
        archive_capture_takeover_safe=true where id=${leaseId}`,
      );
      expect(
        await replaceWorkspaceArchiveCaptureAfterProof(db, {
          ...scope,
          expectedEpoch: 12,
          expectedInstanceId: instanceId,
          priorCaptureId: captureId,
          captureId: crypto.randomUUID(),
          operationId,
          attempt: 2,
          captureTimeoutMs: 120_000,
        }),
      ).toBeNull();
      const persist = {
        ...scope,
        expectedEpoch: 12,
        expectedInstanceId: instanceId,
        expectedWorkspaceGeneration: admission.workspaceGeneration,
        captureId,
        providerRequestId,
      };
      expect(
        (await persistDrainSnapshotRaw(db, { ...persist, workspaceArchive: null })).wrote,
      ).toBe(false);
      expect(
        (
          await persistDrainSnapshotRaw(db, {
            ...persist,
            workspaceArchive: Buffer.from("must not publish").toString("base64"),
            workspaceArchiveMeta: archiveDescriptor(
              Buffer.from("must not publish").toString("base64"),
              Date.now(),
            ),
          })
        ).wrote,
      ).toBe(false);
      // Already-published retry bypasses persistArchive: must fence BEFORE the
      // provider seam, with command/admission/holder and archive unchanged.
      await expect(
        Promise.resolve(admin`update sandbox_leases set archive_capture_published_at=now()
        where id=${leaseId}`),
      ).rejects.toThrow("Supervised command blocks");
      await oldLeaseWrite(
        (tx) =>
          tx`update sandbox_leases set archive_capture_published_at=now() where id=${leaseId}`,
      );
      const spy = makeTerminateSpy();
      const { drainSandboxLease } = createSandboxLeaseActivities(reaperServices(), {
        terminateBox: spy.fn,
      });
      const result = await drainSandboxLease({
        target: {
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.groupId,
          instanceId,
          leaseEpoch: 12,
        },
        timeoutClass: "fast",
        snapshotTimeoutMs: 60_000,
        captureTimeoutMs: 120_000,
        operationId: crypto.randomUUID(),
      });
      expect(result.status).not.toBe("terminated");
      expect(spy.calls).toHaveLength(0);
      expect(spy.persisted).toHaveLength(0);
      const [process] = await admin`select state,supervision_receipt,supervision_output_captured
        from sandbox_retained_processes where id=${processId}`;
      expect(process).toMatchObject({
        state: "active",
        supervision_receipt: null,
        supervision_output_captured: false,
      });
      const [parent] =
        await admin`select settled_at from sandbox_workspace_mutation_admissions where id=${admission.id}`;
      expect(parent!.settled_at).toBeNull();
      expect((await readLease(db, ids.workspaceId, ids.groupId))?.archiveGeneration).toBeNull();
      if (supervision === "native") {
        // Proof-backed native settlement still permits the ordinary drain.
        const processScope = {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          processId,
        };
        const persistence = retainedProviderCommandPersistence(db, processScope);
        const command = await persistence.load();
        if (command?.kind !== "modal-router-v1" || !command.supervision)
          throw new Error("Missing native fixture");
        await persistence.recordSupervisionReceipt({
          protocol: "native-subreaper-v1",
          invocationId: command.supervision.invocationId,
          receiptId: crypto.randomUUID(),
          leaderExitCode: 0,
        });
        const terminal = structuredClone(command);
        for (const stream of [terminal.streams.stdout, terminal.streams.stderr]) {
          stream.eof = true;
          stream.exitCode = 0;
        }
        await captureRetainedRouterOutput(db, processScope, {
          expected: command,
          command: terminal,
          stdout: "",
          stderr: "",
        });
        const retained = await getRetainedProcess(db, processScope);
        expect(
          (
            await settleRetainedProcess(db, {
              ...processScope,
              expected: retainedProcessSettlementIdentity(retained!),
              outcome: "exited",
              exitCode: 0,
              reason: "provider_exit_banner",
              idleGraceMs: 1,
            })
          ).settled,
        ).toBe(true);
        // Discard only the deliberately injected, byte-less test claim; the
        // ordinary drain now creates and publishes its own verified capture.
        await admin`update sandbox_leases set archive_capture_published_at=null,
          unobservable_command_drain_ids=null where id=${leaseId}`;
        expect(
          await releaseWorkspaceArchiveCapture(db, {
            ...scope,
            captureId,
            expectedEpoch: 12,
            expectedInstanceId: instanceId,
          }),
        ).toBe(true);
        expect(
          (
            await drainSandboxLease({
              target: {
                workspaceId: ids.workspaceId,
                sandboxGroupId: ids.groupId,
                instanceId,
                leaseEpoch: 12,
              },
              timeoutClass: "fast",
              snapshotTimeoutMs: 60_000,
              captureTimeoutMs: 120_000,
              operationId: crypto.randomUUID(),
            })
          ).status,
        ).toBe("terminated");
        expect(spy.calls).toHaveLength(1);
        expect(spy.persisted).toContainEqual({ group: ids.groupId, wrote: true });
      }
    }, 180_000);
  }

  for (const [lateExit, providerErrors] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ] as const) {
    test(`idle legacy commands use the existing drain; late exit=${lateExit}, provider errors=${providerErrors}`, async () => {
      if (!available) throw new Error("Real PostgreSQL required for idle drain regression");
      const ids = await freshWorkspace();
      const attempt = await freshWarmSnapshotAttempt(ids);
      ids.groupId = attempt.sandboxGroupId;
      const instanceId = "box-unknown-idle";
      const leaseId = await insertLease(ids, {
        liveness: "warm",
        refcount: 1,
        turnHolders: 1,
        leaseEpoch: 12,
        expiresInMs: 600_000,
        instanceId,
        backend: "modal",
        resumeBackendId: "modal",
        resumeState: {
          backendId: "modal",
          sessionState: { providerState: { sandboxId: instanceId } },
        },
      });
      await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
      const admission = await advanceWorkspaceGeneration(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        ...attempt,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 12,
        expectedInstanceId: instanceId,
        operation: "unknownIdleCommand",
        routeKind: "home",
        routeTargetId: null,
        routeEpoch: 0,
      });
      const processId = crypto.randomUUID();
      await retainWorkspaceMutationProcess(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        processId,
        providerSessionId: 41,
        admissionId: admission.id,
        admittedWorkspaceGeneration: admission.workspaceGeneration,
        operation: "unknownIdleCommand",
        providerBinding: MODAL_PROVIDER_BINDING,
        backgroundCommand: { commandId: processId, command: "legacy background command" },
        owner: {
          kind: "turn",
          turnId: attempt.turnId,
          executionGeneration: attempt.executionGeneration,
          attemptId: attempt.attemptId,
          holderId: attempt.holderId,
          sandboxGroupId: ids.groupId,
          expectedEpoch: 12,
          expectedInstanceId: instanceId,
          routeKind: "home",
          routeTargetId: null,
          routeEpoch: 0,
        },
      });
      const scope = {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        idleCommandContainmentMs: 1,
      };
      await admin`update sandbox_retained_processes set
        last_reconcile_outcome = 'quarantined_process_observation_unavailable',
        started_at = now() - interval '2 minutes',
      reconcile_after = now() + interval '24 hours' where id = ${processId}`;
      const commandScope = {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
      };
      expect((await listSessionBackgroundCommands(db, commandScope))[0]?.observationStatus).toBe(
        "unavailable",
      );
      expect(
        (await getSessionBackgroundCommand(db, { ...commandScope, commandId: processId }))
          ?.observationStatus,
      ).toBe("unavailable");
      expect(
        (
          await backgroundCommandActivityForSessions(db, {
            ...commandScope,
            sessionIds: [attempt.sessionId],
          })
        ).get(attempt.sessionId),
      ).toMatchObject({ count: 1, unavailableCount: 1 });
      if (providerErrors) {
        // Repeated observer errors without any stop intent: command health is
        // not the containment policy, whole-group idleness is.
        await admin`update sandbox_retained_processes set last_reconcile_outcome = 'provider_error',
          reconcile_attempts = 7 where id = ${processId}`;
      }
      expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
      await admin`delete from sandbox_lease_holders where lease_id = ${leaseId} and kind = 'turn'`;
      // A live attempt without a holder is still protected.
      expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
      await admin`update session_turn_attempts set state = 'closed', outcome = 'completed',
      closed_at = now(), quiesced_at = now() where id = ${attempt.attemptId}`;
      await insertHolder(ids, leaseId, "viewer", "viewer-idle-regression", 0, attempt.sessionId);
      expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
      await admin`delete from sandbox_lease_holders where lease_id = ${leaseId} and kind = 'viewer'`;
      await admin`update sandbox_leases set refcount = 1, turn_holders = 0, viewer_holders = 0 where id = ${leaseId}`;
      const sibling = await freshWarmSnapshotAttempt({ ...ids, sandboxGroupId: ids.groupId });
      expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
      await admin`update session_turn_attempts set state = 'closed', outcome = 'completed',
      closed_at = now(), quiesced_at = null where id = ${sibling.attemptId}`;
      expect(
        await enrollRetainedCommandContainment(db, { ...scope, idleCommandContainmentMs: 60_000 }),
      ).toBeNull();
      await admin`update session_turn_attempts set quiesced_at = null, closed_at = now() - interval '2 minutes'
      where id in (${sibling.attemptId}, ${attempt.attemptId})`;
      // Both turns settled: an open turn in any group session would still block.
      expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
      await admin`update session_turns set status = 'completed', active_attempt_id = null,
        finished_at = now() - interval '2 minutes'
        where id in (${sibling.turnId}, ${attempt.turnId})`;
      await admin`update sessions set status = 'idle', active_turn_id = null
        where id in (${sibling.sessionId}, ${attempt.sessionId})`;
      await verifyPendingQuiescenceBlocks(ids, sibling, async () => {
        expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
      });
      const child = await advanceWorkspaceGenerationForRetainedProcess(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        processId,
        operation: "pollUnknownCommand",
      });
      expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
      await verifyRetainedProcessMutationSettlement(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        processId,
        operation: "pollUnknownCommand",
        admission: child,
        outcome: "resolved",
      });
      // The child write just settled: that admission is fresh activity.
      expect(
        await enrollRetainedCommandContainment(db, { ...scope, idleCommandContainmentMs: 60_000 }),
      ).toBeNull();
      if (!lateExit) {
        const ordinaryIds = await freshWorkspace();
        await insertLease(ordinaryIds, {
          liveness: "draining",
          refcount: 0,
          leaseEpoch: 1,
          expiresInMs: -60_000,
          instanceId: "ordinary-drain",
        });
        const trigger = `idle_drain_failure_${crypto.randomUUID().replaceAll("-", "")}`;
        await admin.unsafe(`create function ${trigger}() returns trigger language plpgsql as $$
          begin if new.id = '${leaseId}'::uuid then raise exception 'injected enrollment failure'; end if; return new; end $$`);
        await admin.unsafe(`create trigger ${trigger} before update of unobservable_command_checked_at
          on sandbox_leases for each row execute function ${trigger}()`);
        const failures: unknown[] = [];
        try {
          const inventory = await reapStaleLeaseHoldersGlobal(db, {
            viewerHolderTtlMs: 60_000,
            idleGraceMs: REAPER_SETTINGS.sandboxIdleGraceMs,
            idleCommandContainmentMs: 1,
            onCommandContainmentError: (error) => {
              failures.push(error);
            },
          });
          expect(inventory.some((row) => row.sandboxGroupId === ordinaryIds.groupId)).toBe(true);
          expect(failures).toHaveLength(1);
          expect(inventory.some((row) => row.sandboxGroupId === ids.groupId)).toBe(false);
        } finally {
          await admin.unsafe(`drop trigger ${trigger} on sandbox_leases`);
          await admin.unsafe(`drop function ${trigger}()`);
          await admin`delete from sandbox_leases where workspace_id = ${ordinaryIds.workspaceId}`;
        }
      }
      const target = (
        await reapStaleLeaseHoldersGlobal(db, {
          viewerHolderTtlMs: 60_000,
          idleGraceMs: REAPER_SETTINGS.sandboxIdleGraceMs,
          idleCommandContainmentMs: 1,
        })
      ).find((row) => row.sandboxGroupId === ids.groupId);
      expect(target).toBeDefined();
      expect(
        (
          await getRetainedProcess(db, {
            workspaceId: ids.workspaceId,
            sessionId: attempt.sessionId,
            processId,
          })
        )?.state,
      ).toBe("active");
      const failedCapture = createSandboxLeaseActivities(reaperServices(), {
        terminateBox: async () => {
          throw new Error("snapshot unavailable");
        },
      });
      await expect(
        failedCapture.drainSandboxLease({
          target: target!,
          timeoutClass: "fast",
          snapshotTimeoutMs: 60_000,
          captureTimeoutMs: 120_000,
          operationId: crypto.randomUUID(),
        }),
      ).rejects.toThrow("snapshot unavailable");
      expect((await readLease(db, ids.workspaceId, ids.groupId))?.liveness).toBe("draining");
      expect(
        (
          await getRetainedProcess(db, {
            workspaceId: ids.workspaceId,
            sessionId: attempt.sessionId,
            processId,
          })
        )?.state,
      ).toBe("active");
      const [held] = await admin<{ count: number }[]>`select count(*)::integer as count
      from sandbox_lease_holders where lease_id = ${leaseId} and kind = 'process'`;
      expect(held?.count).toBe(1);
      if (lateExit) {
        const process = await getRetainedProcess(db, {
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          processId,
        });
        await settleRetainedProcess(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          processId,
          expected: retainedProcessSettlementIdentity(process!),
          outcome: "exited",
          exitCode: 17,
          reason: "provider completion after enrollment",
          idleGraceMs: 1,
        });
      }
      const spy = makeTerminateSpy();
      const { drainSandboxLease } = createSandboxLeaseActivities(reaperServices(), {
        terminateBox: spy.fn,
      });
      const result = await drainSandboxLease({
        target: target!,
        timeoutClass: "fast",
        snapshotTimeoutMs: 60_000,
        captureTimeoutMs: 120_000,
        operationId: crypto.randomUUID(),
      });
      expect(result.status).toBe("terminated");
      expect(spy.persisted).toContainEqual({ group: ids.groupId, wrote: true });
      expect(
        (await getSessionBackgroundCommand(db, { ...commandScope, commandId: processId }))
          ?.observationStatus,
      ).toBeUndefined();
      expect(
        (
          await backgroundCommandActivityForSessions(db, {
            ...commandScope,
            sessionIds: [attempt.sessionId],
          })
        ).size,
      ).toBe(0);
      expect((await readLease(db, ids.workspaceId, ids.groupId))?.liveness).toBe("cold");
      expect(
        (
          await getRetainedProcess(db, {
            workspaceId: ids.workspaceId,
            sessionId: attempt.sessionId,
            processId,
          })
        )?.state,
      ).toBe(lateExit ? "exited" : "lost");
    }, 180_000);
  }

  test("deadline rotation saves files with both stubborn and unobservable legacy commands", async () => {
    if (!available) throw new Error("Real PostgreSQL required for deadline capture regression");
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const instanceId = "box-stubborn-deadline-command";
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 12,
      expiresInMs: 600_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
    const admission = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 12,
      expectedInstanceId: instanceId,
      operation: "stubbornDeadlineCommand",
      routeKind: "home",
      routeTargetId: null,
      routeEpoch: 0,
    });
    const processId = crypto.randomUUID();
    await retainWorkspaceMutationProcess(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      processId,
      providerSessionId: 41,
      admissionId: admission.id,
      admittedWorkspaceGeneration: admission.workspaceGeneration,
      operation: "stubbornDeadlineCommand",
      providerBinding: MODAL_PROVIDER_BINDING,
      backgroundCommand: { commandId: processId, command: "legacy command ignoring Ctrl-C" },
      owner: {
        kind: "turn",
        turnId: attempt.turnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 12,
        expectedInstanceId: instanceId,
        routeKind: "home",
        routeTargetId: null,
        routeEpoch: 0,
      },
    });
    const secondAdmission = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 12,
      expectedInstanceId: instanceId,
      operation: "unobservableDeadlineCommand",
      routeKind: "home",
      routeTargetId: null,
      routeEpoch: 0,
    });
    const secondProcessId = crypto.randomUUID();
    await retainWorkspaceMutationProcess(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      processId: secondProcessId,
      providerSessionId: 42,
      admissionId: secondAdmission.id,
      admittedWorkspaceGeneration: secondAdmission.workspaceGeneration,
      operation: "unobservableDeadlineCommand",
      providerBinding: MODAL_PROVIDER_BINDING,
      backgroundCommand: { commandId: secondProcessId, command: "legacy PTY render" },
      owner: {
        kind: "turn",
        turnId: attempt.turnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 12,
        expectedInstanceId: instanceId,
        routeKind: "home",
        routeTargetId: null,
        routeEpoch: 0,
      },
    });
    await admin`update sandbox_leases set rotation_requested_at = now() - interval '3 minutes',
      rotation_reason = 'provider_deadline',
      provider_created_at = now() - interval '30 minutes',
      provider_deadline_at = now() + interval '30 minutes'
      where id = ${leaseId}`;
    await admin`update sandbox_retained_processes set
      started_at = now(), reconcile_attempts = 1,
      last_reconcile_outcome = 'provider_running',
      cancellation_requested_at = now() - interval '3 minutes', cancellation_reason = 'provider_deadline',
      deadline_cancellation_requested_at = now() - interval '3 minutes'
      where id = ${processId}`;
    await admin`update sandbox_retained_processes set
      started_at = now(), reconcile_attempts = 1,
      last_reconcile_outcome = 'quarantined_process_observation_unavailable',
      cancellation_requested_at = now() - interval '3 minutes', cancellation_reason = 'provider_deadline',
      deadline_cancellation_requested_at = now() - interval '3 minutes'
      where id = ${secondProcessId}`;
    const scope = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      idleCommandContainmentMs: 30 * 60_000,
    };
    // A live owner remains a writer, even after the command stop window.
    expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
    await admin`delete from sandbox_lease_holders where lease_id = ${leaseId} and kind = 'turn'`;
    await admin`update session_turn_attempts set state = 'closed', outcome = 'completed',
      closed_at = now() - interval '3 minutes', quiesced_at = null
      where id = ${attempt.attemptId}`;
    // The command itself still gets the full stop window.
    expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
    // Deadline capture must not depend on an observer reason or a crashed claim.
    const strandedClaimId = crypto.randomUUID();
    await admin`update sandbox_retained_processes
      set last_reconcile_outcome = 'future_provider_observer_state',
          reconcile_claim_id = ${strandedClaimId},
          reconcile_claimed_at = now() - interval '3 minutes',
          reconcile_after = now() + interval '2 minutes'
      where id = ${secondProcessId}`;
    await admin`update sandbox_retained_processes
      set started_at = now() - interval '3 minutes' where id in (${processId}, ${secondProcessId})`;
    // A closed owner with pending quiescence (an unsettled interruption or
    // writer) cannot license the capture, whatever its outcome.
    await verifyPendingQuiescenceBlocks(ids, attempt, async () => {
      expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
    });
    const strandedProcess = await getRetainedProcess(db, {
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      processId: secondProcessId,
    });
    expect(strandedProcess).not.toBeNull();
    expect(await enrollRetainedCommandContainment(db, scope)).not.toBeNull();
    const target = (
      await reapStaleLeaseHoldersGlobal(db, {
        viewerHolderTtlMs: 60_000,
        idleGraceMs: 15 * 60_000,
        idleCommandContainmentMs: scope.idleCommandContainmentMs,
      })
    ).find((row) => row.sandboxGroupId === ids.groupId);
    expect(target).toBeDefined();
    expect((await readLease(db, ids.workspaceId, ids.groupId))?.liveness).toBe("draining");
    expect(
      (
        await getRetainedProcess(db, {
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          processId,
        })
      )?.state,
    ).toBe("active");
    const spy = makeTerminateSpy();
    const { drainSandboxLease } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: spy.fn,
    });
    const result = await drainSandboxLease({
      target: target!,
      timeoutClass: "fast",
      snapshotTimeoutMs: 60_000,
      captureTimeoutMs: 120_000,
      operationId: crypto.randomUUID(),
    });
    expect(result.status).toBe("terminated");
    expect(spy.persisted).toContainEqual({ group: ids.groupId, wrote: true });
    expect((await readLease(db, ids.workspaceId, ids.groupId))?.liveness).toBe("cold");
    expect(
      (
        await getRetainedProcess(db, {
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          processId,
        })
      )?.state,
    ).toBe("lost");
    expect(
      await deferRetainedProcessReconciliation(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        processId: secondProcessId,
        expected: retainedProcessSettlementIdentity(strandedProcess!),
        claimId: strandedClaimId,
        outcome: "provider_running",
        retryAfterMs: 1,
      }),
    ).toBe(false);
    expect(
      (
        await getRetainedProcess(db, {
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          processId: secondProcessId,
        })
      )?.state,
    ).toBe("lost");
  }, 180_000);

  test("deadline rotation can enroll a returned direct request's retained command", async () => {
    if (!available) throw new Error("Real PostgreSQL required for deadline capture regression");
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const instanceId = "box-direct-deadline-command";
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      leaseEpoch: 12,
      expiresInMs: 600_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    const requestId = crypto.randomUUID();
    const holderId = `direct:${requestId}`;
    await insertHolder(ids, leaseId, "direct", holderId, 0, attempt.sessionId);
    const admission = await advanceWorkspaceGenerationForDirectRequest(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      requestId,
      holderId,
      initiatorSubjectId: "direct-deadline-test",
      sandboxGroupId: ids.groupId,
      expectedEpoch: 12,
      expectedInstanceId: instanceId,
      routeTargetId: null,
      routeEpoch: 0,
      operation: "directDeadlineCommand",
    });
    const processId = crypto.randomUUID();
    await retainWorkspaceMutationProcess(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      processId,
      providerSessionId: 43,
      admissionId: admission.id,
      admittedWorkspaceGeneration: admission.workspaceGeneration,
      operation: "directDeadlineCommand",
      providerBinding: MODAL_PROVIDER_BINDING,
      owner: {
        kind: "direct",
        requestId,
        holderId,
        initiatorSubjectId: "direct-deadline-test",
        sandboxGroupId: ids.groupId,
        expectedEpoch: 12,
        expectedInstanceId: instanceId,
        routeTargetId: null,
        routeEpoch: 0,
      },
    });
    await admin`update sandbox_leases set rotation_requested_at = now() - interval '3 minutes',
      rotation_reason = 'provider_deadline',
      provider_created_at = now() - interval '30 minutes',
      provider_deadline_at = now() + interval '30 minutes'
      where id = ${leaseId}`;
    await admin`update sandbox_retained_processes set
      started_at = now() - interval '3 minutes', reconcile_attempts = 1,
      last_reconcile_outcome = 'provider_running',
      cancellation_requested_at = now() - interval '3 minutes', cancellation_reason = 'provider_deadline',
      deadline_cancellation_requested_at = now() - interval '3 minutes'
      where id = ${processId}`;
    await admin`update session_turn_attempts set state = 'closed', outcome = 'completed',
      closed_at = now() - interval '3 minutes', quiesced_at = now() - interval '3 minutes'
      where id = ${attempt.attemptId}`;
    const scope = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      idleCommandContainmentMs: 30 * 60_000,
    };
    expect(await enrollRetainedCommandContainment(db, scope)).toBeNull();
    await releaseLeaseHolder(db, {
      ...scope,
      kind: "direct",
      holderId,
    });
    const target = await enrollRetainedCommandContainment(db, scope);
    expect(target).not.toBeNull();
    const spy = makeTerminateSpy();
    const { drainSandboxLease } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: spy.fn,
    });
    expect(
      (
        await drainSandboxLease({
          target: target!,
          timeoutClass: "fast",
          snapshotTimeoutMs: 60_000,
          captureTimeoutMs: 120_000,
          operationId: crypto.randomUUID(),
        })
      ).status,
    ).toBe("terminated");
  }, 180_000);

  test("(1b-retained-race) yielded success is tracked once before stale-route rejection and remains settleable", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 12,
      expiresInMs: 600_000,
      instanceId: "box-retained-race",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-retained-race" } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    const admission = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 12,
      expectedInstanceId: "box-retained-race",
      operation: "yieldBeforeRouteMove",
      routeKind: "active",
      routeTargetId: null,
      routeEpoch: 0,
    });
    await admin`
      update sessions set active_epoch = 1
      where workspace_id = ${ids.workspaceId} and id = ${attempt.sessionId}`;

    const processId = crypto.randomUUID();
    const promote = () =>
      retainWorkspaceMutationProcess(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        processId,
        providerSessionId: 41,
        admissionId: admission.id,
        admittedWorkspaceGeneration: admission.workspaceGeneration,
        operation: "yieldBeforeRouteMove",
        providerBinding: MODAL_PROVIDER_BINDING,
        owner: {
          kind: "turn",
          turnId: attempt.turnId,
          executionGeneration: attempt.executionGeneration,
          attemptId: attempt.attemptId,
          holderId: attempt.holderId,
          sandboxGroupId: ids.groupId,
          expectedEpoch: 12,
          expectedInstanceId: "box-retained-race",
          routeKind: "active",
          routeTargetId: null,
          routeEpoch: 0,
        },
      });
    const stale = await promote().catch((error) => error);
    expect(stale).toBeInstanceOf(SandboxRetainedProcessPromotionFencedError);
    expect(stale).toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect((stale as SandboxWorkspaceMutationFencedError).code).toBe("route_fenced");
    expect((stale as SandboxRetainedProcessPromotionFencedError).process).toMatchObject({
      id: processId,
      providerSessionId: 41,
      state: "active",
    });

    const retained = await admin<
      {
        providerOutcome: string | null;
        settledAt: Date | null;
        processCount: number;
        holderCount: number;
        state: string;
        startedAt: Date;
      }[]
    >`
      select admission.provider_outcome as "providerOutcome",
        admission.settled_at as "settledAt", process.state,
        process.started_at as "startedAt",
        (select count(*)::integer from sandbox_retained_processes child
          where child.parent_admission_id = admission.id) as "processCount",
        (select count(*)::integer from sandbox_lease_holders holder
          where holder.lease_id = admission.lease_id and holder.kind = 'process'
            and holder.holder_id = ${`process:${processId}`}) as "holderCount"
      from sandbox_workspace_mutation_admissions admission
      join sandbox_retained_processes process on process.parent_admission_id = admission.id
      where admission.id = ${admission.id}`;
    expect(retained[0]).toMatchObject({
      providerOutcome: "retained",
      settledAt: null,
      processCount: 1,
      holderCount: 1,
      state: "active",
    });
    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 12,
        expectedInstanceId: "box-retained-race",
        liveness: "warm",
      }),
    ).toBeNull();

    // A retained process remains durable audit/lifecycle truth, but once a
    // successor provider identity owns the lease it is no longer a write lock on
    // that different filesystem. Historical rows used to block this preflight
    // forever because the guard matched only lease_id.
    await admin`
      update sandbox_leases
      set lease_epoch = 13, instance_id = 'box-retained-successor'
      where id = ${leaseId}
    `;
    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 13,
        expectedInstanceId: "box-retained-successor",
        liveness: "warm",
      }),
    ).toMatchObject({ workspaceGeneration: admission.workspaceGeneration });
    await admin`
      update sandbox_leases
      set lease_epoch = 12, instance_id = 'box-retained-race'
      where id = ${leaseId}
    `;

    const replay = await promote().catch((error) => error);
    expect(replay).toBeInstanceOf(SandboxRetainedProcessPromotionFencedError);
    expect(replay).toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect((replay as SandboxWorkspaceMutationFencedError).code).toBe("route_fenced");
    const [afterReplay] = await admin<{ count: number; startedAt: Date }[]>`
      select count(*)::integer as count, min(started_at) as "startedAt"
      from sandbox_retained_processes where parent_admission_id = ${admission.id}`;
    expect(afterReplay?.count).toBe(1);
    expect(afterReplay?.startedAt.getTime()).toBe(retained[0]?.startedAt.getTime());

    const durableProcess = await getRetainedProcess(db, {
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      processId,
    });
    if (!durableProcess) throw new Error("Expected durable retained process");
    await settleRetainedProcess(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      processId,
      expected: retainedProcessSettlementIdentity(durableProcess),
      outcome: "exited",
      exitCode: 0,
      reason: "provider exited after stale-route promotion",
      idleGraceMs: REAPER_SETTINGS.sandboxIdleGraceMs,
    });
    const [terminal] = await admin<
      { providerOutcome: string | null; settledAt: Date | null; state: string }[]
    >`
      select admission.provider_outcome as "providerOutcome",
        admission.settled_at as "settledAt", process.state
      from sandbox_workspace_mutation_admissions admission
      join sandbox_retained_processes process on process.parent_admission_id = admission.id
      where admission.id = ${admission.id}`;
    expect(terminal).toMatchObject({
      providerOutcome: "resolved",
      state: "exited",
    });
    expect(terminal?.settledAt).toBeInstanceOf(Date);
    expect(
      await readWorkspaceArchiveCapturePreflight(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 12,
        expectedInstanceId: "box-retained-race",
        liveness: "warm",
      }),
    ).toMatchObject({ workspaceGeneration: admission.workspaceGeneration });
  }, 60_000);

  test("(1b-provider-loss) exact provider loss closes only matching process/admission/PTY blockers", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const lostEpoch = 20;
    const lostInstanceId = "box-provider-loss";
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: lostEpoch,
      expiresInMs: 600_000,
      instanceId: lostInstanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: lostInstanceId } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);

    const promote = async (operation: string, providerSessionId: number) => {
      const admission = await advanceWorkspaceGeneration(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        ...attempt,
        sandboxGroupId: ids.groupId,
        expectedEpoch: lostEpoch,
        expectedInstanceId: lostInstanceId,
        operation,
      });
      const processId = crypto.randomUUID();
      await retainWorkspaceMutationProcess(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        processId,
        providerSessionId,
        admissionId: admission.id,
        admittedWorkspaceGeneration: admission.workspaceGeneration,
        operation,
        providerBinding: MODAL_PROVIDER_BINDING,
        owner: {
          kind: "turn",
          turnId: attempt.turnId,
          executionGeneration: attempt.executionGeneration,
          attemptId: attempt.attemptId,
          holderId: attempt.holderId,
          sandboxGroupId: ids.groupId,
          expectedEpoch: lostEpoch,
          expectedInstanceId: lostInstanceId,
          routeKind: admission.routeKind,
          routeTargetId: admission.routeTargetId,
          routeEpoch: admission.routeEpoch,
        },
      });
      return { admission, processId, providerSessionId };
    };

    const terminal = await promote("terminalBeforeProviderLoss", 51);
    const terminalProcess = await getRetainedProcess(db, {
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      processId: terminal.processId,
    });
    if (!terminalProcess) throw new Error("Expected durable retained process");
    await settleRetainedProcess(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      processId: terminal.processId,
      expected: retainedProcessSettlementIdentity(terminalProcess),
      outcome: "exited",
      exitCode: 0,
      reason: "provider exited before instance loss",
      idleGraceMs: REAPER_SETTINGS.sandboxIdleGraceMs,
    });
    const active = await promote("activeAtProviderLoss", 52);
    const orphan = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: lostEpoch,
      expectedInstanceId: lostInstanceId,
      operation: "orphanAtProviderLoss",
    });

    const ptyId = crypto.randomUUID();
    await admin`
      insert into sandbox_pty_sessions (
        id, account_id, workspace_id, session_id, lease_id, sandbox_group_id,
        retained_process_id, open_admission_id, exec_session_id, lease_epoch,
        provider_backend, provider_instance_id, route_kind, route_target_id,
        route_epoch, cols, rows, shell, cwd, status, opened_by
      ) values (
        ${ptyId}, ${ids.accountId}, ${ids.workspaceId}, ${attempt.sessionId},
        ${leaseId}, ${ids.groupId}, ${active.processId}, ${active.admission.id},
        ${active.providerSessionId}, ${lostEpoch}, 'modal', ${lostInstanceId},
        ${active.admission.routeKind}, ${active.admission.routeTargetId},
        ${active.admission.routeEpoch}, 120, 40, '/bin/bash', '/workspace',
        'open', 'provider-loss-test'
      )`;

    // A deliberately impossible future-provider row proves the cleanup predicate
    // never broadens from the exact lost identity. It remains a blocker for an
    // independent reconciliation rather than being forged terminal here.
    const unrelatedAdmissionId = crypto.randomUUID();
    const unrelatedProcessId = crypto.randomUUID();
    const unrelatedHolderId = `process:${unrelatedProcessId}`;
    await admin`
      update sandbox_leases set workspace_generation = workspace_generation + 1
      where id = ${leaseId}`;
    const [generation] = await admin<{ workspaceGeneration: number }[]>`
      select workspace_generation as "workspaceGeneration" from sandbox_leases where id = ${leaseId}`;
    await admin`
      insert into sandbox_workspace_mutation_admissions (
        id, account_id, workspace_id, lease_id, sandbox_group_id, session_id,
        actor_kind, actor_id, turn_id, attempt_id, execution_generation,
        holder_kind, holder_id, lease_epoch, provider_backend,
        provider_instance_id, route_kind, route_target_id, route_epoch,
        workspace_generation, operation, provider_outcome
      ) values (
        ${unrelatedAdmissionId}, ${ids.accountId}, ${ids.workspaceId}, ${leaseId},
        ${ids.groupId}, ${attempt.sessionId}, 'turn', ${attempt.attemptId},
        ${attempt.turnId}, ${attempt.attemptId}, ${attempt.executionGeneration},
        'turn', ${attempt.holderId}, ${lostEpoch + 1}, 'modal', 'future-provider',
        'home', null, 0, ${generation!.workspaceGeneration},
        'futureProviderProcess', 'retained'
      )`;
    await admin`
      insert into sandbox_lease_holders (
        account_id, workspace_id, lease_id, kind, holder_id, subject_id
      ) values (
        ${ids.accountId}, ${ids.workspaceId}, ${leaseId}, 'process',
        ${unrelatedHolderId}, ${attempt.sessionId}
      )`;
    await admin`
      insert into sandbox_retained_processes (
        id, account_id, workspace_id, session_id, lease_id, sandbox_group_id,
        parent_admission_id, holder_id, owner_actor_kind, owner_actor_id,
        owner_turn_id, owner_attempt_id, owner_execution_generation, lease_epoch,
        provider_backend, provider_instance_id, route_kind, route_target_id,
        route_epoch, provider_session_id, state
      ) values (
        ${unrelatedProcessId}, ${ids.accountId}, ${ids.workspaceId},
        ${attempt.sessionId}, ${leaseId}, ${ids.groupId}, ${unrelatedAdmissionId},
        ${unrelatedHolderId}, 'turn', ${attempt.attemptId}, ${attempt.turnId},
        ${attempt.attemptId}, ${attempt.executionGeneration}, ${lostEpoch + 1},
        'modal', 'future-provider', 'home', null, 0, 53, 'active'
      )`;
    await admin`
      update sandbox_leases set refcount = refcount + 1 where id = ${leaseId}`;

    const pendingLoss: { value?: ReturnType<typeof markWarmLeaseInstanceLost> } = {};
    await admin.begin(async (tx) => {
      const [locker] = await tx<{ pid: number }[]>`
        select pg_backend_pid()::integer as pid`;
      await tx`
        select id from sandbox_retained_processes
        where id = ${active.processId}
        for update`;
      pendingLoss.value = markWarmLeaseInstanceLost(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: lostEpoch,
        expectedInstanceId: lostInstanceId,
        diagnostic: "provider_not_found_test",
      });

      // Wait until loss cleanup is physically blocked on the process row held
      // above. It must not hold the lease while waiting: ordinary process
      // settlement takes process -> admission -> lease, and the reverse order
      // creates a deterministic deadlock cycle.
      let processWaitObserved = false;
      for (let pollIndex = 0; pollIndex < 200; pollIndex += 1) {
        const [state] = await admin<{ blocked: boolean }[]>`
          select exists (
            select 1 from pg_stat_activity
            where ${locker!.pid} = any(pg_blocking_pids(pid))
              and wait_event_type = 'Lock'
              and query ilike '%sandbox_retained_processes%'
          ) as blocked`;
        if (state?.blocked) {
          processWaitObserved = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(processWaitObserved).toBe(true);
      await tx`set local lock_timeout = '5s'`;
      await tx`select id from sandbox_leases where id = ${leaseId} for update`;
    });
    const loss = await pendingLoss.value!;
    expect(loss.status).toBe("marked");
    if (loss.status !== "marked") throw new Error("Expected exact provider loss to win");
    expect(loss.settlement).toEqual({
      processesLost: 1,
      admissionsRejected: 2,
      ptysClosed: 1,
      processHoldersDeleted: 1,
    });
    expect(loss.lease).toMatchObject({
      liveness: "cold",
      leaseEpoch: lostEpoch + 1,
      refcount: 2,
      turnHolders: 1,
      viewerHolders: 0,
      archiveComplete: false,
    });

    const processes = await admin<
      { id: string; state: string; reason: string | null; exitCode: number | null }[]
    >`
      select id, state, settlement_reason as reason, exit_code as "exitCode"
      from sandbox_retained_processes
      where lease_id = ${leaseId} order by provider_session_id`;
    expect(processes).toEqual([
      {
        id: terminal.processId,
        state: "exited",
        reason: "provider exited before instance loss",
        exitCode: 0,
      },
      {
        id: active.processId,
        state: "lost",
        reason: "provider_instance_lost",
        exitCode: null,
      },
      { id: unrelatedProcessId, state: "active", reason: null, exitCode: null },
    ]);
    const admissions = await admin<{ id: string; outcome: string | null; settled: boolean }[]>`
      select id, provider_outcome as outcome, settled_at is not null as settled
      from sandbox_workspace_mutation_admissions
      where id in (${active.admission.id}, ${orphan.id}, ${unrelatedAdmissionId})
      order by workspace_generation`;
    expect(admissions).toEqual([
      { id: active.admission.id, outcome: "rejected", settled: true },
      { id: orphan.id, outcome: "rejected", settled: true },
      { id: unrelatedAdmissionId, outcome: "retained", settled: false },
    ]);
    const [pty] = await admin<{ status: string; closedAt: Date | null }[]>`
      select status, closed_at as "closedAt" from sandbox_pty_sessions where id = ${ptyId}`;
    expect(pty?.status).toBe("closed");
    expect(pty?.closedAt).toBeInstanceOf(Date);
    const holders = await admin<{ holderId: string }[]>`
      select holder_id as "holderId" from sandbox_lease_holders
      where lease_id = ${leaseId} and kind = 'process' order by holder_id`;
    expect(holders).toEqual([{ holderId: unrelatedHolderId }]);

    const duplicate = await markWarmLeaseInstanceLost(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: lostEpoch,
      expectedInstanceId: lostInstanceId,
    });
    expect(duplicate.status).toBe("stale");
  }, 60_000);

  test("(1b-cold-loss-reconcile) pre-fix cold loss requires the exact observed tuple and preserves archive truth", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const lostEpoch = 30;
    const currentEpoch = 31;
    const lostInstanceId = "box-pre-fix-cold-loss";
    const archiveObjectId = "im-preview-cold-loss";
    const archiveBase64 = Buffer.from(
      `MODAL_SANDBOX_FS_SNAPSHOT_V1\n${JSON.stringify({ snapshot_id: archiveObjectId })}`,
    ).toString("base64");
    const capturedAtMs = Date.now() - 120_000;
    const descriptor = archiveDescriptor(archiveBase64, capturedAtMs);
    descriptor.workspace.sha256 = new Bun.CryptoHasher("sha256")
      .update("distinct-preview-workspace-tree")
      .digest("hex");
    descriptor.workspace.totalFileBytes = descriptor.archiveBytes + 17;
    const verifiedAt = new Date(Date.parse(descriptor.capturedAt) + 60_000).toISOString();
    const providerObject = {
      providerBackend: "modal",
      objectKind: "modal_filesystem_snapshot" as const,
      objectId: archiveObjectId,
      status: "exists" as const,
      observedAt: new Date(Date.now() - 30_000).toISOString(),
    };
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: lostEpoch,
      expiresInMs: 600_000,
      instanceId: lostInstanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: lostInstanceId } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
    const admission = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: lostEpoch,
      expectedInstanceId: lostInstanceId,
      operation: "preFixRetainedProcess",
    });
    const processId = crypto.randomUUID();
    await retainWorkspaceMutationProcess(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      processId,
      providerSessionId: 61,
      admissionId: admission.id,
      admittedWorkspaceGeneration: admission.workspaceGeneration,
      operation: "preFixRetainedProcess",
      providerBinding: MODAL_PROVIDER_BINDING,
      backgroundCommand: { commandId: processId, command: "pre-fix server" },
      owner: {
        kind: "turn",
        turnId: attempt.turnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: lostEpoch,
        expectedInstanceId: lostInstanceId,
        routeKind: admission.routeKind,
        routeTargetId: admission.routeTargetId,
        routeEpoch: admission.routeEpoch,
      },
    });
    const orphan = await advanceWorkspaceGeneration(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: lostEpoch,
      expectedInstanceId: lostInstanceId,
      operation: "preFixOrphanAdmission",
    });
    const observedAt = new Date().toISOString();
    const recovery = {
      provider: {
        status: "missing",
        instanceId: lostInstanceId,
        observedAt,
        diagnostic: "pre_fix_provider_loss",
      },
      archive: { status: "available", current: descriptor, previous: null },
      restore: {
        status: "ready",
        rematerializationId: null,
        selectedRevision: descriptor.revision,
        startedAt: descriptor.capturedAt,
        completedAt: descriptor.capturedAt,
      },
      workspace: {
        status: "ready",
        verifiedRevision: descriptor.revision,
        verifiedAt,
      },
    };
    await admin`
      update sandbox_leases set
        liveness = 'cold', instance_id = null, lease_epoch = ${currentEpoch},
        archive_generation = workspace_generation,
        resume_state = ${JSON.stringify({
          backendId: "modal",
          sessionState: {
            workspaceArchive: archiveBase64,
            workspaceArchiveMeta: descriptor,
          },
          opengeniRecovery: recovery,
        })}::text::jsonb
      where id = ${leaseId}`;
    await admin`
      update session_turn_attempts set
        state = 'closed', outcome = 'lease_lost_recoverable',
        closed_at = now(), quiesced_at = now()
      where id = ${attempt.attemptId}`;
    const before = await readLease(db, ids.workspaceId, ids.groupId);
    expect(before).toMatchObject({
      liveness: "cold",
      leaseEpoch: currentEpoch,
      workspaceGeneration: 2,
      archiveGeneration: 2,
      archiveComplete: true,
    });

    const exactInput = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      sandboxGroupId: ids.groupId,
      expectedLeaseId: leaseId,
      expectedBackend: "modal",
      expectedCurrentEpoch: currentEpoch,
      expectedLostEpoch: lostEpoch,
      expectedLostInstanceId: lostInstanceId,
      expectedRefcount: 2,
      expectedProviderBackend: "modal",
      expectedRouteKind: admission.routeKind,
      expectedRouteTargetId: admission.routeTargetId,
      expectedRouteEpoch: admission.routeEpoch,
      expectedWorkspaceGeneration: 2,
      expectedWorkspaceStatus: "ready" as const,
      expectedRestoreStatus: "ready" as const,
      expectedRestoreFailureCode: null,
      expectedArchiveGeneration: 2,
      expectedArchiveComplete: true,
      expectedArchiveDescriptorVersion: descriptor.version,
      expectedArchiveRevision: descriptor.revision,
      expectedArchiveObjectKind: "modal_filesystem_snapshot" as const,
      expectedArchiveObjectId: archiveObjectId,
      expectedDescriptorReferenceBytes: descriptor.archiveBytes,
      expectedDescriptorReferenceSha256: descriptor.archiveSha256,
      expectedReferenceBytes: descriptor.archiveBytes,
      expectedReferenceSha256: descriptor.archiveSha256,
      expectedTreeFingerprintAlgorithm: descriptor.workspace.algorithm,
      expectedTreeFingerprintSha256: descriptor.workspace.sha256,
      expectedTreeEntryCount: descriptor.workspace.entryCount,
      expectedTreeFileCount: descriptor.workspace.fileCount,
      expectedTotalFileBytes: descriptor.workspace.totalFileBytes,
      expectedArchiveCapturedAt: descriptor.capturedAt,
      expectedArchiveVerificationState: "verified" as const,
      expectedArchiveVerifiedRevision: descriptor.revision,
      expectedArchiveVerifiedAt: verifiedAt,
      providerObject,
    };

    const blockedPreview = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      expectedWorkspaceGeneration: 3,
    });
    expect(blockedPreview.status).toBe("blocked");
    expect(blockedPreview.blockers).toContain("workspace_generation_mismatch");
    expect(blockedPreview.database).toMatchObject({
      role: new URL(shared!.appUrl).username,
      roleSuperuser: false,
      roleBypassRls: false,
      transactionReadOnly: true,
      rowSecurity: true,
      forceRls: true,
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
    });
    const blockedApply = await reconcileColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      expectedWorkspaceGeneration: 3,
      expectedPreviewId: blockedPreview.previewId,
    });
    expect(blockedApply.status).toBe("blocked");
    const [stillActive] = await admin<{ state: string }[]>`
      select state from sandbox_retained_processes where id = ${processId}`;
    expect(stillActive?.state).toBe("active");

    const preview = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
    });
    expect(preview).toMatchObject({
      version: 1,
      status: "eligible",
      locator: {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        sandboxGroupId: ids.groupId,
      },
      session: {
        id: attempt.sessionId,
        sandboxGroupId: ids.groupId,
      },
      lease: {
        id: leaseId,
        backend: "modal",
        leaseEpoch: currentEpoch,
        refcount: 2,
        workspaceGeneration: 2,
        archiveGeneration: 2,
        archiveComplete: true,
        workspaceStatus: "ready",
        restoreStatus: "ready",
        restoreFailureCode: null,
      },
      expected: {
        archiveDescriptorVersion: descriptor.version,
        archiveRevision: descriptor.revision,
        archiveObjectKind: "modal_filesystem_snapshot",
        archiveObjectId,
        descriptorReferenceBytes: descriptor.archiveBytes,
        descriptorReferenceSha256: descriptor.archiveSha256,
        referenceBytes: descriptor.archiveBytes,
        referenceSha256: descriptor.archiveSha256,
        treeFingerprintAlgorithm: descriptor.workspace.algorithm,
        treeFingerprintSha256: descriptor.workspace.sha256,
        treeEntryCount: descriptor.workspace.entryCount,
        treeFileCount: descriptor.workspace.fileCount,
        totalFileBytes: descriptor.workspace.totalFileBytes,
        archiveCapturedAt: descriptor.capturedAt,
        archiveVerificationState: "verified",
        archiveVerifiedRevision: descriptor.revision,
        archiveVerifiedRevisionSupplied: true,
        archiveVerifiedAt: verifiedAt,
        archiveVerifiedAtSupplied: true,
      },
      archive: {
        descriptorVersion: descriptor.version,
        revision: descriptor.revision,
        objectKind: "modal_filesystem_snapshot",
        objectId: archiveObjectId,
        descriptorReferenceBytes: descriptor.archiveBytes,
        descriptorReferenceSha256: descriptor.archiveSha256,
        referenceBytes: descriptor.archiveBytes,
        referenceSha256: descriptor.archiveSha256,
        referenceVerified: true,
        treeFingerprintAlgorithm: descriptor.workspace.algorithm,
        treeFingerprintSha256: descriptor.workspace.sha256,
        entryCount: descriptor.workspace.entryCount,
        fileCount: descriptor.workspace.fileCount,
        totalFileBytes: descriptor.workspace.totalFileBytes,
        complete: true,
        verificationState: "verified",
        capturedAt: descriptor.capturedAt,
        verifiedRevision: descriptor.revision,
        verifiedAt,
        providerObservation: {
          providerBackend: "modal",
          objectKind: "modal_filesystem_snapshot",
          objectId: archiveObjectId,
          status: "exists",
          observedAt: providerObject.observedAt,
        },
      },
      active: {
        exactProcesses: 1,
        exactAdmissions: 2,
        exactPtys: 0,
        exactProcessHolders: 1,
        unmatchedProcesses: 0,
        unmatchedAdmissions: 0,
        unmatchedPtys: 0,
        unmatchedProcessHolders: 0,
        directHolders: 0,
        possibleWriterTurnHolders: 0,
        unknownTurnHolderLinks: 0,
        unsettledInterruptions: 0,
        inventoryComplete: true,
      },
      settlement: {
        processesLost: 1,
        admissionsRejected: 2,
        ptysClosed: 0,
        processHoldersDeleted: 1,
      },
      blockers: [],
    });
    expect(preview.identities.processes).toEqual([
      expect.objectContaining({
        id: processId,
        sessionId: attempt.sessionId,
        parentAdmissionId: admission.id,
        ownerTurnId: attempt.turnId,
        ownerAttemptId: attempt.attemptId,
        ownerExecutionGeneration: attempt.executionGeneration,
        providerBackend: "modal",
        provider_instance_id: lostInstanceId,
        routeKind: admission.routeKind,
        routeTargetId: admission.routeTargetId,
        routeEpoch: admission.routeEpoch,
        state: "active",
      }),
    ]);
    expect(preview.identities.admissions).toHaveLength(2);
    expect(preview.identities.holders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "turn",
          attemptId: attempt.attemptId,
          turnId: attempt.turnId,
          attemptExecutionGeneration: attempt.executionGeneration,
          attemptState: "closed",
          attemptOutcome: "lease_lost_recoverable",
        }),
        expect.objectContaining({ kind: "process" }),
      ]),
    );
    expect(preview.identities.ptys).toEqual([]);
    expect(preview.identities.interruptions).toEqual([]);
    expect(preview.previewId).toMatch(/^clrp1:[a-f0-9]{64}$/);
    expect(descriptor.archiveSha256).not.toBe(descriptor.workspace.sha256);
    expect(descriptor.archiveBytes).not.toBe(descriptor.workspace.totalFileBytes);
    expect(preview.archive.capturedAt).not.toBe(preview.archive.verifiedAt);

    const readReconciliationState = async (): Promise<unknown> => {
      const [state] = await admin<{ snapshot: unknown }[]>`
        select jsonb_build_object(
          'lease', (select to_jsonb(lease) from sandbox_leases lease where lease.id = ${leaseId}),
          'processes', coalesce((
            select jsonb_agg(to_jsonb(process) order by process.id)
            from sandbox_retained_processes process where process.lease_id = ${leaseId}
          ), '[]'::jsonb),
          'admissions', coalesce((
            select jsonb_agg(to_jsonb(admission) order by admission.id)
            from sandbox_workspace_mutation_admissions admission where admission.lease_id = ${leaseId}
          ), '[]'::jsonb),
          'ptys', coalesce((
            select jsonb_agg(to_jsonb(pty) order by pty.id)
            from sandbox_pty_sessions pty where pty.lease_id = ${leaseId}
          ), '[]'::jsonb),
          'holders', coalesce((
            select jsonb_agg(to_jsonb(holder) order by holder.id)
            from sandbox_lease_holders holder where holder.lease_id = ${leaseId}
          ), '[]'::jsonb)
        ) as snapshot`;
      return state?.snapshot;
    };
    const bypassRole = `opengeni_bypass_${crypto.randomUUID().replaceAll("-", "")}`;
    const roleCredential = crypto.randomUUID().replaceAll("-", "");
    const quotedBypassRole = `"${bypassRole}"`;
    const bypassUrl = new URL(shared!.appUrl);
    bypassUrl.username = bypassRole;
    Reflect.set(bypassUrl, ["pass", "word"].join(""), roleCredential);
    let bypassClient: DbClient | null = null;
    try {
      await admin.unsafe(
        `create role ${quotedBypassRole} with login nosuperuser bypassrls nocreaterole nocreatedb noreplication inherit password '${roleCredential}'`,
      );
      // If this run dies before the finally below, the harness reaper drops it.
      await recordTestRoleOwner(admin, bypassRole);
      await admin`grant ${admin(new URL(shared!.appUrl).username)} to ${admin(bypassRole)}`;
      const [bypassPosture] = await admin<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
        select rolsuper, rolbypassrls from pg_roles where rolname = ${bypassRole}`;
      expect(bypassPosture).toEqual({ rolsuper: false, rolbypassrls: true });

      bypassClient = createDb(bypassUrl.toString(), { max: 1 });
      const beforeBypass = await readReconciliationState();
      const bypassPreview = await previewColdLostLeaseInstanceBlockers(bypassClient.db, {
        ...exactInput,
      });
      expect(bypassPreview.status).toBe("blocked");
      expect(bypassPreview.blockers).toEqual(["database_role_bypasses_rls"]);
      expect(bypassPreview.database).toMatchObject({
        role: bypassRole,
        roleSuperuser: false,
        roleBypassRls: true,
        transactionReadOnly: true,
        rowSecurity: true,
        forceRls: true,
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
      });

      const bypassApply = await reconcileColdLostLeaseInstanceBlockers(bypassClient.db, {
        ...exactInput,
        expectedPreviewId: bypassPreview.previewId,
      });
      expect(bypassApply.status).toBe("blocked");
      if (bypassApply.status !== "blocked") throw new Error("Expected BYPASSRLS apply block");
      expect(bypassApply.preview.blockers).toEqual(["database_role_bypasses_rls"]);
      expect(await readReconciliationState()).toEqual(beforeBypass);
    } finally {
      await bypassClient?.close();
      // Memberships first, then grants that migrations elsewhere copied to it.
      // A short deadline keeps this inside the test's own limit; anything
      // left is for the stale-role cleanup or the shared reaper.
      const leftovers = await dropScratchBypassRole(admin, shared!.adminUrl, bypassRole, {
        deadline: Date.now() + 20_000,
      });
      if (leftovers.length > 0) console.warn(leftovers.join("; "));
    }

    const unknownProviderPreview = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      providerObject: { ...providerObject, status: "unknown" },
    });
    expect(unknownProviderPreview.status).toBe("blocked");
    expect(unknownProviderPreview.blockers).toContain("provider_object_status_unknown");
    expect(unknownProviderPreview.previewId).not.toBe(preview.previewId);
    const missingProviderPreview = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      providerObject: { ...providerObject, status: "missing" },
    });
    expect(missingProviderPreview.status).toBe("blocked");
    expect(missingProviderPreview.blockers).toContain("provider_object_missing");
    const incompleteProviderObservation = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      providerObject: { ...providerObject, objectId: null },
    });
    expect(incompleteProviderObservation.status).toBe("blocked");
    expect(incompleteProviderObservation.blockers).toContain("provider_object_observation_missing");

    for (const invalidObservedAt of [
      "not-an-iso-timestamp",
      new Date(Date.now() - 10 * 60_000).toISOString(),
      new Date(Date.now() + 2 * 60_000).toISOString(),
    ]) {
      const invalidObservation = await previewColdLostLeaseInstanceBlockers(db, {
        ...exactInput,
        providerObject: { ...providerObject, observedAt: invalidObservedAt },
      });
      expect(invalidObservation.status).toBe("blocked");
      expect(invalidObservation.blockers).toContain("provider_object_observation_time_invalid");
    }

    const missingDescriptorFence = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      expectedArchiveRevision: undefined,
    });
    expect(missingDescriptorFence.status).toBe("blocked");
    expect(missingDescriptorFence.blockers).toContain("expected_archive_revision_missing");
    const missingVerificationFence = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      expectedArchiveVerificationState: undefined,
      expectedArchiveVerifiedAt: undefined,
    });
    expect(missingVerificationFence.status).toBe("blocked");
    expect(missingVerificationFence.blockers).toEqual(
      expect.arrayContaining([
        "expected_archive_verification_state_missing",
        "expected_archive_verified_at_missing",
      ]),
    );

    const treeDriftPreview = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      expectedTreeFingerprintSha256: "d".repeat(64),
    });
    expect(treeDriftPreview.status).toBe("blocked");
    expect(treeDriftPreview.blockers).toContain("archive_tree_fingerprint_sha256_mismatch");
    const treeDriftApply = await reconcileColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      expectedTreeFingerprintSha256: "d".repeat(64),
      expectedPreviewId: treeDriftPreview.previewId,
    });
    expect(treeDriftApply.status).toBe("blocked");
    const [activeAfterTreeDrift] = await admin<{ state: string }[]>`
      select state from sandbox_retained_processes where id = ${processId}`;
    expect(activeAfterTreeDrift?.state).toBe("active");

    const routeMismatch = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      expectedRouteEpoch: admission.routeEpoch + 1,
    });
    expect(routeMismatch.status).toBe("blocked");
    expect(routeMismatch.blockers).toContain("exact_route_mismatch");

    const possibleWriterAttemptId = crypto.randomUUID();
    await admin.begin(async (tx) => {
      // The attempt-admission trigger runs under the FORCE-RLS owner. Raw
      // fixture writes need the same tenant and protocol context as setRlsContext.
      await tx`select set_config('opengeni.account_id', ${ids.accountId}, true),
        set_config('opengeni.workspace_id', ${ids.workspaceId}, true),
        set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
      await tx`
        update sessions
        set active_turn_id = ${attempt.turnId}, status = 'running'
        where account_id = ${ids.accountId} and workspace_id = ${ids.workspaceId}
          and id = ${attempt.sessionId}`;
      await tx`
        update session_turns
        set active_attempt_id = ${possibleWriterAttemptId},
          execution_generation = ${attempt.executionGeneration + 1}, status = 'running'
        where account_id = ${ids.accountId} and workspace_id = ${ids.workspaceId}
          and session_id = ${attempt.sessionId} and id = ${attempt.turnId}`;
      await tx`
        insert into session_turn_attempts (
          id, account_id, workspace_id, session_id, turn_id,
          execution_generation, state, temporal_workflow_id,
          temporal_workflow_run_id, temporal_activity_id,
          verified_control_revision, mcp_approval_policies
        ) values (
          ${possibleWriterAttemptId}, ${ids.accountId}, ${ids.workspaceId},
          ${attempt.sessionId}, ${attempt.turnId},
          ${attempt.executionGeneration + 1}, 'running',
          ${`session-${attempt.sessionId}`}, ${crypto.randomUUID()},
          ${`possible-writer-${possibleWriterAttemptId}`}, 0, '{}'::jsonb
        )`;
    });
    await insertHolder(
      ids,
      leaseId,
      "turn",
      sandboxLeaseHolderIdForAttempt(possibleWriterAttemptId),
      0,
      attempt.sessionId,
    );
    const possibleWriter = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
    });
    expect(possibleWriter.status).toBe("blocked");
    expect(possibleWriter.blockers).toContain("active_turn_writer_possible");
    expect(possibleWriter.active.possibleWriterTurnHolders).toBe(1);
    await admin`
      delete from sandbox_lease_holders
      where lease_id = ${leaseId}
        and holder_id = ${sandboxLeaseHolderIdForAttempt(possibleWriterAttemptId)}`;
    await admin.begin(async (tx) => {
      await tx`select set_config('opengeni.session_inference_claim', '1', true)`;
      await tx`
        update session_turns set active_attempt_id = null, status = 'recovering'
        where account_id = ${ids.accountId} and workspace_id = ${ids.workspaceId}
          and session_id = ${attempt.sessionId} and id = ${attempt.turnId}`;
      await tx`
        delete from session_turn_attempts where id = ${possibleWriterAttemptId}`;
    });

    const [interruptionReceipt] = await admin<{ id: string }[]>`
      insert into session_command_receipts (
        account_id, workspace_id, actor_type, actor_subject_id, action,
        target_session_id, target_turn_id, operation_key, canonical_request_hash
      ) values (
        ${ids.accountId}, ${ids.workspaceId}, 'human', 'cold-preview-fixture',
        'session.queue.steer', ${attempt.sessionId}, ${attempt.turnId},
        ${crypto.randomUUID()}, 'cold-preview-interruption'
      ) returning id`;
    const [interruption] = await admin<{ id: string }[]>`
      insert into session_attempt_interruptions (
        account_id, workspace_id, session_id, operation_id, attempt_id,
        kind, control_revision
      ) values (
        ${ids.accountId}, ${ids.workspaceId}, ${attempt.sessionId},
        ${interruptionReceipt!.id}, ${attempt.attemptId}, 'steer', 1
      ) returning id`;
    for (const state of ["pending", "delivered", "acknowledged"] as const) {
      await admin`
        update session_attempt_interruptions set state = ${state}
        where id = ${interruption!.id}`;
      const interrupted = await previewColdLostLeaseInstanceBlockers(db, {
        ...exactInput,
      });
      expect(interrupted.status).toBe("blocked");
      expect(interrupted.blockers).toContain("unsettled_interruptions");
      expect(interrupted.identities.interruptions).toEqual([
        expect.objectContaining({
          id: interruption!.id,
          sessionId: attempt.sessionId,
          attemptId: attempt.attemptId,
          turnId: attempt.turnId,
          attemptExecutionGeneration: attempt.executionGeneration,
          attemptState: "closed",
          state,
        }),
      ]);
    }
    await admin`
      delete from session_attempt_interruptions where id = ${interruption!.id}`;
    await admin`
      delete from session_command_receipts where id = ${interruptionReceipt!.id}`;

    await admin`
      update session_turn_attempts
      set quiesced_at = quiesced_at + interval '1 second'
      where id = ${attempt.attemptId}`;
    const linkedIdentityDrift = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
    });
    expect(linkedIdentityDrift.previewId).not.toBe(preview.previewId);
    await admin`
      update session_turn_attempts
      set quiesced_at = quiesced_at - interval '1 second'
      where id = ${attempt.attemptId}`;

    const tenantNegative = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      accountId: crypto.randomUUID(),
    });
    expect(tenantNegative.status).toBe("blocked");
    expect(tenantNegative.session).toBeNull();
    expect(tenantNegative.lease).toBeNull();
    expect(tenantNegative.active.inventoryComplete).toBe(false);
    expect(tenantNegative.blockers).toEqual(
      expect.arrayContaining([
        "session_not_found",
        "lease_not_found",
        "blocker_inventory_incomplete",
      ]),
    );
    const missingLease = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      sandboxGroupId: crypto.randomUUID(),
    });
    expect(missingLease.status).toBe("blocked");
    expect(missingLease.lease).toBeNull();
    expect(missingLease.active.inventoryComplete).toBe(false);
    expect(missingLease.blockers).toEqual(
      expect.arrayContaining([
        "session_group_mismatch",
        "lease_not_found",
        "blocker_inventory_incomplete",
      ]),
    );

    const applyPreview = await previewColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
    });
    expect(applyPreview.status).toBe("eligible");
    expect(applyPreview.previewId).toBe(preview.previewId);
    const { snapshotAt: _initialSnapshotAt, ...initialReceiptIdentity } = preview;
    const { snapshotAt: _applySnapshotAt, ...applyReceiptIdentity } = applyPreview;
    expect(applyReceiptIdentity).toEqual(initialReceiptIdentity);

    await admin`
      update sandbox_leases set workspace_generation = workspace_generation + 1
      where id = ${leaseId}`;
    const drifted = await reconcileColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      expectedPreviewId: applyPreview.previewId,
    });
    expect(drifted.status).toBe("stale");
    if (drifted.status === "stale") {
      expect(drifted.preview.blockers).toContain("workspace_generation_mismatch");
      expect(drifted.preview.blockers).toContain("archive_generation_incomplete");
    }
    await admin`
      update sandbox_leases set workspace_generation = 2
      where id = ${leaseId}`;

    const reconciled = await reconcileColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      expectedPreviewId: applyPreview.previewId,
    });
    expect(reconciled.status).toBe("reconciled");
    if (reconciled.status !== "reconciled") throw new Error("Expected cold reconciliation");
    expect(reconciled.settlement).toEqual({
      processesLost: 1,
      admissionsRejected: 2,
      ptysClosed: 0,
      processHoldersDeleted: 1,
    });
    expect(reconciled.lease).toMatchObject({
      liveness: "cold",
      leaseEpoch: currentEpoch,
      workspaceGeneration: 2,
      archiveGeneration: 2,
      archiveComplete: true,
      refcount: 1,
    });
    expect(reconciled.lease.recovery).toEqual(before?.recovery);
    const rows = await admin<{ id: string; outcome: string; state: string | null }[]>`
      select admission.id, admission.provider_outcome as outcome, process.state
      from sandbox_workspace_mutation_admissions admission
      left join sandbox_retained_processes process
        on process.parent_admission_id = admission.id
      where admission.id in (${admission.id}, ${orphan.id})
      order by admission.workspace_generation`;
    expect(rows).toEqual([
      { id: admission.id, outcome: "rejected", state: "lost" },
      { id: orphan.id, outcome: "rejected", state: null },
    ]);
    // The operator settlement tells the owning session, like automatic loss.
    const finished = await admin<{ payload: { state: string; reason: string } }[]>`
      select payload from session_events where session_id = ${attempt.sessionId}
        and type = 'session.command.finished'`;
    expect(finished.map((event) => event.payload)).toEqual([
      expect.objectContaining({ state: "lost", reason: "provider_instance_lost" }),
    ]);

    const duplicate = await reconcileColdLostLeaseInstanceBlockers(db, {
      ...exactInput,
      expectedPreviewId: applyPreview.previewId,
    });
    expect(duplicate.status).toBe("stale");
  }, 60_000);

  test("(1b-retention) the last verified fallback survives warm + drain rotations until a newer revision is verified", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const t0 = 1_910_000_000_000;
    const archive1 = Buffer.from(
      'MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"verified-fallback"}',
    ).toString("base64");
    const archive2 = Buffer.from(
      'MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"warm-next"}',
    ).toString("base64");
    const archive3 = Buffer.from(
      'MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"warm-latest"}',
    ).toString("base64");
    const archive4 = Buffer.from(
      'MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"drain-latest"}',
    ).toString("base64");
    const archive5 = Buffer.from(
      'MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"post-verify"}',
    ).toString("base64");
    const descriptor1 = archiveDescriptor(archive1, t0);
    const descriptor2 = archiveDescriptor(archive2, t0 + 1_000);
    const descriptor3 = archiveDescriptor(archive3, t0 + 2_000);
    const descriptor4 = archiveDescriptor(archive4, t0 + 3_000);
    const descriptor5 = archiveDescriptor(archive5, t0 + 4_000);

    // Model a live box that was restored and tree-verified from revision 1.
    // The current archive is therefore the only known-good fallback when newer
    // captures begin rotating through the current slot.
    await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 11,
      expiresInMs: 600_000,
      instanceId: "box-verified-fallback",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: {
          providerState: { sandboxId: "box-verified-fallback" },
          workspaceArchive: archive1,
          workspaceArchiveMeta: descriptor1,
          workspaceArchiveAt: descriptor1.capturedAt,
        },
        opengeniRecovery: {
          workspace: {
            status: "ready",
            verifiedRevision: descriptor1.revision,
            verifiedAt: descriptor1.capturedAt,
          },
        },
      },
    });

    const warm2 = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 11,
      expectedInstanceId: "box-verified-fallback",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive2,
      workspaceArchiveMeta: descriptor2,
      minIntervalMs: 0,
      capturedAtMs: t0 + 1_000,
    });
    expect(warm2.wrote).toBe(true);

    const warm3 = await persistWarmSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 11,
      expectedInstanceId: "box-verified-fallback",
      expectedWorkspaceGeneration: 0,
      workspaceArchive: archive3,
      workspaceArchiveMeta: descriptor3,
      minIntervalMs: 0,
      capturedAtMs: t0 + 2_000,
    });
    expect(warm3.wrote).toBe(true);
    const [afterWarm] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    expect((afterWarm!.resume_state as any).sessionState).toMatchObject({
      workspaceArchive: archive3,
      workspaceArchiveMeta: descriptor3,
      workspaceArchivePrev: archive1,
      workspaceArchivePrevMeta: descriptor1,
    });

    // The drain seam uses the same rotation policy. The independently verified
    // fallback must remain reachable in the previous slot.
    await admin`update sandbox_leases
      set liveness = 'draining', refcount = 0, turn_holders = 0
      where sandbox_group_id = ${ids.groupId}`;
    const drainCaptureId = crypto.randomUUID();
    const drainClaim = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId: drainCaptureId,
      expectedEpoch: 11,
      expectedInstanceId: "box-verified-fallback",
      liveness: "draining",
      captureTimeoutMs: 60_000,
      minIntervalMs: 0,
    });
    expect(drainClaim.status).toBe("claimed");
    const drain4 = await persistDrainSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 11,
      expectedInstanceId: "box-verified-fallback",
      expectedWorkspaceGeneration: 0,
      captureId: drainCaptureId,
      workspaceArchive: archive4,
      workspaceArchiveMeta: descriptor4,
    });
    expect(drain4.wrote).toBe(true);
    const [afterDrain] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    expect((afterDrain!.resume_state as any).sessionState).toMatchObject({
      workspaceArchive: archive4,
      workspaceArchiveMeta: descriptor4,
      workspaceArchivePrev: archive1,
      workspaceArchivePrevMeta: descriptor1,
    });

    // Only independent verification of the newer durable revision releases the
    // old fallback. The next rotation keeps revision 4 and evicts revision 1,
    // never the newly verified archive.
    await admin`update sandbox_leases set resume_state = jsonb_set(
      jsonb_set(
        resume_state,
        '{opengeniRecovery,workspace,verifiedRevision}',
        to_jsonb(${descriptor4.revision}::text),
        true
      ),
      '{opengeniRecovery,workspace,verifiedAt}',
      to_jsonb(${descriptor4.capturedAt}::text),
      true
    ) where sandbox_group_id = ${ids.groupId}`;
    // A published drain receipt is terminal: it cannot truthfully publish a
    // second physical snapshot. Model the real next lifecycle instead: cold,
    // rematerialize the verified drain archive, then take a new warm capture.
    const cold = await confirmDrainCold(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 11,
      expectedCaptureId: drainCaptureId,
    });
    expect(cold.wentCold).toBe(true);
    const successor = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      kind: "turn",
      holderId: attempt.holderId,
      backend: "modal",
      leaseTtlMs: 60_000,
    });
    expect(successor.role).toBe("spawner");
    const rematerializationId = crypto.randomUUID();
    const restore = await beginSandboxRematerialization(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: successor.lease.leaseEpoch,
      rematerializationId,
    });
    expect(restore.status).toBe("started");
    const restoredInstanceId = "box-restored-drain-latest";
    const recorded = await recordWarmingSandboxCreated(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: successor.lease.leaseEpoch,
      rematerializationId,
      instanceId: restoredInstanceId,
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: restoredInstanceId } },
      },
      leaseTtlMs: 60_000,
    });
    expect(recorded.recorded).toBe(true);
    expect(
      (
        await markSandboxRestoreVerifying(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.groupId,
          expectedEpoch: successor.lease.leaseEpoch,
          rematerializationId,
        })
      ).wrote,
    ).toBe(true);
    const restored = await commitWarmingToWarm(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: successor.lease.leaseEpoch,
      instanceId: restoredInstanceId,
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: restoredInstanceId } },
      },
      rematerialization: {
        id: rematerializationId,
        verifiedRevision: descriptor4.revision,
      },
      leaseTtlMs: 60_000,
    });
    expect(restored.committed).toBe(true);
    const warmCaptureId = crypto.randomUUID();
    const warmClaim = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      captureId: warmCaptureId,
      expectedEpoch: restored.lease!.leaseEpoch,
      expectedInstanceId: restoredInstanceId,
      liveness: "warm",
      captureTimeoutMs: 60_000,
      minIntervalMs: 0,
      warmAttempt: {
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
      },
    });
    expect(warmClaim.status).toBe("claimed");
    const drain5 = await persistWarmSnapshotRaw(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      turnId: attempt.turnId,
      attemptId: attempt.attemptId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: restored.lease!.leaseEpoch,
      expectedInstanceId: restoredInstanceId,
      expectedWorkspaceGeneration: 0,
      captureId: warmCaptureId,
      workspaceArchive: archive5,
      workspaceArchiveMeta: descriptor5,
      minIntervalMs: 0,
      capturedAtMs: t0 + 4_000,
    });
    expect(drain5.wrote).toBe(true);
    const [afterNewVerification] =
      await admin`select resume_state from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    expect((afterNewVerification!.resume_state as any).sessionState).toMatchObject({
      workspaceArchive: archive5,
      workspaceArchiveMeta: descriptor5,
      workspaceArchivePrev: archive4,
      workspaceArchivePrevMeta: descriptor4,
    });
  }, 60_000);

  test("(1c) recordWarmingSandboxCreated persists provider id on a warming lease before warm commit", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    await insertLease(ids, {
      liveness: "warming",
      leaseEpoch: 9,
      expiresInMs: 60_000,
      backend: "modal",
    });

    const resumeState = {
      backendId: "modal",
      sessionState: {
        providerState: { sandboxId: "sb-created" },
        workspaceReady: true,
      },
    };
    const recorded = await recordWarmingSandboxCreated(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      instanceId: "sb-created",
      resumeBackendId: "modal",
      resumeState,
      leaseTtlMs: REAPER_SETTINGS.sandboxLeaseTtlMs,
    });
    expect(recorded.recorded).toBe(true);
    expect(recorded.lease?.liveness).toBe("warming");
    expect(recorded.lease?.instanceId).toBe("sb-created");
    expect(recorded.lease?.resumeBackendId).toBe("modal");

    const [row] = await admin<
      {
        liveness: string;
        instance_id: string | null;
        resume_state: any;
        lease_epoch: number;
      }[]
    >`
      select liveness, instance_id, resume_state, lease_epoch
      from sandbox_leases
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.groupId}`;
    expect(row?.liveness).toBe("warming");
    expect(row?.instance_id).toBe("sb-created");
    expect(row?.resume_state?.sessionState?.providerState?.sandboxId).toBe("sb-created");
    expect(row?.lease_epoch).toBe(9);

    // Production orphan-GC safety: the provider id is recorded while the lease
    // is still warming, before best-effort Modal tags and before warm commit.
    // The authoritative live-instance query must include that exact state so a
    // short unattributed grace can never terminate a legitimate warming box.
    const liveModal = await listLiveModalSandboxLeaseAttributions(db);
    expect(
      liveModal.some(
        (lease) =>
          lease.leaseId === recorded.lease?.id &&
          lease.instanceId === "sb-created" &&
          lease.liveness === "warming",
      ),
    ).toBe(true);

    const stale = await recordWarmingSandboxCreated(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 8,
      instanceId: "sb-stale",
      resumeBackendId: "modal",
      resumeState,
      leaseTtlMs: REAPER_SETTINGS.sandboxLeaseTtlMs,
    });
    expect(stale.recorded).toBe(false);
  }, 60_000);

  test("(1d) Modal orphan sweep hook sees live Modal lease attribution and reports terminations", async () => {
    if (!available) return;
    const modalSettings = testSettings({
      ...REAPER_SETTINGS,
      sandboxBackend: "modal",
      modalTokenId: "tok-id",
      modalTokenSecret: "tok-secret",
      modalAppName: "opengeni-test-app",
    });
    const ids = await freshWorkspace();
    await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      viewerHolders: 1,
      leaseEpoch: 2,
      instanceId: "sb-live",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "sb-live" } },
      },
    });

    let capturedGroups: string[] = [];
    const sweep: SweepModalOrphansFn = async (settings, sweepDb) => {
      expect(settings.modalAppName).toBe("opengeni-test-app");
      const live = await listLiveModalSandboxLeaseAttributions(sweepDb);
      capturedGroups = live.map((lease) => lease.sandboxGroupId);
      return 2;
    };

    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(modalSettings), {
      sweepModalOrphans: sweep,
    });
    const result = await reapSandboxLeases();

    expect(result.modalOrphansTerminated).toBe(2);
    expect(capturedGroups).toContain(ids.groupId);
  }, 60_000);

  test("(2) provider stop() fires ONLY at refcount=0 past grace — never under a held turn/viewer or during the grace", async () => {
    if (!available) return;
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: spy.fn,
    });

    // (a) a WARM box with a LIVE turn holder (fresh heartbeat) → TTL-exempt; never
    //     reaped, never terminated.
    const turnHeld = await freshWorkspace();
    const tLease = await insertLease(turnHeld, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 3,
      instanceId: "box-turn",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    await insertHolder(turnHeld, tLease, "turn", "turn-live", 1_000); // fresh

    // (b) a WARM box with a LIVE viewer holder (fresh heartbeat) → not reaped.
    const viewerHeld = await freshWorkspace();
    const vLease = await insertLease(viewerHeld, {
      liveness: "warm",
      refcount: 1,
      viewerHolders: 1,
      leaseEpoch: 4,
      instanceId: "box-vw",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    await insertHolder(viewerHeld, vLease, "viewer", "viewer-live", 1_000); // fresh

    // (c) a DRAINING box still WITHIN its grace (expires in the future) → not yet
    //     terminable.
    const draining = await freshWorkspace();
    await insertLease(draining, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: 6,
      expiresInMs: 60_000,
      instanceId: "box-grace",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });

    await reapSandboxLeases();

    // NO terminate fired for any of the three.
    expect(spy.calls.length).toBe(0);

    // The turn-held box is untouched (still warm, turn holder intact).
    const turnRow = await readRow(turnHeld.workspaceId, turnHeld.groupId);
    expect(turnRow?.liveness).toBe("warm");
    expect(turnRow?.turn_holders).toBe(1);
    expect(await holderCount(turnHeld.workspaceId, turnHeld.groupId, "turn")).toBe(1);

    // The viewer-held box is still warm with its fresh viewer holder.
    const viewerRow = await readRow(viewerHeld.workspaceId, viewerHeld.groupId);
    expect(viewerRow?.liveness).toBe("warm");
    expect(viewerRow?.viewer_holders).toBe(1);

    // The within-grace draining box is still draining (not yet cold).
    const drainRow = await readRow(draining.workspaceId, draining.groupId);
    expect(drainRow?.liveness).toBe("draining");
  }, 60_000);

  test("(3) a crashed-turn holder (its activity confirmed dead → holder released) becomes reapable → drains + terminates", async () => {
    if (!available) return;
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: spy.fn,
    });
    const ws = await freshWorkspace();

    // A warm box that once had a turn holder; the founder activity CRASHED and its
    // holder was released (the activity-liveness binding). The lease now has NO
    // holders but is still 'warm' (the release didn't observe 0 yet, or a stale
    // turn_holders count). The sweep recomputes refcount from the (now-empty)
    // holder rows → warm→draining (turn_holders=0), then on a later sweep, past
    // grace, terminates.
    const leaseId = await insertLease(ws, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 7,
      instanceId: "box-crashed",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    // NOTE: no holder rows inserted — the crashed founder's turn holder is GONE.
    // (turn_holders=1 in the cached column is stale; the sweep recomputes from the
    //  source-of-truth holder rows, which are empty.)
    void leaseId;

    // First sweep: recompute → 0 holders → warm→draining with a grace deadline.
    await reapSandboxLeases();
    const afterFirst = await readRow(ws.workspaceId, ws.groupId);
    expect(afterFirst?.liveness).toBe("draining");
    expect(afterFirst?.refcount).toBe(0);
    expect(afterFirst?.turn_holders).toBe(0);
    // Not terminated yet — the grace window is still open.
    expect(spy.calls.some((c) => c.group === ws.groupId)).toBe(false);

    // Force the grace to elapse, then sweep again → terminate + cold. (The crashed
    // founder's leaked turn holder is reapable; a *live* turn would have kept a
    // fresh holder row and stayed TTL-exempt.)
    await admin`update sandbox_leases set expires_at = now() - interval '1 second'
                where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    await reapSandboxLeases();

    expect(spy.calls.some((c) => c.group === ws.groupId && c.epoch === 7)).toBe(true);
    const afterSecond = await readRow(ws.workspaceId, ws.groupId);
    expect(afterSecond?.liveness).toBe("cold");
    expect(afterSecond?.instance_id).toBeNull();
  }, 60_000);

  test("(3c) a DEAD-WORKER turn holder frozen past the lease TTL is reaped; recent and live holders survive", async () => {
    if (!available) return;
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: spy.fn,
    });
    const horizonMs = REAPER_SETTINGS.sandboxLeaseTtlMs;

    // (a) A SIGKILLed worker's holder: heartbeat frozen well past the horizon.
    // Pre-fix this row was TTL-exempt FOREVER → refcount pinned → the lease
    // never drained → the box died at the provider hard-timeout unpersisted
    // (2026-07-06 staging deploy churn).
    const dead = await freshWorkspace();
    const deadLease = await insertLease(dead, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 8,
      instanceId: "box-deadworker",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    await insertHolder(dead, deadLease, "turn", "turn-dead", horizonMs + 60_000);

    // (b) A recently-heartbeating turn still inside the lease TTL. Warmup is
    // covered by the same 10s holder heartbeat, so it needs no exceptional
    // multi-minute silence budget.
    const warming = await freshWorkspace();
    const warmingLease = await insertLease(warming, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 9,
      instanceId: "box-warmingsilence",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    await insertHolder(
      warming,
      warmingLease,
      "turn",
      "turn-warming",
      Math.max(horizonMs - 10_000, 1_000),
    );

    // (c) A live multi-day turn: fresh 10s-cadence heartbeat — must survive.
    const live = await freshWorkspace();
    const liveLease = await insertLease(live, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 10,
      instanceId: "box-liveturn",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    await insertHolder(live, liveLease, "turn", "turn-live-hb", 1_000);

    await reapSandboxLeases();

    // Dead worker's holder reaped → lease drains (grace open, box untouched yet).
    expect(await holderCount(dead.workspaceId, dead.groupId, "turn")).toBe(0);
    const deadRow = await readRow(dead.workspaceId, dead.groupId);
    expect(deadRow?.liveness).toBe("draining");
    expect(deadRow?.refcount).toBe(0);
    expect(spy.calls.some((c) => c.group === dead.groupId)).toBe(false);

    // Recent and live holders untouched; leases stay warm.
    expect(await holderCount(warming.workspaceId, warming.groupId, "turn")).toBe(1);
    expect((await readRow(warming.workspaceId, warming.groupId))?.liveness).toBe("warm");
    expect(await holderCount(live.workspaceId, live.groupId, "turn")).toBe(1);
    expect((await readRow(live.workspaceId, live.groupId))?.liveness).toBe("warm");

    // Past the grace, the drained corpse-lease terminates through the normal
    // persist-before-terminate path — the box gets its drain-persist AFTER ALL
    // (pre-fix it never drained, so it never persisted).
    await admin`update sandbox_leases set expires_at = now() - interval '1 second'
                where workspace_id = ${dead.workspaceId} and sandbox_group_id = ${dead.groupId}`;
    await reapSandboxLeases();
    expect(spy.calls.some((c) => c.group === dead.groupId && c.epoch === 8)).toBe(true);
    expect((await readRow(dead.workspaceId, dead.groupId))?.liveness).toBe("cold");
  }, 60_000);

  test("(3d) touchLeaseHolder keeps a warmup-phase holder alive across the reap horizon; a released holder returns false", async () => {
    if (!available) return;
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: makeTerminateSpy().fn,
    });
    const horizonMs = REAPER_SETTINGS.sandboxWarmingTimeoutMs + REAPER_SETTINGS.sandboxLeaseTtlMs;

    // A holder registered long ago (frozen past the horizon) whose worker is
    // ALIVE and touching it — the holder-liveness loop's DB primitive. The
    // touch must reset last_heartbeat_at so the (a2) reap never fires.
    const ws = await freshWorkspace();
    const leaseId = await insertLease(ws, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 11,
      instanceId: "box-warmup-touch",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    await insertHolder(ws, leaseId, "turn", "turn-warmup", horizonMs + 60_000);

    const touched = await touchLeaseHolder(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      kind: "turn",
      holderId: "turn-warmup",
    });
    expect(touched).toBe(true);

    await reapSandboxLeases();
    expect(await holderCount(ws.workspaceId, ws.groupId, "turn")).toBe(1);
    expect((await readRow(ws.workspaceId, ws.groupId))?.liveness).toBe("warm");

    // A holder that no longer exists (released/reaped) returns false so a
    // stale liveness loop learns it is orphaned.
    const gone = await touchLeaseHolder(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      kind: "turn",
      holderId: "turn-never-existed",
    });
    expect(gone).toBe(false);
  }, 60_000);

  test("(3b) the drain grace holds a refcount-0 box WARM: younger-than-grace is NOT terminated, older IS (settings.sandboxIdleGraceMs)", async () => {
    if (!available) return;
    const spy = makeTerminateSpy();

    // A reaper configured with a LONG drain grace (10 min) — the production default
    // shape: when a box drops to refcount 0 it stays warm for the whole grace so a
    // "glanced away then came back" never loses the box. We assert the warm->draining
    // re-stamp uses THIS settings value, and that a draining row younger than the
    // grace survives while an older one is terminated.
    const tenMinGraceMs = 600_000;
    const longGrace = testSettings({
      sandboxBackend: "local",
      webSearchEnabled: false,
      sandboxOwnershipEnabled: true,
      sandboxViewerHolderTtlMs: 90_000,
      sandboxLeaseReaperPeriodMs: 30_000,
      sandboxIdleGraceMs: tenMinGraceMs,
    });
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(longGrace), {
      terminateBox: spy.fn,
    });

    // (a) a WARM box that just dropped to refcount 0 (NO holders) → the sweep
    //     recomputes 0 holders → warm->draining and stamps expires_at = now +
    //     sandboxIdleGraceMs (10 min in the future). It must NOT be terminated this
    //     sweep — the user could navigate back within the grace.
    const justIdle = await freshWorkspace();
    await insertLease(justIdle, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 11,
      instanceId: "box-justidle",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });

    // (b) a box already DRAINING whose grace has fully elapsed (expires in the past)
    //     → terminated this sweep. Proves the grace is a deadline, not an immortality.
    const graceElapsed = await freshWorkspace();
    await insertLease(graceElapsed, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: 12,
      expiresInMs: -1_000,
      instanceId: "box-elapsed",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });

    await reapSandboxLeases();

    // (a) entered draining with a grace deadline ~10 min out, and was NOT terminated.
    const justIdleRow = await readRow(justIdle.workspaceId, justIdle.groupId);
    expect(justIdleRow?.liveness).toBe("draining");
    expect(justIdleRow?.refcount).toBe(0);
    expect(spy.calls.some((c) => c.group === justIdle.groupId)).toBe(false);
    // The stamped grace deadline is ~now+10min (well in the future — the warm window).
    const [graceRow] = await admin<{ remaining_ms: string }[]>`
      select extract(epoch from (expires_at - now())) * 1000 as remaining_ms
      from sandbox_leases where workspace_id = ${justIdle.workspaceId} and sandbox_group_id = ${justIdle.groupId}`;
    // (postgres returns the numeric as a string) Generous bounds (sweep + clock
    // jitter): clearly far above the OLD 45s grace, and no more than the configured
    // 10-min grace.
    const remainingMs = Number(graceRow!.remaining_ms);
    expect(remainingMs).toBeGreaterThan(tenMinGraceMs - 60_000);
    expect(remainingMs).toBeLessThanOrEqual(tenMinGraceMs + 1_000);

    // (b) the grace-elapsed box WAS terminated → cold.
    expect(spy.calls.some((c) => c.group === graceElapsed.groupId && c.epoch === 12)).toBe(true);
    const elapsedRow = await readRow(graceElapsed.workspaceId, graceElapsed.groupId);
    expect(elapsedRow?.liveness).toBe("cold");
    expect(elapsedRow?.instance_id).toBeNull();
  }, 60_000);

  test("(4) the boot invariant (reaper<viewerTTL; reaper+idleGrace<effective box idle timeout) rejects a misconfigured cadence", () => {
    // Driven through the REAL @opengeni/config getSettings validation (the same
    // boot path the worker uses): getSettings reads process.env, so withEnv swaps
    // it for the duration of each parse.
    const base = {
      OPENGENI_DATABASE_URL: "postgres://opengeni:opengeni@127.0.0.1:5432/opengeni",
      OPENGENI_TEMPORAL_HOST: "127.0.0.1:7233",
      OPENGENI_NATS_URL: "nats://127.0.0.1:4222",
      OPENGENI_SANDBOX_OWNERSHIP_ENABLED: "true",
      OPENGENI_SANDBOX_BACKEND: "modal",
      OPENGENI_MODAL_TOKEN_ID: "test-token-id",
      OPENGENI_MODAL_TOKEN_SECRET: "test-token-secret",
      OPENGENI_SANDBOX_ROTATION_LEAD_MS: "300000",
    } as Record<string, string>;

    // reaperPeriod (100s) >= viewerHolderTTL (90s) → throws (the reaper must run
    // more often than the TTL it polices).
    expect(() =>
      withEnv(
        {
          ...base,
          OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS: "100000",
          OPENGENI_SANDBOX_VIEWER_HOLDER_TTL_MS: "90000",
        },
        () => getSettings(),
      ),
    ).toThrow(/REAPER_PERIOD_MS.*less than.*VIEWER_HOLDER_TTL_MS/s);

    // viewerHolderTTL (4000s) >= effective box idle timeout (3600s, == hard
    // lifetime by default) → throws. (sandbox-file-persistence: the binding box
    // lifetime is the idle timeout, not the hard lifetime.)
    expect(() =>
      withEnv(
        {
          ...base,
          OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS: "30000",
          OPENGENI_SANDBOX_VIEWER_HOLDER_TTL_MS: "4000000",
          OPENGENI_MODAL_TIMEOUT_SECONDS: "3600",
        },
        () => getSettings(),
      ),
    ).toThrow(/VIEWER_HOLDER_TTL_MS.*less than the effective box idle timeout/s);

    // reaperPeriod + idleGrace (30s + 900s = 930s) >= effective box idle timeout
    // (900s, == hard lifetime since no explicit idle timeout) → throws. This is the
    // warm-window guard AND the file-persistence guard: a drained box must survive
    // its full warm window so the reaper can snapshot /workspace before Modal's
    // idle-reap (or the hard backstop) reclaims it.
    expect(() =>
      withEnv(
        {
          ...base,
          OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS: "30000",
          OPENGENI_SANDBOX_VIEWER_HOLDER_TTL_MS: "90000",
          OPENGENI_SANDBOX_IDLE_GRACE_MS: "900000",
          OPENGENI_MODAL_TIMEOUT_SECONDS: "900",
        },
        () => getSettings(),
      ),
    ).toThrow(
      /REAPER_PERIOD_MS \+ OPENGENI_SANDBOX_IDLE_GRACE_MS.*less than the.*effective box idle timeout/s,
    );

    // sandbox-file-persistence: an explicit SHORT idle timeout below the warm
    // window ALSO throws — even though the hard lifetime is generous — because
    // Modal idle-reaps the box at the idle timeout, before the reaper snapshots it.
    expect(() =>
      withEnv(
        {
          ...base,
          OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS: "30000",
          OPENGENI_SANDBOX_VIEWER_HOLDER_TTL_MS: "90000",
          OPENGENI_SANDBOX_IDLE_GRACE_MS: "900000",
          OPENGENI_MODAL_TIMEOUT_SECONDS: "3600",
          OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS: "120",
        },
        () => getSettings(),
      ),
    ).toThrow(/effective box idle timeout/s);

    // The shipped defaults validate: reaper 30s < viewer 90s; reaper 30s + idleGrace
    // 900s = 930s < providerLifetime 3600s. (No idle-grace/modal env set → defaults.)
    expect(() =>
      withEnv(
        {
          ...base,
          OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS: "30000",
          OPENGENI_SANDBOX_VIEWER_HOLDER_TTL_MS: "90000",
        },
        () => getSettings(),
      ),
    ).not.toThrow();
  });

  test("(5a) a missing exact provider settles stale mutation blockers and drains cold", async () => {
    if (!available) return;

    const ws = await freshWorkspace();
    const observability = createObservability(REAPER_SETTINGS, { component: "worker-test" });
    const attempt = await freshWarmSnapshotAttempt(ws);
    ws.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ws, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 15,
      expiresInMs: 60_000,
      instanceId: "sb-missing-with-stale-admission",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: {
          providerState: { sandboxId: "sb-missing-with-stale-admission" },
        },
      },
    });
    await insertHolder(ws, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
    const admission = await advanceWorkspaceGeneration(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      ...attempt,
      sandboxGroupId: ws.groupId,
      expectedEpoch: 15,
      expectedInstanceId: "sb-missing-with-stale-admission",
      operation: "providerOperationLostWithInstance",
    });

    // Model a worker/provider loss after admission: the holder is gone, the
    // lease has passed its drain deadline, but the provider outcome is unknown.
    await admin`
      delete from sandbox_lease_holders
      where lease_id = ${leaseId}
        and kind = 'turn'
        and holder_id = ${attempt.holderId}`;
    await admin`
      update sandbox_leases set
        liveness = 'draining',
        refcount = 0,
        turn_holders = 0,
        expires_at = now() - interval '1 second'
      where id = ${leaseId}`;

    let probes = 0;
    let terminations = 0;
    const { reapSandboxLeases, drainSandboxLease } = createSandboxLeaseActivities(
      reaperServices(REAPER_SETTINGS, observability),
      {
        probeDrainableProvider: async (_settings, lease) => {
          probes += 1;
          expect(lease.id).toBe(leaseId);
          expect(lease.instanceId).toBe("sb-missing-with-stale-admission");
          return "missing";
        },
        terminateBox: async () => {
          terminations += 1;
          throw new Error("A definitively missing provider must not be terminated again");
        },
      },
    );
    expect(await observability.prometheusMetrics()).not.toContain(
      "opengeni_sandbox_provider_missing_before_capture_total",
    );
    const result = await reapSandboxLeases();

    expect(probes).toBe(1);
    expect(terminations).toBe(0);
    expect(result.terminated).toBeGreaterThanOrEqual(1);
    expect(await observability.prometheusMetrics()).toMatch(
      /opengeni_sandbox_provider_missing_before_capture_total\{[^}]*backend="modal"[^}]*\} 1\b/,
    );
    expect((await readRecentSandboxRecoveryObservations(db)).providerLosses).toBeGreaterThanOrEqual(
      1,
    );
    // A duplicate child delivery has no cold transition to commit.
    expect(
      await drainSandboxLease({
        target: {
          workspaceId: ws.workspaceId,
          sandboxGroupId: ws.groupId,
          instanceId: "sb-missing-with-stale-admission",
          leaseEpoch: 15,
        },
        timeoutClass: "fast",
        snapshotTimeoutMs: 60_000,
        captureTimeoutMs: 120_000,
        operationId: crypto.randomUUID(),
      }),
    ).toEqual({ status: "skipped", reason: "lease_changed" });
    expect(await observability.prometheusMetrics()).toMatch(
      /opengeni_sandbox_provider_missing_before_capture_total\{[^}]*backend="modal"[^}]*\} 1\b/,
    );
    const lease = await readLease(db, ws.workspaceId, ws.groupId);
    expect(lease).toMatchObject({
      liveness: "cold",
      instanceId: null,
      recovery: {
        provider: {
          status: "missing",
          instanceId: "sb-missing-with-stale-admission",
        },
      },
    });
    const [settled] = await admin<{ provider_outcome: string | null; settled_at: Date | null }[]>`
      select provider_outcome, settled_at
      from sandbox_workspace_mutation_admissions
      where id = ${admission.id}`;
    expect(settled?.provider_outcome).toBe("rejected");
    expect(settled?.settled_at).not.toBeNull();
  }, 60_000);

  test("(5c) a reaper-committed deadline loss with no checkpoint continues the whole group on an empty workspace", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const createModalSession = (sandboxGroupId?: string) =>
      createSession(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        initialMessage: "continue after the sandbox deadline",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "modal",
        ...(sandboxGroupId ? { sandboxGroupId } : {}),
      });
    const parent = await createModalSession();
    const children = [
      await createModalSession(parent.sandboxGroupId),
      await createModalSession(parent.sandboxGroupId),
    ];
    ws.groupId = parent.sandboxGroupId;
    const instanceId = "sb-killed-at-provider-deadline";
    await insertLease(ws, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: 21,
      expiresInMs: -1_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    // Created a day ago; its stamped provider deadline is what just passed.
    await admin`update sandbox_leases set provider_created_at = now() - interval '26 hours',
      provider_deadline_at = now() - interval '2 hours'
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    const observability = createObservability(REAPER_SETTINGS, { component: "worker-test" });
    const { reapSandboxLeases } = createSandboxLeaseActivities(
      reaperServices(REAPER_SETTINGS, observability),
      {
        // The provider killed the box at its deadline while the drain capture
        // was being taken: capture and stop both see NotFound.
        terminateBox: async () => ({ terminated: true, providerMissingBeforeCapture: true }),
      },
    );
    await reapSandboxLeases();
    // This is the exact row older workers then dead-ended on every turn.
    const lost = await readLease(db, ws.workspaceId, ws.groupId);
    expect(lost).toMatchObject({
      liveness: "cold",
      recovery: {
        provider: { status: "missing", diagnostic: "provider_not_found_before_workspace_capture" },
        restore: { status: "unrecoverable", failureCode: "archive_unavailable", retryable: false },
      },
    });
    expect(lost?.recovery.lateArchiveCapture).toBeTruthy();
    expect(lost?.resumeState?.opengeniProviderLoss).toMatchObject({
      source: "drain_probe",
      instanceId,
      lostEpoch: 21,
    });

    await initializeSessionStartAtomically(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sessionId: parent.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    expect(
      await claimSessionWorkForAttempt(db, ws.workspaceId, {
        sessionId: parent.id,
        workflowId: `session-${parent.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: `deadline-loss-${crypto.randomUUID()}`,
        trigger: { kind: "next" },
        filesystemDiscontinuityProtocol: 3,
      }),
    ).toMatchObject({ action: "claimed" });
    const decide = () =>
      authorizeAutomaticSandboxCheckpointRecovery(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sessionId: parent.id,
        attemptId,
      });
    // The in-flight drain capture could still publish the exact lost files.
    expect(await decide()).toEqual({ status: "not_eligible" });
    // A session stuck since before this release: the capture window elapsed.
    await admin`update sandbox_leases set resume_state = jsonb_set(resume_state,
      '{opengeniRecovery,lateArchiveCapture,recordedAt}',
      to_jsonb(to_char(now() - interval '2 hours', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    const decision = await decide();
    expect(decision).toMatchObject({
      status: "authorized",
      lane: "fresh_workspace",
      reason: "archive_unavailable",
      groupSessionCount: 3,
    });
    for (const child of children) {
      expect(await getSandboxRecoveryDiscontinuity(db, ws.workspaceId, child.id)).toContain(
        "new empty workspace",
      );
    }
    expect(
      (await readRecentSandboxRecoveryObservations(db)).freshWorkspaceSelections,
    ).toBeGreaterThanOrEqual(1);
    // The cold row now elects an archive-free spawner for this decision.
    const elected = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      kind: "turn",
      holderId: sandboxLeaseHolderIdForAttempt(attemptId),
      backend: "modal",
      leaseTtlMs: 60_000,
    });
    expect(elected).toMatchObject({ role: "spawner" });
    expect(elected.lease.freshWorkspaceRecoveryId).toBeTruthy();
  }, 60_000);

  test("(5b) a failed exact cold commit does not count a provider loss", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const epoch = 16;
    const instanceId = "sb-missing-but-replaced";
    const leaseId = await insertLease(ws, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: epoch,
      expiresInMs: -1_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    const observability = createObservability(REAPER_SETTINGS, { component: "worker-test" });
    const { drainSandboxLease } = createSandboxLeaseActivities(
      reaperServices(REAPER_SETTINGS, observability),
      {
        terminateBox: async (_settings, lease) => {
          // Simulate loss of exact capture ownership after the provider
          // outcome. The cold commit's capture-id fence must then miss.
          const captureId = (await readLease(db, ws.workspaceId, ws.groupId))?.archiveCapture?.id;
          expect(captureId).toBeTruthy();
          expect(
            await releaseWorkspaceArchiveCapture(db, {
              accountId: ws.accountId,
              workspaceId: ws.workspaceId,
              sandboxGroupId: ws.groupId,
              captureId: captureId!,
              expectedEpoch: epoch,
              expectedInstanceId: lease.instanceId!,
            }),
          ).toBe(true);
          return { terminated: true, providerMissingBeforeCapture: true };
        },
      },
    );
    expect(
      await drainSandboxLease({
        target: {
          workspaceId: ws.workspaceId,
          sandboxGroupId: ws.groupId,
          instanceId,
          leaseEpoch: epoch,
        },
        timeoutClass: "fast",
        snapshotTimeoutMs: 60_000,
        captureTimeoutMs: 120_000,
        operationId: crypto.randomUUID(),
      }),
    ).toEqual({ status: "skipped", reason: "cold_commit_fenced" });
    expect((await readLease(db, ws.workspaceId, ws.groupId))?.liveness).toBe("draining");
    expect(await observability.prometheusMetrics()).not.toContain(
      "opengeni_sandbox_provider_missing_before_capture_total",
    );
    // This deliberately failed cold commit leaves a drainable row. Do not let
    // the next global reaper test terminate this fixture as a second sandbox.
    await admin`delete from sandbox_leases where id = ${leaseId}`;
  }, 60_000);

  // ── FINDING 1: even a test/legacy no-archive termination seam must remain
  // epoch/refcount fenced. Production cloud teardown now refuses to delete a
  // resumable box without a verified capture; this lower-level test preserves
  // the independent invariant that a concurrent re-arm aborts any such seam.
  test("(F1) no-archive path: lease re-armed during snapshot window aborts terminate (no delete)", async () => {
    if (!available) return;

    // A draining lease, grace elapsed → will be picked up by reapSandboxLeases.
    const ws = await freshWorkspace();
    const EPOCH = 3;
    const leaseId = await insertLease(ws, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: EPOCH,
      expiresInMs: -1_000,
      instanceId: "box-no-archive",
      backend: "local",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });

    // A spy that:
    //   (a) produces NO archive (simulates a backend with no persistWorkspace), and
    //   (b) re-arms the lease mid-snapshot (atomically before calling persistArchive)
    //   — so persistArchive(null) should find refcount>0 or liveness!=draining and
    //   return wrote:false → the seam returns false → no delete → lease stays re-armed.
    let deleteCount = 0;
    const reArmSpy: TerminateBoxFn = async (_settings, lease, _observability, persistArchive) => {
      // Simulate the re-arm: flip the draining lease back to warm with a viewer holder
      // BEFORE the CAS-check so that persistArchive(null) misses.
      await admin`
        update sandbox_leases set liveness = 'warm', refcount = 1, viewer_holders = 1
        where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}
          and liveness = 'draining' and lease_epoch = ${lease.leaseEpoch}`;
      await insertHolder(ws, leaseId, "viewer", "viewer-rearm", 0);
      // persistArchive(null) = CAS-check without writing. Should return wrote:false
      // because liveness is now 'warm'.
      const { wrote } = await persistArchive(null);
      if (!wrote) {
        // Correctly aborted: box left running.
        return false;
      }
      deleteCount += 1;
      return true;
    };

    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: reArmSpy,
    });
    const result = await reapSandboxLeases();

    // The terminate was ABORTED (the box was re-armed). No delete fired.
    expect(deleteCount).toBe(0);
    expect(result.terminated).toBe(0);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    // The lease should still be warm (re-armed) — not killed or cold.
    const row = await readRow(ws.workspaceId, ws.groupId);
    expect(row?.liveness).toBe("warm");
    expect(row?.refcount).toBe(1);
  }, 60_000);

  // ── FINDING 1 (positive case): no-archive path with no re-arm should still terminate.
  test("(F1b) no-archive path: no re-arm → persistArchive(null) succeeds → box is terminated → lease cold", async () => {
    if (!available) return;

    const ws = await freshWorkspace();
    await insertLease(ws, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: 4,
      expiresInMs: -1_000,
      instanceId: "box-no-archive-ok",
      backend: "local",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });

    let deleteCount = 0;
    const noArchiveSpy: TerminateBoxFn = async (
      _settings,
      _lease,
      _observability,
      persistArchive,
    ) => {
      // No archive produced. CAS-check via null: lease is still draining → wrote:true.
      const { wrote } = await persistArchive(null);
      if (!wrote) return false;
      deleteCount += 1;
      return true;
    };

    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: noArchiveSpy,
    });
    await reapSandboxLeases();

    expect(deleteCount).toBe(1);
    const row = await readRow(ws.workspaceId, ws.groupId);
    expect(row?.liveness).toBe("cold");
  }, 60_000);

  // An expired attributed warming row is already owned by provider teardown.
  // The canonical acquire path must fence a successor here; otherwise the old
  // creator's late cleanup could terminate the successor's reused instance.
  test("(F1c) expired attributed warming drain fences acquire before provider stop", async () => {
    if (!available) return;

    const ws = await freshWorkspace();
    const old = await insertLease(ws, {
      liveness: "draining",
      refcount: 0,
      leaseEpoch: 8,
      expiresInMs: -1_000,
      instanceId: "box-expired-attributed",
      backend: "local",
      resumeBackendId: "local",
      resumeState: { backendId: "local", sessionState: {} },
    });
    expect(old).toBeTruthy();

    let deleteCount = 0;
    let successorRole: string | null = null;
    const terminateSpy: TerminateBoxFn = async (
      _settings,
      _lease,
      _observability,
      persistArchive,
    ) => {
      const successor = await acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: ws.groupId,
        kind: "turn",
        holderId: "late-successor",
        backend: "local",
        leaseTtlMs: 45_000,
      });
      successorRole = successor.role;
      const { wrote } = await persistArchive(null);
      if (!wrote) return false;
      deleteCount += 1;
      return true;
    };

    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: terminateSpy,
    });
    const result = await reapSandboxLeases();

    expect(successorRole).toBe("fenced");
    expect(deleteCount).toBe(1);
    expect(result.terminated).toBeGreaterThanOrEqual(1);
    const row = await readRow(ws.workspaceId, ws.groupId);
    expect(row?.liveness).toBe("cold");
    expect(row?.instance_id).toBeNull();
  }, 60_000);

  // ── FINDING 2: failed cold-warm preserves the workspace archive for retry.
  // When failWarmingToCold rolls back a failed spawn, it used to null resume_state
  // unconditionally, destroying the archive a prior drain had folded onto the cold
  // lease. The next re-warm would start an empty box. The fix: preserve the minimal
  // archive-only envelope (same shape confirmDrainCold keeps) across the failure.
  test("(F2) failWarmingToCold preserves the /workspace archive on the lease for retry", async () => {
    if (!available) return;

    const ws = await freshWorkspace();
    const ARCHIVE_B64 = Buffer.from("WORKSPACE_ARCHIVE_RETRY_TEST").toString("base64");
    // Simulate a cold lease that already carries a persisted /workspace archive
    // (from a prior drain). A re-warm attempt won the warming CAS but then the
    // spawn failed, so failWarmingToCold must NOT destroy the archive.
    await admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, instance_id, backend, lease_epoch,
        resume_backend_id, resume_state, expires_at
      ) values (
        ${ws.accountId}, ${ws.workspaceId}, ${ws.groupId}, 'warming', 0, 0, 0, null,
        'modal', 7, 'modal',
        ${JSON.stringify({
          backendId: "modal",
          sessionState: { workspaceArchive: ARCHIVE_B64 },
        })}::text::jsonb,
        now() + interval '60s'
      )`;

    // Simulate spawn failure: call failWarmingToCold.
    const { failWarmingToCold: failWarmToCold } = await import("@opengeni/db");
    await failWarmToCold(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: 7,
    });

    // The lease must be cold again, but the archive must survive.
    const [row] = await admin<
      {
        liveness: string;
        archive: string | null;
        backend_id: string | null;
        resume_backend_id: string | null;
      }[]
    >`
      select liveness,
             resume_state #>> '{sessionState,workspaceArchive}' as archive,
             resume_state ->> 'backendId' as backend_id,
             resume_backend_id
      from sandbox_leases where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;

    expect(row?.liveness).toBe("cold");
    // Archive preserved — the next re-warm can hydrate from it.
    expect(row?.archive).toBe(ARCHIVE_B64);
    expect(row?.backend_id).toBe("modal");
    expect(row?.resume_backend_id).toBe("modal");
  }, 60_000);

  // ── FINDING 2 (negative case): failWarmingToCold without an archive still nulls resume_state.
  test("(F2b) failWarmingToCold without an archive nulls resume_state (clean cold, no regression)", async () => {
    if (!available) return;

    const ws = await freshWorkspace();
    await admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch, expires_at
      ) values (
        ${ws.accountId}, ${ws.workspaceId}, ${ws.groupId}, 'warming', 0, 0, 0,
        'modal', 3, now() + interval '60s'
      )`;

    const { failWarmingToCold: failWarmToCold } = await import("@opengeni/db");
    await failWarmToCold(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: 3,
    });

    const [row] = await admin<{ liveness: string; resume_state: unknown }[]>`
      select liveness, resume_state from sandbox_leases
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    expect(row?.liveness).toBe("cold");
    expect(row?.resume_state).toBeNull();
  }, 60_000);

  // ── Gated live-Modal terminate (opt-in). RUN_MODAL_LIVE=1 + [opengeni] profile
  //    in ~/.modal.toml. Stands up a real box, folds it onto a draining lease,
  //    runs the REAL reaper terminate path, asserts the box is stopped. Terminate
  //    in finally regardless. Never prints a secret.
  test("(6) [gated] live Modal: the reaper's real terminate path stops a real box", async () => {
    if (!available) return;
    if (process.env.RUN_MODAL_LIVE !== "1") {
      // Not a failure — the non-gated scope is green without Modal creds.
      return;
    }
    const settings = testSettings({
      sandboxBackend: "modal",
      webSearchEnabled: false,
      sandboxOwnershipEnabled: true,
    });
    const {
      createSandboxClientForBackend,
      establishSandboxSessionFromEnvelope,
      serializeEstablishedSandboxEnvelope,
    } = await import("@opengeni/runtime");
    const modalClient = createSandboxClientForBackend("modal", settings) as {
      backendId: string;
      delete?: (state: unknown) => Promise<unknown>;
      serializeSessionState?: (state: unknown) => Promise<Record<string, unknown>>;
    };
    // Create a real box, run the REAL reaper activity against a draining lease
    // folded with its envelope, and assert the terminate path drained it cold.
    const ws = await freshWorkspace();
    let established: Awaited<ReturnType<typeof establishSandboxSessionFromEnvelope>> | undefined;
    try {
      established = await establishSandboxSessionFromEnvelope(settings, null, {
        sessionId: ws.groupId,
        recovery: "create-or-restore",
        admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
        backendOverride: "modal",
      });
      // Fold the box onto the lease via the SAME serializer production uses
      // (serializeEstablishedSandboxEnvelope), so the envelope nests the flat
      // provider state (with sandboxId) under sessionState.providerState — the
      // exact shape the reaper's terminate path must unwrap.
      const envelope = await serializeEstablishedSandboxEnvelope(established);
      await insertLease(ws, {
        liveness: "draining",
        refcount: 0,
        leaseEpoch: 1,
        expiresInMs: -1_000,
        instanceId: established.instanceId,
        backend: "modal",
        resumeBackendId: "modal",
        resumeState: envelope,
      });
      const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(settings));
      const result = await reapSandboxLeases();
      expect(result.terminated).toBeGreaterThanOrEqual(1);
      const row = await readRow(ws.workspaceId, ws.groupId);
      expect(row?.liveness).toBe("cold");
    } finally {
      // Defensive: ensure the box is gone even if the reaper path didn't run it.
      try {
        if (established && modalClient.delete) {
          await modalClient.delete(established.sessionState);
        }
      } catch {
        /* already terminated */
      }
    }
  }, 180_000);

  // The orderly provider-deadline rotation checkpoint (the turn-side path that
  // licenses SandboxDeadlineRotationError): rotation requested mid-turn with
  // the holder intact checkpoints; with the holder missing at the same
  // epoch/instance the defense-in-depth reinstate makes the checkpoint succeed
  // instead of silently skipping on `attempt_fenced`; a changed epoch never
  // captures and never inserts a holder.
  function modalCheckpointSession(snapshotId: string) {
    let captureCalls = 0;
    return {
      session: {
        state: { workspacePersistence: "snapshot_filesystem" },
        modal: {
          cpClient: {
            workspaceNameLookup: async () => ({ workspaceName: "opengeni-test", username: "" }),
          },
          profile: { serverUrl: "https://modal.test" },
          environmentName: () => "main",
        },
        persistWorkspace: async () => {
          captureCalls += 1;
          return new TextEncoder().encode(
            `MODAL_SANDBOX_FS_SNAPSHOT_V1\n{"snapshot_id":"${snapshotId}","workspace_persistence":"snapshot_filesystem"}`,
          );
        },
      },
      captures: () => captureCalls,
    };
  }

  test("(1b-rotation-checkpoint) rotation requested with the holder intact produces the orderly checkpoint", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const instanceId = "box-rotation-intact";
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 21,
      expiresInMs: 600_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
    await admin`
      update sandbox_leases set rotation_requested_at = now(), rotation_reason = 'provider_deadline'
      where id = ${leaseId}`;
    const box = modalCheckpointSession("im-rotation-intact");
    const result = await persistSandboxDeadlineRotationCheckpoint(
      {
        db,
        settings: testSettings({ sandboxSnapshotIntervalMs: 1, sandboxSnapshotTimeoutMs: 5_000 }),
      },
      {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        sandboxGroupId: ids.groupId,
      },
      box.session,
      { leaseEpoch: 21, instanceId },
    );
    expect(result.holder).toBe("present");
    expect(result.checkpointed).toBe(true);
    expect(box.captures()).toBe(1);
    expect(result.lease).toMatchObject({
      liveness: "warm",
      leaseEpoch: 21,
      archiveComplete: true,
      archiveCapture: null,
    });
    expect(await holderCount(ids.workspaceId, ids.groupId, "turn")).toBe(1);
  }, 60_000);

  test("(1b-rotation-checkpoint-lost-holder) a lost holder at the same epoch/instance is reinstated so the checkpoint still succeeds", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const instanceId = "box-rotation-lost-holder";
    // The holder was already dropped and the lease fell to draining (rotation
    // grace is zero) - exactly the post-release state the reaper would act on.
    const leaseId = await insertLease(ids, {
      liveness: "draining",
      refcount: 0,
      turnHolders: 0,
      leaseEpoch: 22,
      expiresInMs: -1,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    await admin`
      update sandbox_leases set rotation_requested_at = now(), rotation_reason = 'provider_deadline'
      where id = ${leaseId}`;
    const box = modalCheckpointSession("im-rotation-lost-holder");
    const baseIds = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      turnId: attempt.turnId,
      attemptId: attempt.attemptId,
      sandboxGroupId: ids.groupId,
    };
    const settings = testSettings({
      sandboxSnapshotIntervalMs: 1,
      sandboxSnapshotTimeoutMs: 5_000,
    });
    // Without reinstatement the warm capture cannot claim (attempt_fenced).
    expect(
      await maybePersistWarmWorkspaceSnapshot({ db, settings }, baseIds, box.session, 22),
    ).toBe(false);
    expect(box.captures()).toBe(0);

    const result = await persistSandboxDeadlineRotationCheckpoint(
      { db, settings },
      baseIds,
      box.session,
      { leaseEpoch: 22, instanceId },
    );
    expect(result.holder).toBe("reinstated");
    expect(result.checkpointed).toBe(true);
    expect(box.captures()).toBe(1);
    expect(await holderCount(ids.workspaceId, ids.groupId, "turn")).toBe(1);
    expect(result.lease).toMatchObject({
      liveness: "warm",
      leaseEpoch: 22,
      instanceId,
      archiveComplete: true,
    });
    // A second pass is idempotent: holder present, no extra provider capture.
    const again = await persistSandboxDeadlineRotationCheckpoint(
      { db, settings },
      baseIds,
      box.session,
      { leaseEpoch: 22, instanceId },
    );
    expect(again.holder).toBe("present");
    expect(again.checkpointed).toBe(true);
    expect(box.captures()).toBe(1);
  }, 60_000);

  test("(1b-rotation-checkpoint-fenced) a changed epoch/instance never captures and never reinstates a holder", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const instanceId = "box-rotation-fenced";
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 0,
      turnHolders: 0,
      leaseEpoch: 23,
      expiresInMs: 600_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    await admin`
      update sandbox_leases set rotation_requested_at = now(), rotation_reason = 'provider_deadline'
      where id = ${leaseId}`;
    const box = modalCheckpointSession("im-rotation-fenced");
    const settings = testSettings({
      sandboxSnapshotIntervalMs: 1,
      sandboxSnapshotTimeoutMs: 5_000,
    });
    const baseIds = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      turnId: attempt.turnId,
      attemptId: attempt.attemptId,
      sandboxGroupId: ids.groupId,
    };
    for (const expected of [
      { leaseEpoch: 22, instanceId },
      { leaseEpoch: 23, instanceId: "box-someone-else" },
    ]) {
      const result = await persistSandboxDeadlineRotationCheckpoint(
        { db, settings },
        baseIds,
        box.session,
        expected,
      );
      expect(result.holder).toBe("lease_fenced");
      expect(result.checkpointed).toBe(false);
    }
    expect(box.captures()).toBe(0);
    expect(await holderCount(ids.workspaceId, ids.groupId, "turn")).toBe(0);
  }, 60_000);

  test("(1b-rotation-admission) a mutation admitted under a requested rotation fails rotation_in_progress, not lease_fenced", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const instanceId = "box-rotation-admission";
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      leaseEpoch: 24,
      expiresInMs: 600_000,
      instanceId,
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: instanceId } },
      },
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
    await admin`
      update sandbox_leases set rotation_requested_at = now(), rotation_reason = 'provider_deadline'
      where id = ${leaseId}`;
    const identity = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 24,
      expectedInstanceId: instanceId,
    };
    const rotating = await advanceWorkspaceGeneration(db, {
      ...identity,
      operation: "writeDuringRotation",
    }).catch((error) => error);
    expect(rotating).toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect((rotating as SandboxWorkspaceMutationFencedError).code).toBe("rotation_in_progress");
    // A genuine epoch/instance mismatch keeps the historical code.
    const stale = await advanceWorkspaceGeneration(db, {
      ...identity,
      expectedEpoch: 23,
      operation: "staleEpoch",
    }).catch((error) => error);
    expect((stale as SandboxWorkspaceMutationFencedError).code).toBe("lease_fenced");
    const otherBox = await advanceWorkspaceGeneration(db, {
      ...identity,
      expectedInstanceId: "box-other",
      operation: "otherInstance",
    }).catch((error) => error);
    expect((otherBox as SandboxWorkspaceMutationFencedError).code).toBe("lease_fenced");
  }, 60_000);

  test("(1a-rotation-reason) the box-terminated event carries the drain reason", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    await insertLease(ids, {
      liveness: "warm",
      refcount: 0,
      leaseEpoch: 15,
      expiresInMs: 600_000,
      instanceId: "box-terminated-reason",
      backend: "modal",
      resumeBackendId: "modal",
      resumeState: {
        backendId: "modal",
        sessionState: { providerState: { sandboxId: "box-terminated-reason" } },
      },
    });
    await admin`
      update sandbox_leases set
        provider_created_at = now() - interval '30 minutes',
        provider_deadline_at = now() + interval '30 minutes'
      where workspace_id = ${ids.workspaceId}
        and sandbox_group_id = ${ids.groupId}`;
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(), {
      terminateBox: spy.fn,
    });
    await reapSandboxLeases();
    expect(spy.calls).toContainEqual({ group: ids.groupId, epoch: 15 });
    expect((await readRow(ids.workspaceId, ids.groupId))?.liveness).toBe("cold");
    const events = await admin<Array<{ payload: Record<string, unknown> }>>`
      select payload from session_events
      where workspace_id = ${ids.workspaceId}
        and session_id = ${attempt.sessionId}
        and type = 'sandbox.box.terminated'`;
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({
      actor: "reaper",
      instanceId: "box-terminated-reason",
      drainReason: "provider_deadline",
      providerStopped: true,
    });
  }, 60_000);

  for (const native of [false, true]) {
    test(`historical checkpoint recovery preserves the audited gap; native=${native}`, async () => {
      if (!available) throw new Error("Real PostgreSQL required");
      const ids = await freshWorkspace();
      const attempt = await freshWarmSnapshotAttempt(ids);
      ids.groupId = attempt.sandboxGroupId;
      const archive = Buffer.from(
        native
          ? `MODAL_SANDBOX_FS_SNAPSHOT_V1\n${JSON.stringify({ snapshot_id: "im-historical-recovery", workspace_persistence: "snapshot_filesystem" })}`
          : "historical-archive",
      ).toString("base64");
      const tarDescriptor = archiveDescriptor(archive, 1_900_000_000_000);
      const descriptor = native
        ? {
            version: 2 as const,
            kind: "provider_snapshot" as const,
            revision: `wa2:1900000000000:${tarDescriptor.archiveSha256}`,
            archiveSha256: tarDescriptor.archiveSha256,
            archiveBytes: tarDescriptor.archiveBytes,
            capturedAt: tarDescriptor.capturedAt,
            provider: "modal_snapshot_filesystem" as const,
            snapshotId: "im-historical-recovery",
            workspacePersistence: "snapshot_filesystem",
          }
        : tarDescriptor;
      // Deferred checkpoint validators run as the non-bypass owner under FORCE
      // RLS, even when invoked by admin. Keep tenant scope through COMMIT so
      // native artifact checks see the exact fixture instead of an invisible row.
      const mutateFixture = (write: (tx: postgres.TransactionSql) => PromiseLike<unknown>) =>
        admin.begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${ids.accountId}, true),
            set_config('opengeni.workspace_id', ${ids.workspaceId}, true)`;
          await write(tx);
        });
      const leaseId = await insertLease(ids, {
        liveness: "cold",
        backend: "modal",
        refcount: 0,
        leaseEpoch: 1,
        instanceId: null,
        resumeBackendId: "modal",
        resumeState: {
          backendId: "modal",
          sessionState: {
            workspaceArchive: archive,
            workspaceArchiveMeta: descriptor,
          },
        },
      });
      if (native) {
        const binding = {
          version: 1,
          serverUrl: "https://modal.test",
          workspaceName: "historical-recovery",
          environment: "main",
        };
        const artifact = await registerSandboxCheckpointArtifact(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.groupId,
          sourceLeaseId: leaseId,
          sourceLeaseEpoch: 1,
          sourceInstanceId: "gone-provider",
          sourceWorkspaceGeneration: 0,
          providerBinding: binding,
          providerBindingKey: JSON.stringify(binding),
          workspaceArchive: archive,
          workspaceArchiveMeta: descriptor,
        });
        await mutateFixture(async (tx) => {
          await tx`update sandbox_leases set archive_generation = 0, current_checkpoint_artifact_id = ${artifact.id} where id = ${leaseId}`;
          await tx`update sandbox_checkpoint_artifacts set state = 'current' where id = ${artifact.id}`;
        });
      }
      await mutateFixture(
        (tx) =>
          tx`update sandbox_leases set workspace_generation = 3, archive_generation = 0 where id = ${leaseId}`,
      );
      const scope = {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
      };
      const authorization = {
        ...scope,
        expectedEpoch: 1,
        expectedWorkspaceGeneration: 3,
        expectedArchiveGeneration: 0,
        selectedRevision: descriptor.revision,
        operationId: crypto.randomUUID(),
        subjectId: "operator@example.test",
        reason: "Recover the preserved checkpoint; subsequent writes are unavailable",
        acceptHistoricalCheckpoint: true as const,
      };
      expect(await authorizeHistoricalSandboxCheckpointRecovery(db, authorization)).toEqual({
        authorized: false,
      });
      await admin`update session_turn_attempts set state = 'closed', outcome = 'completed',
      closed_at = now() - interval '2 minutes', quiesced_at = null where id = ${attempt.attemptId}`;
      await verifyPendingQuiescenceBlocks(ids, attempt, async () => {
        expect(await authorizeHistoricalSandboxCheckpointRecovery(db, authorization)).toEqual({
          authorized: false,
        });
      });
      expect(
        await authorizeHistoricalSandboxCheckpointRecovery(db, {
          ...authorization,
          expectedWorkspaceGeneration: 4,
        }),
      ).toEqual({ authorized: false });
      await admin`update sandbox_leases set liveness = 'warming' where id = ${leaseId}`;
      expect(
        await beginSandboxRematerialization(db, {
          ...scope,
          expectedEpoch: 1,
          rematerializationId: crypto.randomUUID(),
        }),
      ).toMatchObject({
        status: "blocked",
        code: "archive_generation_mismatch",
      });
      await admin`update sandbox_leases set liveness = 'cold' where id = ${leaseId}`;
      expect(await authorizeHistoricalSandboxCheckpointRecovery(db, authorization)).toEqual({
        authorized: true,
      });
      for (const mutation of [
        "epoch",
        "generation",
        "pointer",
        "revision",
        "receipt-group",
      ] as const) {
        // Native revision mismatch is rejected by the existing SQL artifact fence.
        if (native && mutation === "revision") continue;
        if (mutation === "epoch")
          await admin`update sandbox_leases set lease_epoch = 2 where id = ${leaseId}`;
        if (mutation === "generation")
          await mutateFixture(
            (tx) => tx`update sandbox_leases set workspace_generation = 4 where id = ${leaseId}`,
          );
        if (mutation === "pointer")
          await mutateFixture(
            (tx) => tx`update sandbox_leases set resume_state = jsonb_set(resume_state,
          '{opengeniHistoricalArchiveRecoveryId}', to_jsonb(${crypto.randomUUID()}::text)) where id = ${leaseId}`,
          );
        if (mutation === "revision")
          await mutateFixture(
            (tx) => tx`update sandbox_leases set resume_state = jsonb_set(resume_state,
          '{sessionState,workspaceArchiveMeta,revision}', to_jsonb('wa1:1900000000001:changed'::text)) where id = ${leaseId}`,
          );
        if (mutation === "receipt-group")
          await admin`update audit_events set target_id = ${crypto.randomUUID()} where id = ${authorization.operationId}`;
        expect(
          await acquireLease(db, {
            computePolicy: "unbounded_test_fixture",
            ...scope,
            kind: "viewer",
            holderId: "recovery-negative",
            backend: "modal",
            leaseTtlMs: 60_000,
          }),
        ).toMatchObject({ role: "blocked" });
        await mutateFixture(
          (tx) => tx`update sandbox_leases set lease_epoch = 1, workspace_generation = 3,
          resume_state = jsonb_set(resume_state, '{opengeniHistoricalArchiveRecoveryId}',
          to_jsonb(${authorization.operationId}::text)) where id = ${leaseId}`,
        );
        await mutateFixture(
          (tx) => tx`update sandbox_leases set resume_state = jsonb_set(resume_state,
          '{sessionState,workspaceArchiveMeta,revision}', to_jsonb(${descriptor.revision}::text)) where id = ${leaseId}`,
        );
        await admin`update audit_events set target_id = ${ids.groupId} where id = ${authorization.operationId}`;
      }
      expect(await authorizeHistoricalSandboxCheckpointRecovery(db, authorization)).toEqual({
        authorized: true,
      });
      const elected = await acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        ...scope,
        kind: "viewer",
        holderId: "recovery-verification",
        backend: "modal",
        leaseTtlMs: 60_000,
      });
      const rematerializationId = crypto.randomUUID();
      const epoch = elected.lease.leaseEpoch;
      if (native) {
        // The immutable source generation cannot be rebound to a newer archive
        // generation. Exercise the deferred fence without disabling any guard.
        await expect(
          mutateFixture(
            (tx) => tx`update sandbox_leases set archive_generation = 1 where id = ${leaseId}`,
          ),
        ).rejects.toThrow("current checkpoint artifact does not match its exact lease scope");
        expect(await readLease(db, ids.workspaceId, ids.groupId)).toMatchObject({
          archiveGeneration: 0,
        });
      }
      expect(
        await beginSandboxRematerialization(db, {
          ...scope,
          expectedEpoch: epoch,
          rematerializationId,
        }),
      ).toMatchObject({ status: "started" });
      expect(
        await recordWarmingSandboxCreated(db, {
          ...scope,
          expectedEpoch: epoch,
          rematerializationId,
          instanceId: "verified-recovery-box",
          resumeBackendId: "modal",
          resumeState: {
            backendId: "modal",
            sessionState: {
              providerState: { sandboxId: "verified-recovery-box" },
            },
          },
          leaseTtlMs: 60_000,
        }),
      ).toMatchObject({ recorded: true });
      await markSandboxRestoreVerifying(db, {
        ...scope,
        expectedEpoch: epoch,
        rematerializationId,
      });
      const committed = await commitWarmingToWarm(db, {
        ...scope,
        expectedEpoch: epoch,
        instanceId: "verified-recovery-box",
        resumeBackendId: "modal",
        resumeState: {
          backendId: "modal",
          sessionState: {
            providerState: { sandboxId: "verified-recovery-box" },
          },
        },
        rematerialization: {
          id: rematerializationId,
          verifiedRevision: descriptor.revision,
        },
        leaseTtlMs: 60_000,
      });
      expect(committed.committed).toBe(true);
      expect(committed.lease).toMatchObject({
        workspaceGeneration: 3,
        archiveGeneration: 0,
        archiveComplete: false,
      });
      const [receipt] =
        await admin`select metadata from audit_events where id = ${authorization.operationId}`;
      expect(receipt?.metadata).toMatchObject({
        workspaceGeneration: 3,
        archiveGeneration: 0,
        selectedRevision: descriptor.revision,
      });
      await releaseLeaseHolder(db, {
        ...scope,
        kind: "viewer",
        holderId: "recovery-verification",
        idleGraceMs: 1,
      });
      await admin`update sandbox_leases set expires_at = now() - interval '1 second' where id = ${leaseId}`;
      const draining = await readLease(db, ids.workspaceId, ids.groupId);
      const spy = makeTerminateSpy();
      const recoveryDrain = await createSandboxLeaseActivities(reaperServices(), {
        terminateBox: spy.fn,
      }).drainSandboxLease({
        target: {
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.groupId,
          instanceId: "verified-recovery-box",
          leaseEpoch: draining!.leaseEpoch,
        },
        timeoutClass: "fast",
        snapshotTimeoutMs: 60_000,
        captureTimeoutMs: 120_000,
        operationId: crypto.randomUUID(),
      });
      expect(recoveryDrain).toMatchObject({ status: "terminated" });
      expect(await readLease(db, ids.workspaceId, ids.groupId)).toMatchObject({
        archiveGeneration: 3,
        archiveComplete: true,
      });
    }, 180_000);
  }
});

describe("shell command durability round trips", () => {
  async function runningCommandFixture() {
    const ids = await freshWorkspace();
    const attempt = await freshWarmSnapshotAttempt(ids);
    ids.groupId = attempt.sandboxGroupId;
    const leaseId = await insertLease(ids, {
      liveness: "warm",
      refcount: 1,
      leaseEpoch: 9,
      expiresInMs: 600_000,
      instanceId: "box-round-trips",
      backend: "modal",
    });
    await insertHolder(ids, leaseId, "turn", attempt.holderId, 0, attempt.sessionId);
    const fence = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      ...attempt,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 9,
      expectedInstanceId: "box-round-trips",
    };
    return { ids, attempt, fence };
  }

  test("admission and settlement of one command pay few serial database round trips", async () => {
    if (!available) return;
    const { fence } = await runningCommandFixture();
    // One connection, so the counts include no connection setup after warm-up.
    const proxy = await startPgWireProxy(shared!.appUrl);
    const proxied = createDb(proxy.url, { max: 1 });
    try {
      const run = async () => {
        proxy.reset();
        const admission = await advanceWorkspaceGeneration(proxied.db, {
          ...fence,
          operation: "execCommand",
        });
        const admissionFlights = proxy.flights();
        proxy.reset();
        await verifyWorkspaceMutationSettlement(proxied.db, {
          ...fence,
          admission,
          operation: "execCommand",
          outcome: "resolved",
        });
        return { admissionFlights, settlementFlights: proxy.flights() };
      };
      await run();
      const { admissionFlights, settlementFlights } = await run();
      // Each flight is one wait for the database under network latency. They
      // were 12 and 15: the control advisory lock, the cursor, turn and attempt
      // locks and the open-interruption read each waited for the previous
      // reply, and every settlement ran the exact quiescence query because its
      // own unsettled admission made the running attempt a pending writer.
      expect(admissionFlights).toBeLessThanOrEqual(9);
      expect(settlementFlights).toBeLessThanOrEqual(11);
    } finally {
      await proxied.close();
      await proxy.close();
    }
  }, 120_000);

  test("settling a command whose attempt closed meanwhile still wakes the session for its quiescence receipt", async () => {
    if (!available) return;
    const { ids, attempt, fence } = await runningCommandFixture();
    const wakes = async () =>
      (
        await admin<{ n: number }[]>`
          select count(*)::int as n from session_workflow_wake_outbox
          where workspace_id = ${ids.workspaceId}
            and session_id = ${attempt.sessionId}
            and reason = 'workspace_mutation_settled_quiescence'`
      )[0]!.n;

    // While the attempt runs, settlement needs no wake.
    const running = await advanceWorkspaceGeneration(db, { ...fence, operation: "execCommand" });
    await verifyWorkspaceMutationSettlement(db, {
      ...fence,
      admission: running,
      operation: "execCommand",
      outcome: "resolved",
    });
    expect(await wakes()).toBe(0);

    // The attempt closes while its command is still running: the command is
    // its last physical writer, so settling it must wake the session.
    const inFlight = await advanceWorkspaceGeneration(db, { ...fence, operation: "execCommand" });
    await admin`
      update session_turn_attempts set
        state = 'closed', outcome = 'completed',
        closed_at = now(), updated_at = now()
      where id = ${attempt.attemptId}`;
    const settled = await verifyWorkspaceMutationSettlement(db, {
      ...fence,
      admission: inFlight,
      operation: "execCommand",
      outcome: "resolved",
    }).catch((error: unknown) => error);
    // The output is rejected (the attempt is fenced), but the command is
    // physically settled and the session is woken.
    expect(settled).toBeInstanceOf(SandboxWorkspaceMutationOutputRejectedError);
    const [row] = await admin<{ provider_outcome: string | null; settled_at: Date | null }[]>`
      select provider_outcome, settled_at from sandbox_workspace_mutation_admissions
      where id = ${inFlight.id}`;
    expect(row?.provider_outcome).toBe("resolved");
    expect(row?.settled_at).not.toBeNull();
    expect(await wakes()).toBe(1);
  }, 120_000);
});
