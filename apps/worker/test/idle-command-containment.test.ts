// Idle command containment: legacy retained background commands must not hold a
// Modal box warm until its provider deadline. Drives the real reaper activities
// (prepare sweep -> drain -> confirm cold) and the real lease/process/command
// ledger against PostgreSQL; only the provider snapshot + stop is spied.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { getSettings, type Settings } from "@opengeni/config";
import {
  acquireLease,
  advanceWorkspaceGeneration,
  advanceWorkspaceGenerationForDirectRequest,
  claimSessionWorkForAttempt,
  confirmDrainCold,
  createDb,
  createSession,
  enrollRetainedCommandContainment,
  reconcileSessionAttemptQuiescence,
  peekSessionWork,
  getRetainedProcess,
  initializeSessionStartAtomically,
  markWarmLeaseInstanceLost,
  readLease,
  reapStaleLeaseHoldersGlobal,
  releaseLeaseHolder,
  retainedProcessSettlementIdentity,
  retainWorkspaceMutationProcess,
  SandboxWorkspaceMutationFencedError,
  settleRetainedProcess,
  settleSessionInputWait,
  type CommandContainmentInspection,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { createProviderCommandRetainer } from "@opengeni/db/retained-provider-commands";
import { appendSessionCommandOutput } from "@opengeni/db/session-command-output";
import { createObservability, type Observability } from "@opengeni/observability";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createSandboxLeaseActivities } from "../src/activities/sandbox-lease";
import { type TerminateBoxFn } from "../src/activities/sandbox-lease/types";
import type { ActivityServices } from "../src/activities/types";
import { sandboxLeaseHolderIdForAttempt } from "../src/sandbox-resume/services";

const WINDOW_MS = 30 * 60_000;
const EPOCH = 12;
const MODAL_PROVIDER_BINDING = {
  key: '{"version":1,"serverUrl":"https://modal.test","workspaceName":"opengeni-test","environment":"test"}',
  binding: {
    version: 1 as const,
    serverUrl: "https://modal.test",
    workspaceName: "opengeni-test",
    environment: "test",
  },
};
const SETTINGS = testSettings({
  sandboxBackend: "modal",
  webSearchEnabled: false,
  sandboxOwnershipEnabled: true,
  sandboxViewerHolderTtlMs: 90_000,
  sandboxIdleGraceMs: 15 * 60_000,
  sandboxIdleCommandContainmentMs: WINDOW_MS,
  sandboxLeaseReaperPeriodMs: 30_000,
});

let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-idle-command-containment");
  if (!shared) throw new Error("Real PostgreSQL required for idle command containment");
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

function services(
  observability: Observability = createObservability(SETTINGS, { component: "worker-test" }),
  settings: Settings = SETTINGS,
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

function archiveDescriptor(archive: string) {
  const bytes = Buffer.from(archive, "base64");
  const archiveSha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return {
    version: 1 as const,
    revision: `wa1:1900000000000:${archiveSha256}`,
    archiveSha256,
    archiveBytes: bytes.length,
    capturedAt: new Date(1_900_000_000_000).toISOString(),
    workspace: {
      algorithm: "sha256" as const,
      sha256: archiveSha256,
      entryCount: 1,
      fileCount: 1,
      totalFileBytes: bytes.length,
    },
  };
}

/** Provider seam spy: verified capture through the real publication CAS, then
 * "stop". The order is the production one: persist before terminate. */
function terminateSpy() {
  const persisted: boolean[] = [];
  const fn: TerminateBoxFn = async (_settings, _lease, _observability, persistArchive) => {
    const archive = Buffer.from("IDLE_CONTAINMENT_ARCHIVE").toString("base64");
    const { wrote } = await persistArchive(archive, archiveDescriptor(archive));
    persisted.push(wrote);
    return wrote;
  };
  return { fn, persisted };
}

type Fixture = Awaited<ReturnType<typeof idleFixture>>;

const IDLE_NOTICE =
  "`bun run dev --port 3000` was stopped because nobody used this session for 30 minutes " +
  "and it printed no output in that time; the workspace was saved. Restart it if you still need it.";

async function startAttempt(
  ids: { accountId: string; workspaceId: string },
  sandboxGroupId: string | undefined,
  parentSessionId?: string,
) {
  const session = await createSession(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    initialMessage: "run the dev server",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    ...(sandboxGroupId ? { sandboxGroupId } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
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
    dispatchId: `containment-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`fixture turn not claimed: ${claim.reason}`);
  return {
    sessionId: session.id,
    turnId: claim.turn.id,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
    sandboxGroupId: session.sandboxGroupId,
    holderId: sandboxLeaseHolderIdForAttempt(attemptId),
  };
}

async function insertTurnHolder(
  fixture: { accountId: string; workspaceId: string; leaseId: string },
  attempt: { holderId: string; sessionId: string },
) {
  await admin`insert into sandbox_lease_holders
    (account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at)
    values (${fixture.accountId}, ${fixture.leaseId}, ${fixture.workspaceId}, 'turn',
      ${attempt.holderId}, ${attempt.sessionId}, now())`;
  await admin`update sandbox_leases set refcount = refcount + 1, turn_holders = turn_holders + 1
    where id = ${fixture.leaseId}`;
}

/** Ordinary turn settlement as the durable rows record it: attempt closed,
 * turn finished, session back to idle. */
async function finishTurn(
  attempt: { attemptId: string; turnId: string; sessionId: string },
  outcome: "completed" | "cancelled" = "completed",
) {
  await admin`update session_turn_attempts set state = 'closed', outcome = ${outcome},
    closed_at = now(),
    quiesced_at = case when ${outcome} = 'completed' then now() else null end
    where id = ${attempt.attemptId}`;
  await admin`update session_turns set status = ${outcome}, finished_at = now(),
    active_attempt_id = null where id = ${attempt.turnId}`;
  await admin`update sessions set status = 'idle', active_turn_id = null
    where id = ${attempt.sessionId} and active_turn_id = ${attempt.turnId}`;
}

/** One singleton sandbox group whose completed turn left a legacy background
 * command running (e.g. a dev server) under a non-expiring process holder. */
async function idleFixture(
  options: {
    outcome?: string;
    reconcileAttempts?: number;
    parent?: boolean;
    backend?: "modal" | "docker" | "local";
  } = {},
) {
  const backend = options.backend ?? "modal";
  const sdkBackendId = { modal: "modal", docker: "docker", local: "unix_local" }[backend];
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('containment') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'containment') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const ids = { accountId: account!.id, workspaceId: workspace!.id };
  const parent = options.parent ? await startAttempt(ids, undefined) : null;
  if (parent) await finishTurn(parent);
  const attempt = await startAttempt(ids, undefined, parent?.sessionId);
  const instanceId = `box-${crypto.randomUUID()}`;
  const resumeState =
    backend === "modal"
      ? { backendId: "modal", sessionState: { providerState: { sandboxId: instanceId } } }
      : {
          backendId: sdkBackendId,
          opengeniProviderInstanceId: instanceId,
          sessionState: {
            providerState:
              backend === "docker"
                ? { containerId: instanceId }
                : { workspaceRootPath: `/tmp/${instanceId}` },
          },
        };
  const [lease] = await admin<{ id: string }[]>`
    insert into sandbox_leases (account_id, workspace_id, sandbox_group_id, liveness, refcount,
      turn_holders, viewer_holders, instance_id, backend, lease_epoch, resume_backend_id,
      resume_state, expires_at)
    values (${ids.accountId}, ${ids.workspaceId}, ${attempt.sandboxGroupId}, 'warm', 0, 0, 0,
      ${instanceId}, ${backend}, ${EPOCH}, ${sdkBackendId},
      ${JSON.stringify(resumeState)}::text::jsonb,
      now() + interval '10 minutes')
    returning id`;
  const fixture = {
    ...ids,
    attempt,
    parent,
    leaseId: lease!.id,
    instanceId,
    sandboxGroupId: attempt.sandboxGroupId,
    processId: crypto.randomUUID(),
    command: "bun run dev --port 3000",
  };
  await insertTurnHolder(fixture, attempt);
  const admission = await advanceWorkspaceGeneration(db, {
    ...ids,
    ...attempt,
    expectedEpoch: EPOCH,
    expectedInstanceId: instanceId,
    operation: "exec_command",
    routeKind: "home",
    routeTargetId: null,
    routeEpoch: 0,
  });
  await retainWorkspaceMutationProcess(db, {
    ...ids,
    sessionId: attempt.sessionId,
    processId: fixture.processId,
    providerSessionId: 7,
    admissionId: admission.id,
    admittedWorkspaceGeneration: admission.workspaceGeneration,
    operation: "exec_command",
    ...(backend === "modal" ? { providerBinding: MODAL_PROVIDER_BINDING } : {}),
    backgroundCommand: { commandId: fixture.processId, command: fixture.command },
    owner: {
      kind: "turn",
      turnId: attempt.turnId,
      executionGeneration: attempt.executionGeneration,
      attemptId: attempt.attemptId,
      holderId: attempt.holderId,
      sandboxGroupId: attempt.sandboxGroupId,
      expectedEpoch: EPOCH,
      expectedInstanceId: instanceId,
      routeKind: "home",
      routeTargetId: null,
      routeEpoch: 0,
    },
  });
  // Healthy (or repeatedly erroring) observation; no stop intent anywhere.
  await admin`update sandbox_retained_processes set
    last_reconcile_outcome = ${options.outcome ?? "provider_running"},
    reconcile_attempts = ${options.reconcileAttempts ?? 3}
    where id = ${fixture.processId}`;
  // Ordinary turn finalization: writers quiesced, turn holder released, attempt
  // closed. The adopted command keeps its own process holder and parent
  // admission, so the box stays warm.
  await releaseLeaseHolder(db, {
    ...ids,
    sandboxGroupId: attempt.sandboxGroupId,
    kind: "turn",
    holderId: attempt.holderId,
    idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    workspaceWritersQuiesced: true,
  });
  await finishTurn(attempt);
  return { ...fixture, admission };
}

/** A singleton sandbox group whose only work is a workspace file transfer
 * job an API request started and nobody follows any more: direct-owned, not
 * a model-visible background command, under its own process holder. */
async function directTransferJobFixture() {
  const fixture = await idleFixture({ backend: "docker" });
  // Settle the turn's own command, so only the transfer job remains.
  const settled = await getRetainedProcess(db, {
    workspaceId: fixture.workspaceId,
    sessionId: fixture.attempt.sessionId,
    processId: fixture.processId,
  });
  await settleRetainedProcess(db, {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sessionId: fixture.attempt.sessionId,
    processId: fixture.processId,
    expected: retainedProcessSettlementIdentity(settled!),
    outcome: "exited",
    exitCode: 0,
    reason: "provider_exit_banner",
    idleGraceMs: SETTINGS.sandboxIdleGraceMs,
  });
  const requestId = crypto.randomUUID();
  const holderId = `direct:${requestId}`;
  await admin`insert into sandbox_lease_holders
    (account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at)
    values (${fixture.accountId}, ${fixture.leaseId}, ${fixture.workspaceId}, 'direct',
      ${holderId}, ${fixture.attempt.sessionId}, now())`;
  await admin`update sandbox_leases set refcount = refcount + 1, liveness = 'warm'
    where id = ${fixture.leaseId}`;
  const direct = {
    requestId,
    holderId,
    initiatorSubjectId: "subject-transfer",
    sandboxGroupId: fixture.sandboxGroupId,
    expectedEpoch: EPOCH,
    expectedInstanceId: fixture.instanceId,
    routeTargetId: null,
    routeEpoch: 0,
  };
  const admission = await advanceWorkspaceGenerationForDirectRequest(db, {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sessionId: fixture.attempt.sessionId,
    ...direct,
    operation: "exec",
  });
  const jobId = crypto.randomUUID();
  await retainWorkspaceMutationProcess(db, {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sessionId: fixture.attempt.sessionId,
    processId: jobId,
    providerSessionId: 9,
    admissionId: admission.id,
    admittedWorkspaceGeneration: admission.workspaceGeneration,
    operation: "exec",
    owner: { kind: "direct", ...direct },
  });
  await admin`update sandbox_retained_processes set
    last_reconcile_outcome = 'provider_running', reconcile_attempts = 3
    where id = ${jobId}`;
  // The request that started the job ends; the job keeps running.
  await releaseLeaseHolder(db, {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sandboxGroupId: fixture.sandboxGroupId,
    kind: "direct",
    holderId,
    idleGraceMs: SETTINGS.sandboxIdleGraceMs,
  });
  return { ...fixture, jobId };
}

/** One poll of the job: a direct request that holds the box while it reads. */
async function pollTransferJob(fixture: Awaited<ReturnType<typeof directTransferJobFixture>>) {
  const holderId = `direct:${crypto.randomUUID()}`;
  await admin`insert into sandbox_lease_holders
    (account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at)
    values (${fixture.accountId}, ${fixture.leaseId}, ${fixture.workspaceId}, 'direct',
      ${holderId}, ${fixture.attempt.sessionId}, now())`;
  await admin`update sandbox_leases set refcount = refcount + 1 where id = ${fixture.leaseId}`;
  await releaseLeaseHolder(db, {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sandboxGroupId: fixture.sandboxGroupId,
    kind: "direct",
    holderId,
    idleGraceMs: SETTINGS.sandboxIdleGraceMs,
  });
}

/** Move every durable idleness fact of the fixture's group back in time. */
async function idleFor(fixture: Fixture, minutes: number) {
  const ago = `${minutes} minutes`;
  await admin`update session_turns set finished_at = now() - ${ago}::interval
    where workspace_id = ${fixture.workspaceId} and finished_at is not null`;
  await admin`update session_turn_attempts set closed_at = now() - ${ago}::interval,
    updated_at = now() - ${ago}::interval,
    quiesced_at = case when quiesced_at is null then null else now() - ${ago}::interval end
    where workspace_id = ${fixture.workspaceId} and state = 'closed'`;
  await admin`update sandbox_workspace_mutation_admissions
    set admitted_at = now() - ${ago}::interval,
      settled_at = case when settled_at is null then null else now() - ${ago}::interval end
    where lease_id = ${fixture.leaseId} and not exists (
      select 1 from sandbox_retained_processes supervised
      where supervised.parent_admission_id = sandbox_workspace_mutation_admissions.id
        and supervised.provider_command ? 'supervision')`;
  await admin`update sandbox_leases set holders_changed_at = now() - ${ago}::interval
    where id = ${fixture.leaseId}`;
}

/** The command printed output, captured durably this many minutes ago. */
async function commandOutput(fixture: Fixture, minutesAgo: number) {
  const events = await appendSessionCommandOutput(db, {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sessionId: fixture.attempt.sessionId,
    commandId: fixture.processId,
    chunkId: crypto.randomUUID(),
    stream: "stdout",
    chunk: "building module 42 of 90\n",
  });
  expect(events.length).toBeGreaterThan(0);
  await admin`update session_events set created_at = now() - ${`${minutesAgo} minutes`}::interval,
      occurred_at = now() - ${`${minutesAgo} minutes`}::interval
    where id in ${admin(events.map((event) => event.id))}`;
}

async function listedForContainment(fixture: Fixture) {
  const rows = await admin<{ sandbox_group_id: string }[]>`select sandbox_group_id
    from opengeni_private.list_command_containment_candidates(100, ${WINDOW_MS}::bigint)`;
  return rows.some((row) => row.sandbox_group_id === fixture.sandboxGroupId);
}

function scope(fixture: Fixture) {
  return {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sandboxGroupId: fixture.sandboxGroupId,
    idleCommandContainmentMs: WINDOW_MS,
  };
}

async function commandTerminalRecord(fixture: Fixture) {
  const [command] = await admin<
    { state: string; exit_code: number | null; settlement_reason: string | null }[]
  >`select state, exit_code, settlement_reason from session_background_commands
    where id = ${fixture.processId}`;
  const finished = await admin<{ payload: Record<string, unknown> }[]>`
    select payload from session_events where session_id = ${fixture.attempt.sessionId}
      and type = 'session.command.finished'`;
  const updates = await admin<
    { summary: string; classification: string; payload: Record<string, unknown> }[]
  >`select summary, classification, payload from session_system_updates
    where session_id = ${fixture.attempt.sessionId} and kind = 'background_command_result'`;
  const pending = await admin<{ payload: Record<string, unknown> }[]>`
    select payload from session_events where session_id = ${fixture.attempt.sessionId}
      and type = 'system.update.pending'`;
  return { command, finished, updates, pending };
}

async function drain(
  fixture: Fixture,
  observability?: Observability,
  settings: Settings = SETTINGS,
) {
  const spy = terminateSpy();
  const activities = createSandboxLeaseActivities(services(observability, settings), {
    terminateBox: spy.fn,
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
  return { result, persisted: spy.persisted };
}

async function recoveryFixture(adopted = false) {
  const fixture = await idleFixture({ outcome: "provider_error" });
  if (!adopted) await admin`delete from session_background_commands where id=${fixture.processId}`;
  await admin`update session_turn_attempts set quiesced_at=null,
    outcome='interrupted_recoverable' where id=${fixture.attempt.attemptId}`;
  const [dispatch] = await admin`select temporal_workflow_id, temporal_workflow_run_id,
    temporal_activity_id from session_turn_attempts where id=${fixture.attempt.attemptId}`;
  const settledOwner = {
    sessionId: fixture.attempt.sessionId,
    attemptId: fixture.attempt.attemptId,
    temporalWorkflowId: dispatch!.temporal_workflow_id as string,
    temporalWorkflowRunId: dispatch!.temporal_workflow_run_id as string,
    temporalActivityId: dispatch!.temporal_activity_id as string,
  };
  return { ...fixture, settledOwner };
}

describe("idle command containment", () => {
  test("settled recovery contains only its own legacy writers before opening admission", async () => {
    const fixture = await idleFixture({ outcome: "provider_error" });
    // This command has no independently adopted background lifetime.
    await admin`delete from session_background_commands where id=${fixture.processId}`;
    await admin`update session_turn_attempts set quiesced_at=null,
      outcome='interrupted_recoverable' where id=${fixture.attempt.attemptId}`;
    await admin`insert into session_events (account_id, workspace_id, session_id, turn_id,
      turn_attempt_id, sequence, type, payload)
      select attempt.account_id, attempt.workspace_id, attempt.session_id, attempt.turn_id,
        attempt.id, cursor.last_sequence+1,
        'turn.recovery.requested', '{}'::jsonb
      from session_turn_attempts attempt
      join session_event_cursors cursor on cursor.session_id=attempt.session_id
      where attempt.id=${fixture.attempt.attemptId}`;
    const [dispatch] = await admin`select temporal_workflow_id, temporal_workflow_run_id,
      temporal_activity_id from session_turn_attempts where id=${fixture.attempt.attemptId}`;
    const reconcile = (activitySettled: boolean, runId = dispatch!.temporal_workflow_run_id) =>
      reconcileSessionAttemptQuiescence(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.attempt.sessionId,
        attemptId: fixture.attempt.attemptId,
        temporalWorkflowId: dispatch!.temporal_workflow_id,
        temporalWorkflowRunId: runId,
        temporalActivityId: dispatch!.temporal_activity_id,
        activitySettled,
      });
    expect((await reconcile(false)).action).toBe("pending");
    expect(
      (await readLease(db, fixture.workspaceId, fixture.sandboxGroupId))
        ?.unobservableCommandDrainIds,
    ).toBeNull();
    expect((await reconcile(true, crypto.randomUUID())).action).toBe("stale");
    expect((await reconcile(true)).action).toBe("pending");
    expect(await peekSessionWork(db, fixture.workspaceId, fixture.attempt.sessionId)).toMatchObject(
      { kind: "cancellation-wait" },
    );
    const [enrollment] =
      await admin`select command_containment_reason from sandbox_leases where id=${fixture.leaseId}`;
    expect(enrollment?.command_containment_reason).toBe("quiescence_containment");
    expect(
      (
        await getRetainedProcess(db, {
          ...fixture,
          sessionId: fixture.attempt.sessionId,
          processId: fixture.processId,
        })
      )?.state,
    ).toBe("active");
    // A failed capture/termination never opens admission. The existing drain
    // harness captures before returning physical provider termination.
    expect((await drain(fixture)).result.status).toBe("terminated");
    expect(
      (
        await getRetainedProcess(db, {
          ...fixture,
          sessionId: fixture.attempt.sessionId,
          processId: fixture.processId,
        })
      )?.state,
    ).toBe("lost");
    const [wake] = await admin`select temporal_workflow_id, reason, wake_revision,
      delivered_revision from session_workflow_wake_outbox
      where session_id=${fixture.attempt.sessionId}`;
    expect(wake?.temporal_workflow_id).toBe(dispatch!.temporal_workflow_id);
    expect(wake?.reason).toBe("attempt_writer_provider_settled");
    expect(Number(wake?.wake_revision)).toBeGreaterThan(Number(wake?.delivered_revision));
    // Only the durable wake's next exact activity reconciliation opens admission.
    expect((await reconcile(true)).action).toBe("quiesced");
  }, 60_000);

  test("recovery enrollment refuses independent lifetimes and unsettled group work", async () => {
    const fixture = await recoveryFixture(true);
    const enroll = () =>
      enrollRetainedCommandContainment(db, {
        ...scope(fixture),
        settledOwner: fixture.settledOwner,
      });
    expect(await enroll()).toBeNull(); // adopted background command
    await admin`delete from session_background_commands where id=${fixture.processId}`;
    const viewer = `viewer-${crypto.randomUUID()}`;
    await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      ...scope(fixture),
      kind: "viewer",
      holderId: viewer,
      backend: "modal",
      leaseTtlMs: 90000,
    });
    expect(await enroll()).toBeNull();
    await releaseLeaseHolder(db, {
      ...scope(fixture),
      kind: "viewer",
      holderId: viewer,
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    const sibling = await startAttempt(fixture, fixture.sandboxGroupId);
    expect(await enroll()).toBeNull(); // a live attempt, even without a holder
    await insertTurnHolder(fixture, sibling);
    const admission = await advanceWorkspaceGeneration(db, {
      ...fixture,
      ...sibling,
      expectedEpoch: EPOCH,
      expectedInstanceId: fixture.instanceId,
      operation: "apply_patch",
      routeKind: "home",
      routeTargetId: null,
      routeEpoch: 0,
    });
    await releaseLeaseHolder(db, {
      ...scope(fixture),
      kind: "turn",
      holderId: sibling.holderId,
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
      workspaceWritersQuiesced: true,
    });
    await finishTurn(sibling);
    // The finished turn's closing write already settled or marked its own
    // requests; reopening one here is only valid as a marked leftover.
    await admin`update sandbox_workspace_mutation_admissions set provider_outcome=null,
      settled_at=null, orphaned_at=coalesce(orphaned_at, now()) where id=${admission.id}`;
    expect(await enroll()).toBeNull(); // a separate unsettled admission
    await admin`update sandbox_workspace_mutation_admissions set provider_outcome='resolved',
      settled_at=now() where id=${admission.id}`;
    const [receipt] = await admin`insert into session_command_receipts (
      account_id, workspace_id, actor_type, actor_subject_id, action, target_session_id,
      target_turn_id, operation_key, canonical_request_hash) values (
      ${fixture.accountId}, ${fixture.workspaceId}, 'human', 'recovery-fixture',
      'session.queue.steer', ${fixture.attempt.sessionId}, ${fixture.attempt.turnId},
      ${crypto.randomUUID()}, 'recovery-fixture') returning id`;
    const [interruption] = await admin`insert into session_attempt_interruptions (
      account_id, workspace_id, session_id, operation_id, attempt_id, kind, control_revision, state)
      values (${fixture.accountId}, ${fixture.workspaceId}, ${fixture.attempt.sessionId},
        ${receipt!.id}, ${fixture.attempt.attemptId}, 'steer', 1, 'pending') returning id`;
    expect(await enroll()).toBeNull();
    await admin`update session_attempt_interruptions set state='settled', settled_at=now()
      where id=${interruption!.id}`;
    expect((await enroll())?.mode).toBe("quiescence");
  }, 60000);

  test("failed capture or provider termination leaves recovery fenced", async () => {
    for (const captured of [false, true]) {
      const fixture = await recoveryFixture();
      expect(
        (
          await enrollRetainedCommandContainment(db, {
            ...scope(fixture),
            settledOwner: fixture.settledOwner,
          })
        )?.mode,
      ).toBe("quiescence");
      const activities = createSandboxLeaseActivities(services(), {
        terminateBox: async (_settings, _lease, _observability, persistArchive) => {
          if (captured) {
            const archive = Buffer.from("RECOVERY_CHECKPOINT").toString("base64");
            expect((await persistArchive(archive, archiveDescriptor(archive))).wrote).toBe(true);
          }
          return false;
        },
      });
      const result = await activities.drainSandboxLease({
        target: {
          workspaceId: fixture.workspaceId,
          sandboxGroupId: fixture.sandboxGroupId,
          instanceId: fixture.instanceId,
          leaseEpoch: EPOCH,
        },
        timeoutClass: "fast",
        snapshotTimeoutMs: 60000,
        captureTimeoutMs: 120000,
        operationId: crypto.randomUUID(),
      });
      expect(result.status).not.toBe("terminated");
      expect(
        (
          await getRetainedProcess(db, {
            ...fixture,
            sessionId: fixture.attempt.sessionId,
            processId: fixture.processId,
          })
        )?.state,
      ).toBe("active");
      expect(
        (
          await reconcileSessionAttemptQuiescence(db, {
            ...scope(fixture),
            ...fixture.settledOwner,
            activitySettled: true,
          })
        ).action,
      ).toBe("pending");
      const [wake] = await admin`select reason from session_workflow_wake_outbox
        where session_id=${fixture.attempt.sessionId}`;
      expect(wake?.reason).not.toBe("attempt_writer_provider_settled");
    }
  }, 60000);
  async function recoveringFixture(parent = false) {
    const fixture = await idleFixture({ parent });
    await admin`update session_turn_attempts set outcome = 'lease_lost_recoverable',
      quiesced_at = null where id = ${fixture.attempt.attemptId}`;
    await admin`update session_turns set status = 'recovering', finished_at = null
      where id = ${fixture.attempt.turnId}`;
    await admin`update sessions set status = 'recovering', active_turn_id = ${fixture.attempt.turnId}
      where id = ${fixture.attempt.sessionId}`;
    await idleFor(fixture, 31);
    return fixture;
  }

  async function pauseRecovery(fixture: Fixture, kind: "session" | "ancestor" | "workspace") {
    if (kind === "workspace") {
      await admin`update workspace_inference_controls set workspace_state = 'paused',
        workspace_pause_revision = 10, revision = 10 where workspace_id = ${fixture.workspaceId}`;
    } else {
      let sessionId = fixture.attempt.sessionId;
      if (kind === "ancestor") {
        sessionId = fixture.parent!.sessionId;
      }
      await admin`update sessions set direct_control_state = 'paused',
        direct_pause_revision = 10, control_version = 10 where id = ${sessionId}`;
    }
  }

  for (const kind of ["session", "ancestor", "workspace"] as const) {
    test(`idle ${kind}-paused recovery saves files and releases the box without resuming work`, async () => {
      const fixture = await recoveringFixture(kind === "ancestor");
      await pauseRecovery(fixture, kind);
      const [before] = await admin<{ direct_control_state: string; active_turn_id: string }[]>`
        select direct_control_state, active_turn_id from sessions where id = ${fixture.attempt.sessionId}`;
      const activities = createSandboxLeaseActivities(services());
      const target = (await activities.prepareSandboxLeaseSweep()).drainable.find(
        (row) => row.sandboxGroupId === fixture.sandboxGroupId,
      );
      expect(target).toBeDefined();
      // Existing capture-before-stop and real command settlement, not a ledger clear.
      const stopped = await drain(fixture);
      expect(stopped.result.status).toBe("terminated");
      expect(stopped.persisted).toEqual([true]);
      const lease = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
      expect(lease?.liveness).toBe("cold");
      expect(lease?.recovery.archive.status).toBe("available");
      expect((await commandTerminalRecord(fixture)).command).toMatchObject({
        state: "lost",
        exit_code: null,
        settlement_reason: "idle_containment",
      });
      const [after] = await admin<{ direct_control_state: string; active_turn_id: string }[]>`
        select direct_control_state, active_turn_id from sessions where id = ${fixture.attempt.sessionId}`;
      expect(after).toEqual(before);
      const [turn] = await admin<
        { status: string }[]
      >`select status from session_turns where id = ${fixture.attempt.turnId}`;
      expect(turn?.status).toBe("recovering");
    }, 180_000);
  }

  test("unpaused recovery and explicit resume overrides keep their box", async () => {
    for (const kind of [null, "ancestor", "workspace"] as const) {
      const fixture = await recoveringFixture(kind === "ancestor");
      if (kind) {
        await pauseRecovery(fixture, kind);
        await admin`update sessions set subtree_run_override_revision = 11, control_version = 11
          where id = ${fixture.attempt.sessionId}`;
      }
      const activities = createSandboxLeaseActivities(services());
      expect((await activities.prepareSandboxLeaseSweep()).drainable).not.toContainEqual(
        expect.objectContaining({ sandboxGroupId: fixture.sandboxGroupId }),
      );
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
    }
  }, 180_000);

  test("an abandoned API-direct transfer job keeps its box past the holder TTL and is contained only after the idle window", async () => {
    const fixture = await directTransferJobFixture();
    // Every request holder is long stale; the job's process holder is not
    // reaped and keeps the box warm.
    await admin`update sandbox_lease_holders set last_heartbeat_at = now() - interval '10 minutes'
      where lease_id = ${fixture.leaseId}`;
    const drainable = await reapStaleLeaseHoldersGlobal(db, {
      viewerHolderTtlMs: SETTINGS.sandboxViewerHolderTtlMs,
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    expect(drainable).not.toContainEqual(
      expect.objectContaining({ sandboxGroupId: fixture.sandboxGroupId }),
    );
    const [held] = await admin<{ liveness: string; holders: number }[]>`
      select lease.liveness, (select count(*)::int from sandbox_lease_holders holder
        where holder.lease_id = lease.id and holder.kind = 'process') as holders
      from sandbox_leases lease where lease.id = ${fixture.leaseId}`;
    expect(held).toEqual({ liveness: "warm", holders: 1 });

    // Recently used: not contained.
    expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
    // Idle for the window, but a poll just now counts as use.
    await idleFor(fixture, 31);
    await pollTransferJob(fixture);
    expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
    // Nobody uses the session for the whole window: the existing idle
    // containment stops the abandoned job's box, with no other bound.
    await idleFor(fixture, 31);
    const enrolled = await enrollRetainedCommandContainment(db, scope(fixture));
    expect(enrolled?.mode).toBe("idle");
    // The drain it enrolled is the transfer job's, the only active command.
    expect(
      (await readLease(db, fixture.workspaceId, fixture.sandboxGroupId))
        ?.unobservableCommandDrainIds,
    ).toEqual([fixture.jobId]);
  }, 180_000);

  test("paused recovery still keeps active attempts and recent activity", async () => {
    const fixture = await recoveringFixture();
    await pauseRecovery(fixture, "session");
    await admin`update session_turn_attempts set state = 'running', outcome = null,
      closed_at = null where id = ${fixture.attempt.attemptId}`;
    expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
    await admin`update session_turn_attempts set state = 'closed', outcome = 'lease_lost_recoverable',
      closed_at = now() where id = ${fixture.attempt.attemptId}`;
    expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
    await idleFor(fixture, 31);
    expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
  }, 180_000);

  for (const [label, outcome, reconcileAttempts] of [
    ["a healthy provider_running", "provider_running", 3],
    ["a repeatedly provider_error (no stop intent)", "provider_error", 9],
    ["an unavailable exact observation", "process_observation_unavailable", 3],
    ["a quarantined unavailable observation", "quarantined_process_observation_unavailable", 9],
  ] as const) {
    test(`${label} command in an idle singleton group is contained after the window`, async () => {
      const fixture = await idleFixture({ outcome, reconcileAttempts });
      const observability = createObservability(SETTINGS, { component: "worker-test" });
      const activities = createSandboxLeaseActivities(services(observability));
      const sweep = async () =>
        (await activities.prepareSandboxLeaseSweep()).drainable.find(
          (row) => row.sandboxGroupId === fixture.sandboxGroupId,
        );

      // Idle, but not yet for the whole window: nothing changes.
      await idleFor(fixture, 29);
      expect(await sweep()).toBeUndefined();
      expect((await readLease(db, fixture.workspaceId, fixture.sandboxGroupId))?.liveness).toBe(
        "warm",
      );
      expect(
        await enrollRetainedCommandContainment(db, {
          ...scope(fixture),
          idleCommandContainmentMs: WINDOW_MS,
        }),
      ).toBeNull();

      await idleFor(fixture, 31);
      const target = await sweep();
      expect(target).toEqual({
        workspaceId: fixture.workspaceId,
        sandboxGroupId: fixture.sandboxGroupId,
        instanceId: fixture.instanceId,
        leaseEpoch: EPOCH,
      });
      const enrolled = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
      expect(enrolled?.liveness).toBe("draining");
      expect(enrolled?.unobservableCommandDrainIds).toEqual([fixture.processId]);
      // Enrollment is intent, not proof: the command, holder and parent stay.
      expect(
        (
          await getRetainedProcess(db, {
            ...fixture,
            sessionId: fixture.attempt.sessionId,
            processId: fixture.processId,
          })
        )?.state,
      ).toBe("active");

      const { result, persisted } = await drain(fixture, observability);
      expect(result.status).toBe("terminated");
      expect(persisted).toEqual([true]);

      const lease = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
      expect(lease?.liveness).toBe("cold");
      expect(lease?.leaseEpoch).toBe(EPOCH + 1);
      // The capture excluded exactly the enrolled writer and still covered the
      // current generation: the archive is the final, complete state.
      expect(lease?.archiveGeneration).toBe(fixture.admission.workspaceGeneration);
      expect(lease?.workspaceGeneration).toBe(fixture.admission.workspaceGeneration);
      expect(lease?.recovery.archive.status).toBe("available");
      expect(lease?.recovery.restore.status).toBe("pending");

      const [process] = await admin<
        { state: string; exit_code: number | null; settlement_reason: string }[]
      >`select state, exit_code, settlement_reason from sandbox_retained_processes
        where id = ${fixture.processId}`;
      expect(process).toEqual({
        state: "lost",
        exit_code: null,
        settlement_reason: "idle_containment",
      });
      const [parent] = await admin<{ provider_outcome: string; settled: boolean }[]>`
        select provider_outcome, settled_at is not null as settled
        from sandbox_workspace_mutation_admissions where id = ${fixture.admission.id}`;
      expect(parent).toEqual({ provider_outcome: "rejected", settled: true });
      const [holders] = await admin<{ n: number }[]>`select count(*)::int as n
        from sandbox_lease_holders where lease_id = ${fixture.leaseId}`;
      expect(holders?.n).toBe(0);

      const record = await commandTerminalRecord(fixture);
      expect(record.command).toEqual({
        state: "lost",
        exit_code: null,
        settlement_reason: "idle_containment",
      });
      expect(record.finished).toHaveLength(1);
      expect(record.finished[0]?.payload).toMatchObject({
        commandId: fixture.processId,
        state: "lost",
        exitCode: null,
        reason: "idle_containment",
      });
      expect(record.updates).toHaveLength(1);
      expect(record.updates[0]).toMatchObject({
        classification: "failure",
        summary: IDLE_NOTICE,
        payload: { commandId: fixture.processId, state: "lost", reason: "idle_containment" },
      });
      expect(record.pending.map((event) => event.payload.kind)).toContain(
        "background_command_result",
      );

      const metrics = await observability.prometheusMetrics();
      expect(metrics).toMatch(
        /opengeni_sandbox_command_containment_total\{[^}]*outcome="idle_enrolled"[^}]*\} 1/,
      );
      expect(metrics).toMatch(
        /opengeni_sandbox_command_containment_total\{[^}]*outcome="contained"[^}]*\} 1/,
      );
      await observability.flush();
    }, 180_000);
  }

  for (const backend of ["docker", "local"] as const) {
    test(`a silent ${backend} background command does not keep its box warm for ever`, async () => {
      const fixture = await idleFixture({ backend });
      const observability = createObservability(SETTINGS, { component: "worker-test" });
      const activities = createSandboxLeaseActivities(services(observability));
      const sweep = async () =>
        (await activities.prepareSandboxLeaseSweep()).drainable.find(
          (row) => row.sandboxGroupId === fixture.sandboxGroupId,
        );

      await idleFor(fixture, 29);
      expect(await listedForContainment(fixture)).toBe(false);
      expect(await sweep()).toBeUndefined();

      await idleFor(fixture, 31);
      expect(await listedForContainment(fixture)).toBe(true);
      expect(await sweep()).toEqual({
        workspaceId: fixture.workspaceId,
        sandboxGroupId: fixture.sandboxGroupId,
        instanceId: fixture.instanceId,
        leaseEpoch: EPOCH,
      });
      const { result } = await drain(fixture, observability);
      expect(result.status).toBe("terminated");
      expect((await readLease(db, fixture.workspaceId, fixture.sandboxGroupId))?.liveness).toBe(
        "cold",
      );
      const record = await commandTerminalRecord(fixture);
      expect(record.command).toEqual({
        state: "lost",
        exit_code: null,
        settlement_reason: "idle_containment",
      });
      expect(record.updates[0]?.summary).toBe(IDLE_NOTICE);
      await observability.flush();
    }, 180_000);
  }

  for (const [label, environment, expectedMode] of [
    ["unset", {}, "idle"],
    ["explicit positive", { OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: "2400000" }, "idle"],
    ["explicit zero", { OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: "0" }, null],
  ] as const) {
    test(`${label} configuration reaches the real reaper without changing command outcomes`, async () => {
      const configured = getSettings(environment);
      const settings = testSettings({
        ...SETTINGS,
        sandboxIdleCommandContainmentMs: configured.sandboxIdleCommandContainmentMs,
      });
      const fixture = await idleFixture();
      await idleFor(fixture, 45);
      const activities = createSandboxLeaseActivities(services(undefined, settings));
      const target = (await activities.prepareSandboxLeaseSweep()).drainable.find(
        (row) => row.sandboxGroupId === fixture.sandboxGroupId,
      );
      expect(Boolean(target)).toBe(expectedMode !== null);
      const lease = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
      expect(lease?.liveness).toBe(expectedMode === null ? "warm" : "draining");
      expect(lease?.leaseEpoch).toBe(EPOCH);
      expect(
        (
          await getRetainedProcess(db, {
            ...fixture,
            sessionId: fixture.attempt.sessionId,
            processId: fixture.processId,
          })
        )?.state,
      ).toBe("active");
      const [parent] = await admin<{ settled: boolean }[]>`
        select settled_at is not null as settled from sandbox_workspace_mutation_admissions
        where id = ${fixture.admission.id}`;
      expect(parent?.settled).toBe(false);
      const record = await commandTerminalRecord(fixture);
      expect(record.command).toEqual({
        state: "running",
        exit_code: null,
        settlement_reason: null,
      });
      expect(record.finished).toHaveLength(0);
      expect(record.updates).toHaveLength(0);
      expect(record.pending).toHaveLength(0);
      if (expectedMode === null) {
        expect(
          await enrollRetainedCommandContainment(db, {
            ...scope(fixture),
            idleCommandContainmentMs: configured.sandboxIdleCommandContainmentMs,
          }),
        ).toBeNull();
        expect(lease?.unobservableCommandDrainIds).toBeNull();
        const [holders] = await admin<{ n: number }[]>`
          select count(*)::int as n from sandbox_lease_holders where lease_id = ${fixture.leaseId}`;
        expect(holders?.n).toBeGreaterThan(0);
      }
    }, 180_000);
  }

  test("explicit zero preserves an already enrolled drain and its checkpoint", async () => {
    const settings = testSettings({
      ...SETTINGS,
      sandboxIdleCommandContainmentMs: getSettings({
        OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: "0",
      }).sandboxIdleCommandContainmentMs,
    });
    const fixture = await idleFixture();
    await idleFor(fixture, 31);
    expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
    const activities = createSandboxLeaseActivities(services(undefined, settings));
    expect(
      (await activities.prepareSandboxLeaseSweep()).drainable.some(
        (row) => row.sandboxGroupId === fixture.sandboxGroupId,
      ),
    ).toBe(true);
    const { result, persisted } = await drain(fixture, undefined, settings);
    expect(result.status).toBe("terminated");
    expect(persisted).toEqual([true]);
    expect((await commandTerminalRecord(fixture)).command).toEqual({
      state: "lost",
      exit_code: null,
      settlement_reason: "idle_containment",
    });
  }, 180_000);

  test("no enrollment while any group member is open, viewed, writing, or supervised", async () => {
    // An open turn attempt in another session of the same group.
    {
      const fixture = await idleFixture();
      await idleFor(fixture, 31);
      const sibling = await startAttempt(fixture, fixture.sandboxGroupId);
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      await finishTurn(sibling);
      // Its close is fresh activity: the whole group must be idle again.
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      await idleFor(fixture, 31);
      expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
    }
    // A viewer holder, and its release restarting the idle clock.
    {
      const fixture = await idleFixture();
      await idleFor(fixture, 31);
      const viewerId = `viewer-${crypto.randomUUID()}`;
      const viewer = await acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sandboxGroupId: fixture.sandboxGroupId,
        kind: "viewer",
        holderId: viewerId,
        backend: "modal",
        leaseTtlMs: 90_000,
      });
      expect(viewer.role).not.toBe("fenced");
      await idleFor(fixture, 31);
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      await releaseLeaseHolder(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sandboxGroupId: fixture.sandboxGroupId,
        kind: "viewer",
        holderId: viewerId,
        idleGraceMs: SETTINGS.sandboxIdleGraceMs,
      });
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      const [stamped] = await admin<{ fresh: boolean }[]>`
        select holders_changed_at > now() - interval '1 minute' as fresh
        from sandbox_leases where id = ${fixture.leaseId}`;
      expect(stamped?.fresh).toBe(true);
    }
    // A child session in the same group with an unsettled admission.
    {
      const fixture = await idleFixture();
      const child = await startAttempt(fixture, fixture.sandboxGroupId, fixture.attempt.sessionId);
      await insertTurnHolder(fixture, child);
      const childAdmission = await advanceWorkspaceGeneration(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        ...child,
        expectedEpoch: EPOCH,
        expectedInstanceId: fixture.instanceId,
        operation: "apply_patch",
        routeKind: "home",
        routeTargetId: null,
        routeEpoch: 0,
      });
      await admin`delete from sandbox_lease_holders where lease_id = ${fixture.leaseId}
        and holder_id = ${child.holderId}`;
      await admin`update sandbox_leases set refcount = 1, turn_holders = 0
        where id = ${fixture.leaseId}`;
      await finishTurn(child);
      await idleFor(fixture, 31);
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      await admin`update sandbox_workspace_mutation_admissions set provider_outcome = 'resolved',
        settled_at = now() - interval '31 minutes' where id = ${childAdmission.id}`;
      expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
    }
    // A supervised process on the same lease keeps its own proof gate.
    {
      const fixture = await idleFixture();
      const holder = await startAttempt(fixture, fixture.sandboxGroupId);
      await insertTurnHolder(fixture, holder);
      const admission = await advanceWorkspaceGeneration(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        ...holder,
        expectedEpoch: EPOCH,
        expectedInstanceId: fixture.instanceId,
        operation: "supervised",
        routeKind: "home",
        routeTargetId: null,
        routeEpoch: 0,
      });
      const supervisedId = crypto.randomUUID();
      await createProviderCommandRetainer(retainWorkspaceMutationProcess, () => null)(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: holder.sessionId,
        processId: supervisedId,
        providerSessionId: 8,
        admissionId: admission.id,
        admittedWorkspaceGeneration: admission.workspaceGeneration,
        operation: "supervised",
        providerBinding: MODAL_PROVIDER_BINDING,
        backgroundCommand: { commandId: supervisedId, command: "supervised server" },
        owner: {
          kind: "turn",
          ...holder,
          expectedEpoch: EPOCH,
          expectedInstanceId: fixture.instanceId,
          routeKind: "home",
          routeTargetId: null,
          routeEpoch: 0,
        },
        providerCommand: {
          kind: "modal-router-v1",
          sandboxId: fixture.instanceId,
          taskId: "task",
          execId: crypto.randomUUID(),
          supervision: {
            protocol: "native-subreaper-v1",
            invocationId: crypto.randomUUID(),
            nonce: "b".repeat(64),
            controlPath: `/tmp/opengeni-supervision/${crypto.randomUUID()}.sock`,
          },
          streams: {
            stdout: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
            stderr: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
          },
        },
      });
      await admin`delete from sandbox_lease_holders where lease_id = ${fixture.leaseId}
        and kind = 'turn'`;
      await admin`update sandbox_leases set refcount = 2, turn_holders = 0
        where id = ${fixture.leaseId}`;
      await finishTurn(holder);
      await idleFor(fixture, 31);
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      const candidates = await admin<{ sandbox_group_id: string }[]>`
        select sandbox_group_id
        from opengeni_private.list_command_containment_candidates(100, ${WINDOW_MS}::bigint)`;
      expect(candidates.map((row) => row.sandbox_group_id)).not.toContain(fixture.sandboxGroupId);
    }
  }, 180_000);

  test("a holder racing enrollment either wins or is fenced", async () => {
    // An arrival already inside its lease transaction wins: enrollment waits on
    // the lease row and then sees the new holder.
    {
      const fixture = await idleFixture();
      await idleFor(fixture, 31);
      let enrollment: Promise<unknown> | null = null;
      let settled = false;
      await admin.begin(async (tx) => {
        await tx`select id from sandbox_leases where id = ${fixture.leaseId} for update`;
        enrollment = enrollRetainedCommandContainment(db, scope(fixture)).finally(() => {
          settled = true;
        });
        await Bun.sleep(300);
        expect(settled).toBe(false);
        await tx`insert into sandbox_lease_holders
          (account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at)
          values (${fixture.accountId}, ${fixture.leaseId}, ${fixture.workspaceId}, 'viewer',
            ${`viewer-${crypto.randomUUID()}`}, ${fixture.attempt.sessionId}, now())`;
        await tx`update sandbox_leases set refcount = refcount + 1, viewer_holders = 1
          where id = ${fixture.leaseId}`;
      });
      expect(await enrollment).toBeNull();
      expect((await readLease(db, fixture.workspaceId, fixture.sandboxGroupId))?.liveness).toBe(
        "warm",
      );
    }
    // Enrollment that committed first fences every later holder and writer.
    {
      const fixture = await idleFixture();
      await idleFor(fixture, 31);
      expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
      const arrival = await acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sandboxGroupId: fixture.sandboxGroupId,
        kind: "viewer",
        holderId: `viewer-${crypto.randomUUID()}`,
        backend: "modal",
        leaseTtlMs: 90_000,
      });
      expect(arrival).toMatchObject({ role: "fenced", reason: "rotation_in_progress" });
      const next = await startAttempt(fixture, fixture.sandboxGroupId);
      await expect(
        advanceWorkspaceGeneration(db, {
          accountId: fixture.accountId,
          workspaceId: fixture.workspaceId,
          ...next,
          expectedEpoch: EPOCH,
          expectedInstanceId: fixture.instanceId,
          operation: "late_write",
          routeKind: "home",
          routeTargetId: null,
          routeEpoch: 0,
        }),
      ).rejects.toBeInstanceOf(SandboxWorkspaceMutationFencedError);
      const lease = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
      expect(lease?.unobservableCommandDrainIds).toEqual([fixture.processId]);
      expect(lease?.refcount).toBe(1);
    }
    // Truly concurrent: exactly one side wins, never both.
    for (let round = 0; round < 3; round += 1) {
      const fixture = await idleFixture();
      await idleFor(fixture, 31);
      const [enrolled, arrival] = await Promise.all([
        enrollRetainedCommandContainment(db, scope(fixture)),
        acquireLease(db, {
          computePolicy: "unbounded_test_fixture",
          accountId: fixture.accountId,
          workspaceId: fixture.workspaceId,
          sandboxGroupId: fixture.sandboxGroupId,
          kind: "viewer",
          holderId: `viewer-${crypto.randomUUID()}`,
          backend: "modal",
          leaseTtlMs: 90_000,
        }),
      ]);
      if (enrolled) expect(arrival.role).toBe("fenced");
      else expect(arrival.role).not.toBe("fenced");
    }
  }, 180_000);

  test("an exit observed before the window settles normally without containment", async () => {
    const fixture = await idleFixture();
    await idleFor(fixture, 10);
    expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
    const processScope = {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.attempt.sessionId,
      processId: fixture.processId,
    };
    const process = await getRetainedProcess(db, processScope);
    const settled = await settleRetainedProcess(db, {
      ...processScope,
      expected: retainedProcessSettlementIdentity(process!),
      outcome: "exited",
      exitCode: 0,
      reason: "provider_exit_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    expect(settled.settled).toBe(true);
    const record = await commandTerminalRecord(fixture);
    expect(record.command).toEqual({
      state: "exited",
      exit_code: 0,
      settlement_reason: "provider_exit_banner",
    });
    expect(record.updates).toEqual([
      expect.objectContaining({
        classification: "success",
        summary: "bun run dev --port 3000: completed successfully.",
      }),
    ]);
    // Nothing left to contain: the ordinary zero-holder idle drain owns the box.
    const lease = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
    expect(lease?.liveness).toBe("draining");
    expect(lease?.unobservableCommandDrainIds ?? null).toBeNull();
    await idleFor(fixture, 31);
    expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
  }, 180_000);

  for (const disabled of [false, true]) {
    test(`provider-deadline rotation keeps its two-minute grace and says why it stopped${disabled ? " with idle containment disabled" : ""}`, async () => {
      const settings = disabled
        ? testSettings({
            ...SETTINGS,
            sandboxIdleCommandContainmentMs: getSettings({
              OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: "0",
            }).sandboxIdleCommandContainmentMs,
          })
        : SETTINGS;
      const containmentScope = (fixture: Fixture) => ({
        ...scope(fixture),
        idleCommandContainmentMs: settings.sandboxIdleCommandContainmentMs,
      });
      const activities = createSandboxLeaseActivities(services(undefined, settings));
      const fixture = await idleFixture();
      await admin`update sandbox_leases set rotation_requested_at = now() - interval '3 minutes',
      rotation_reason = 'provider_deadline', provider_created_at = now() - interval '23 hours',
      provider_deadline_at = now() + interval '57 minutes' where id = ${fixture.leaseId}`;
      await admin`update sandbox_retained_processes set reconcile_attempts = 1,
      started_at = now() - interval '3 minutes',
      cancellation_requested_at = now() - interval '3 minutes', cancellation_reason = 'provider_deadline',
      deadline_cancellation_requested_at = now() - interval '1 minute'
      where id = ${fixture.processId}`;
      await admin`update session_turn_attempts set closed_at = now() - interval '3 minutes',
      quiesced_at = now() - interval '3 minutes' where id = ${fixture.attempt.attemptId}`;
      // Far inside the idle window, and still inside the command stop grace.
      expect(await enrollRetainedCommandContainment(db, containmentScope(fixture))).toBeNull();
      expect(
        (await activities.prepareSandboxLeaseSweep()).drainable.some(
          (row) => row.sandboxGroupId === fixture.sandboxGroupId,
        ),
      ).toBe(false);
      await admin`update sandbox_retained_processes set
      deadline_cancellation_requested_at = now() - interval '3 minutes'
      where id = ${fixture.processId}`;
      expect(
        (await activities.prepareSandboxLeaseSweep()).drainable.some(
          (row) => row.sandboxGroupId === fixture.sandboxGroupId,
        ),
      ).toBe(true);
      expect((await enrollRetainedCommandContainment(db, containmentScope(fixture)))?.mode).toBe(
        "resumed",
      );
      const { result, persisted } = await drain(fixture, undefined, settings);
      expect(result.status).toBe("terminated");
      expect(persisted).toEqual([true]);
      const record = await commandTerminalRecord(fixture);
      expect(record.command?.settlement_reason).toBe("provider_deadline_containment");
      expect(record.finished).toHaveLength(1);
      expect(record.updates[0]?.summary).toBe(
        "`bun run dev --port 3000` was stopped because the sandbox reached its maximum lifetime; " +
          "the workspace was saved. Restart it if you still need it.",
      );
    }, 180_000);
  }

  test("an enrolled box lost before capture settles honestly as provider loss", async () => {
    const fixture = await idleFixture();
    await idleFor(fixture, 31);
    expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
    const confirmed = await confirmDrainCold(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sandboxGroupId: fixture.sandboxGroupId,
      expectedEpoch: EPOCH,
      providerMissingBeforeCapture: true,
      idleCommandContainmentMs: WINDOW_MS,
    });
    expect(confirmed.wentCold).toBe(true);
    expect(confirmed.backgroundCommandEvents?.map((event) => event.type)).toContain(
      "session.command.finished",
    );
    const record = await commandTerminalRecord(fixture);
    expect(record.command).toEqual({
      state: "lost",
      exit_code: null,
      settlement_reason: "provider_instance_lost",
    });
    expect(record.finished).toHaveLength(1);
    // No capture happened, so the notice must not claim a saved workspace.
    expect(record.updates[0]?.summary).toBe(
      "`bun run dev --port 3000` is no longer running because its sandbox was shut down or lost; whether it finished is unknown. Check its effects before running it again.",
    );
  }, 180_000);

  // Production regression (OpenGeniSandboxDrainExpiredLong): the chat was
  // archived while its command ran. Its database refuses agent input
  // (SESSION_ARCHIVED_READ_ONLY), which failed every drain and settlement.
  test("an archived chat's command settles as audit only and its box goes cold", async () => {
    const fixture = await idleFixture();
    await idleFor(fixture, 31);
    expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
    await admin`update sessions set content_archive_state = 'archived',
      content_archive_started_at = now(), content_archived_at = now(),
      content_archive = '{"sha256": "test"}'::jsonb
      where workspace_id = ${fixture.workspaceId} and id = ${fixture.attempt.sessionId}`;
    const confirmed = await confirmDrainCold(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sandboxGroupId: fixture.sandboxGroupId,
      expectedEpoch: EPOCH,
      providerMissingBeforeCapture: true,
      idleCommandContainmentMs: WINDOW_MS,
    });
    expect(confirmed.wentCold).toBe(true);
    expect(confirmed.backgroundCommandWakes ?? []).toEqual([]);
    const record = await commandTerminalRecord(fixture);
    expect(record.command).toMatchObject({ state: "lost" });
    expect(record.finished).toHaveLength(1);
    expect(record.updates).toEqual([]);
    expect(record.pending).toEqual([]);
  }, 180_000);

  // Production regression (OpenGeniSandboxDrainExpiredLong): a drain
  // published the checkpoint and stamped its stop cutoff, but the box was
  // not confirmed stopped; by the next tick it was gone. Every later tick
  // got NotFound and threw before the cold commit, leaving the lease
  // draining with its contained commands' holders forever.
  test("a contained drain whose box vanished after its save commits cold on the next tick", async () => {
    const fixture = await idleFixture({ outcome: "settlement_failed", reconcileAttempts: 300 });
    await idleFor(fixture, 31);
    expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
    // Metered up to ten minutes ago.
    await admin`update sandbox_leases set last_meter_at = now() - interval '10 minutes'
      where id = ${fixture.leaseId}`;
    const [{ meteredUntil }] = await admin<{ meteredUntil: Date }[]>`
      select last_meter_at as "meteredUntil" from sandbox_leases where id = ${fixture.leaseId}`;
    const target = {
      workspaceId: fixture.workspaceId,
      sandboxGroupId: fixture.sandboxGroupId,
      instanceId: fixture.instanceId,
      leaseEpoch: EPOCH,
    };
    const drainInput = {
      target,
      timeoutClass: "fast" as const,
      snapshotTimeoutMs: 60_000,
      captureTimeoutMs: 120_000,
    };
    // First attempt: the save publishes and the cutoff is stamped, then the
    // provider stop is not confirmed.
    const unconfirmedStop: TerminateBoxFn = async (...args) => {
      const archive = Buffer.from("SAVED_BEFORE_BOX_VANISHED").toString("base64");
      expect((await args[3](archive, archiveDescriptor(archive))).wrote).toBe(true);
      await args[10]?.();
      return false;
    };
    const first = await createSandboxLeaseActivities(services(), {
      terminateBox: unconfirmedStop,
    }).drainSandboxLease({ ...drainInput, operationId: crypto.randomUUID() });
    expect(first.status).not.toBe("terminated");
    const stuck = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
    expect(stuck?.liveness).toBe("draining");
    expect(stuck?.refcount).toBe(1);
    const [{ stopChargeAt }] = await admin<{ stopChargeAt: string | null }[]>`
      select resume_state #>> '{opengeniWarmBilling,stopChargeAt}' as "stopChargeAt"
      from sandbox_leases where id = ${fixture.leaseId}`;
    expect(stopChargeAt).not.toBeNull();

    // Next tick: the real provider seam, whose box is gone.
    const goneClient = {
      backendId: "modal",
      async deserializeSessionState(state: Record<string, unknown>) {
        return { ...state };
      },
      async resume(): Promise<never> {
        throw Object.assign(new Error(`Sandbox ${fixture.instanceId} was not found`), {
          status: 404,
          code: "NOT_FOUND",
        });
      },
      async resumeExact(): Promise<never> {
        return await this.resume();
      },
    };
    const second = await createSandboxLeaseActivities(services(), {
      createClientForBackend: (() => goneClient) as never,
    }).drainSandboxLease({ ...drainInput, operationId: crypto.randomUUID() });
    expect(second.status).toBe("terminated");
    // The earlier attempt's recorded stop cutoff bounds the final charge,
    // exactly as for a box the drain stopped itself.
    const warm = await admin<{ event_type: string; quantity: string }[]>`
      select event_type, quantity::text as quantity from usage_events
      where workspace_id = ${fixture.workspaceId}
        and source_resource_id = ${`${fixture.sandboxGroupId}:${EPOCH}`}
        and event_type in ('sandbox.warm_seconds', 'sandbox.warm_cost')`;
    expect(warm.map((event) => event.event_type)).toEqual(["sandbox.warm_seconds"]);
    expect(Number(warm[0]!.quantity)).toBe(
      Math.floor((Date.parse(stopChargeAt!) - meteredUntil.getTime()) / 1000),
    );

    const lease = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
    expect(lease?.liveness).toBe("cold");
    expect(lease?.refcount).toBe(0);
    expect(lease?.leaseEpoch).toBe(EPOCH + 1);
    expect(lease?.recovery.archive.status).toBe("available");
    expect(lease?.recovery.provider.status).not.toBe("missing");
    const record = await commandTerminalRecord(fixture);
    expect(record.command).toEqual({
      state: "lost",
      exit_code: null,
      settlement_reason: "idle_containment",
    });
    expect(record.finished).toHaveLength(1);
    const [holders] = await admin<{ n: number }[]>`select count(*)::int as n
      from sandbox_lease_holders where lease_id = ${fixture.leaseId}`;
    expect(holders?.n).toBe(0);
  }, 180_000);

  test("an idle-containment notice never leads a batch ahead of a real command result", async () => {
    // Under a held wait a real command result may start a turn, but the older
    // passive notice must not take its place: the planner closes a batch on
    // causal grouping, so whichever update leads decides the turn.
    const fixture = await idleFixture();
    await admin`update sessions set input_wait_turn_id = ${fixture.attempt.turnId},
      input_wait_until = now() + interval '6 hours', input_wait_reason = 'waiting for your answer',
      input_wait_set_at = now() where id = ${fixture.attempt.sessionId}`;
    const insertResult = async (state: "lost" | "exited", reason: string, age: string) => {
      const commandId = crypto.randomUUID();
      const [row] = await admin<{ id: string }[]>`insert into session_system_updates (
          account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, payload,
          created_at
        ) values (${fixture.accountId}, ${fixture.workspaceId}, ${fixture.attempt.sessionId},
          'background_command_result', ${commandId}, ${`containment-${crypto.randomUUID()}`},
          ${`command ${state}`}, ${admin.json({
            type: "background_command_result",
            commandId,
            state,
            exitCode: state === "exited" ? 0 : null,
            reason,
            outputLocator: { eventType: "sandbox.command.output.delta", commandId },
          })}, now() - ${age}::interval) returning id`;
      return row!.id;
    };
    const notice = await insertResult("lost", "idle_containment", "10 minutes");
    const real = await insertResult("exited", "exited", "1 minute");
    const claim = await claimSessionWorkForAttempt(db, fixture.workspaceId, {
      sessionId: fixture.attempt.sessionId,
      workflowId: `session-${fixture.attempt.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `containment-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("claimed");
    const turnId = claim.action === "claimed" ? claim.turn.id : null;
    const rows = await admin<{ id: string; state: string; delivered_turn_id: string | null }[]>`
      select id, state, delivered_turn_id from session_system_updates
      where id in (${notice}, ${real})`;
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(real)).toMatchObject({ state: "delivered", delivered_turn_id: turnId });
    // Ungrouped here (neither carries causal lineage), so the notice waits.
    expect(byId.get(notice)).toMatchObject({ state: "pending", delivered_turn_id: null });
  }, 180_000);

  test("a held input wait or a pending human request does not keep a silent command's box", async () => {
    // The agent asked a person and registered wait_for_input while its dev
    // server sat silent. Only the person or the wait's timeout can wake the
    // session, and neither needs the machine: the box is saved and stopped
    // after the ordinary idle window and resumes on demand.
    {
      const fixture = await idleFixture();
      await admin`update sessions set input_wait_turn_id = ${fixture.attempt.turnId},
        input_wait_until = now() + interval '6 hours', input_wait_reason = 'waiting for your answer',
        input_wait_set_at = now() - interval '45 minutes' where id = ${fixture.attempt.sessionId}`;
      // Inside the window the wait's start (its turn finish) still holds.
      await idleFor(fixture, 29);
      expect(await listedForContainment(fixture)).toBe(false);
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      await idleFor(fixture, 45);
      expect(await listedForContainment(fixture)).toBe(true);
      expect(
        (
          await reapStaleLeaseHoldersGlobal(db, {
            viewerHolderTtlMs: 90_000,
            idleGraceMs: SETTINGS.sandboxIdleGraceMs,
            idleCommandContainmentMs: WINDOW_MS,
          })
        ).some((row) => row.sandboxGroupId === fixture.sandboxGroupId),
      ).toBe(true);
      const lease = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
      expect(lease).toMatchObject({
        liveness: "draining",
        unobservableCommandDrainIds: [fixture.processId],
      });
      await admin`delete from session_workflow_wake_outbox
        where session_id = ${fixture.attempt.sessionId}`;
      const { result, persisted } = await drain(fixture);
      expect(result.status).toBe("terminated");
      expect(persisted).toEqual([true]);
      expect((await readLease(db, fixture.workspaceId, fixture.sandboxGroupId))?.liveness).toBe(
        "cold",
      );
      // The agent hears why its command stopped at its next turn. The notice
      // does not wake it: that would end the wait for the person, cost a model
      // turn, and invite a restart of the server every window.
      const record = await commandTerminalRecord(fixture);
      expect(record.command).toEqual({
        state: "lost",
        exit_code: null,
        settlement_reason: "idle_containment",
      });
      expect(record.updates[0]?.summary).toBe(IDLE_NOTICE);
      const [session] = await admin<{ status: string; input_wait_until: Date | null }[]>`
        select status, input_wait_until from sessions where id = ${fixture.attempt.sessionId}`;
      expect(session!.status).not.toBe("queued");
      expect(session!.input_wait_until).not.toBeNull();
      const [wakes] = await admin<{ count: number }[]>`select count(*)::integer as count
        from session_workflow_wake_outbox where session_id = ${fixture.attempt.sessionId}`;
      expect(wakes!.count).toBe(0);
      const claim = await claimSessionWorkForAttempt(db, fixture.workspaceId, {
        sessionId: fixture.attempt.sessionId,
        workflowId: `session-${fixture.attempt.sessionId}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: `containment-${crypto.randomUUID()}`,
        trigger: { kind: "next" },
      });
      expect(claim.action).toBe("unclaimed");
      const [notice] = await admin<{ state: string }[]>`select state from session_system_updates
        where session_id = ${fixture.attempt.sessionId} and kind = 'background_command_result'`;
      expect(notice!.state).toBe("pending");
      const claimNext = async () =>
        await claimSessionWorkForAttempt(db, fixture.workspaceId, {
          sessionId: fixture.attempt.sessionId,
          workflowId: `session-${fixture.attempt.sessionId}`,
          workflowRunId: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          dispatchId: `containment-${crypto.randomUUID()}`,
          trigger: { kind: "next" },
        });
      // An input that opens the claim but is then rejected as malformed does
      // not leave the notice to start a turn on its own.
      await admin`insert into session_system_updates (
          account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, payload
        ) values (${fixture.accountId}, ${fixture.workspaceId}, ${fixture.attempt.sessionId},
          'agent_message', ${crypto.randomUUID()}, ${`containment-${crypto.randomUUID()}`},
          'malformed', ${admin.json({ type: "agent_message" })})`;
      const rejected = await claimNext();
      expect(rejected.action).not.toBe("claimed");
      const [malformed] = await admin<{ state: string }[]>`select state from session_system_updates
        where session_id = ${fixture.attempt.sessionId} and kind = 'agent_message'`;
      expect(malformed!.state).toBe("failed");
      const [afterReject] = await admin<{ status: string }[]>`
        select status from sessions where id = ${fixture.attempt.sessionId}`;
      expect(afterReject!.status).not.toBe("queued");
      const [stillPending] = await admin<
        { state: string }[]
      >`select state from session_system_updates
        where session_id = ${fixture.attempt.sessionId} and kind = 'background_command_result'`;
      expect(stillPending!.state).toBe("pending");
      // The wait's own timeout starts the next turn, and the notice rides
      // along with it.
      await admin`update sessions set input_wait_until = now() - interval '1 second'
        where id = ${fixture.attempt.sessionId}`;
      expect(
        await settleSessionInputWait(db, {
          accountId: fixture.accountId,
          workspaceId: fixture.workspaceId,
          sessionId: fixture.attempt.sessionId,
          waitTurnId: fixture.attempt.turnId,
          disposition: "timeout",
        }),
      ).toMatchObject({ action: "timeout" });
      const next = await claimNext();
      expect(next.action).toBe("claimed");
      const turnId = next.action === "claimed" ? next.turn.id : null;
      const delivered = await admin<
        { kind: string; state: string; delivered_turn_id: string | null }[]
      >`select kind, state, delivered_turn_id from session_system_updates
        where session_id = ${fixture.attempt.sessionId}
          and kind in ('background_command_result', 'session_wait_timeout')
        order by kind`;
      expect(delivered).toEqual([
        { kind: "background_command_result", state: "delivered", delivered_turn_id: turnId },
        { kind: "session_wait_timeout", state: "delivered", delivered_turn_id: turnId },
      ]);
    }
    // Unclaimed machine input that will start a turn (here an agent message).
    {
      const fixture = await idleFixture();
      const [update] = await admin<{ id: string }[]>`insert into session_system_updates (
          account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, payload
        ) values (${fixture.accountId}, ${fixture.workspaceId}, ${fixture.attempt.sessionId},
          'agent_message', ${crypto.randomUUID()}, ${`containment-${crypto.randomUUID()}`},
          'please keep the server up', ${admin.json({ type: "agent_message" })})
        returning id`;
      await idleFor(fixture, 45);
      expect(await listedForContainment(fixture)).toBe(false);
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      await admin`update session_system_updates set state = 'superseded' where id = ${update!.id}`;
      expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
    }
    // A paused session can never deliver its pending input: an idle-clock
    // fact, not a permanent blocker. Its expired wait is no fact at all.
    {
      const fixture = await idleFixture();
      await admin`update sessions set direct_control_state = 'paused',
        direct_pause_revision = control_version,
        input_wait_turn_id = ${fixture.attempt.turnId}, input_wait_until = now() - interval '1 minute',
        input_wait_reason = 'waiting for the build', input_wait_set_at = now() - interval '2 hours'
        where id = ${fixture.attempt.sessionId}`;
      await admin`insert into session_system_updates (
          account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, payload
        ) values (${fixture.accountId}, ${fixture.workspaceId}, ${fixture.attempt.sessionId},
          'agent_message', ${crypto.randomUUID()}, ${`paused-${crypto.randomUUID()}`},
          'queued while paused', ${admin.json({ type: "agent_message" })})`;
      await idleFor(fixture, 45);
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      await admin`update session_system_updates set created_at = now() - interval '31 minutes'
        where session_id = ${fixture.attempt.sessionId} and state = 'pending'`;
      expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
    }
    // A pending approval or structured human input in a group session waits
    // for a person, not for the machine.
    {
      const fixture = await idleFixture();
      const asking = await startAttempt(fixture, fixture.sandboxGroupId);
      await admin`update session_turn_attempts set state = 'closed', outcome = 'requires_action',
        closed_at = now() where id = ${asking.attemptId}`;
      await admin`update session_turns set status = 'requires_action', active_attempt_id = null
        where id = ${asking.turnId}`;
      await admin`update sessions set status = 'requires_action' where id = ${asking.sessionId}`;
      // The question was just asked: its attempt close is on the idle clock.
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      await idleFor(fixture, 45);
      expect(await listedForContainment(fixture)).toBe(true);
      expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
      // The question survives: the turn still waits for the person.
      const [turn] = await admin<{ status: string }[]>`
        select status from session_turns where id = ${asking.turnId}`;
      expect(turn!.status).toBe("requires_action");
    }
  }, 180_000);

  test("a command that printed output inside the window keeps its box, waiting or not", async () => {
    for (const waiting of [false, true]) {
      const fixture = await idleFixture();
      if (waiting)
        await admin`update sessions set input_wait_turn_id = ${fixture.attempt.turnId},
          input_wait_until = now() + interval '3 hours', input_wait_reason = 'waiting for the build',
          input_wait_set_at = now() - interval '45 minutes' where id = ${fixture.attempt.sessionId}`;
      await idleFor(fixture, 45);
      await commandOutput(fixture, 5);
      // The screen stays wide; exact enrollment refuses the busy command.
      expect(await enrollRetainedCommandContainment(db, scope(fixture))).toBeNull();
      expect(
        (
          await reapStaleLeaseHoldersGlobal(db, {
            viewerHolderTtlMs: 90_000,
            idleGraceMs: SETTINGS.sandboxIdleGraceMs,
            idleCommandContainmentMs: WINDOW_MS,
          })
        ).some((row) => row.sandboxGroupId === fixture.sandboxGroupId),
      ).toBe(false);
      expect(await readLease(db, fixture.workspaceId, fixture.sandboxGroupId)).toMatchObject({
        liveness: "warm",
        unobservableCommandDrainIds: null,
      });
      // Once the output is older than the window, and with another box's
      // command busy elsewhere, this command is idle.
      await admin`update session_events set created_at = now() - interval '31 minutes',
          occurred_at = now() - interval '31 minutes'
        where session_id = ${fixture.attempt.sessionId} and type = 'sandbox.command.output.delta'`;
      const other = await idleFixture();
      await commandOutput(other, 1);
      expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("idle");
    }
  }, 180_000);

  test("the deadline backstop captures behind a cancelled owner without a quiescence receipt", async () => {
    const fixture = await idleFixture();
    // The owner turn was cancelled: closed, no quiesced_at receipt, no pending
    // writer. Another turn in the group ran ten minutes ago.
    await admin`update session_turn_attempts set outcome = 'cancelled', quiesced_at = null,
      closed_at = now() - interval '50 minutes' where id = ${fixture.attempt.attemptId}`;
    await admin`update session_turns set status = 'cancelled' where id = ${fixture.attempt.turnId}`;
    const recent = await startAttempt(fixture, fixture.sandboxGroupId);
    await insertTurnHolder(fixture, recent);
    await releaseLeaseHolder(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sandboxGroupId: fixture.sandboxGroupId,
      kind: "turn",
      holderId: recent.holderId,
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
      workspaceWritersQuiesced: true,
    });
    await finishTurn(recent);
    await admin`update session_turn_attempts set closed_at = now() - interval '10 minutes',
      quiesced_at = now() - interval '10 minutes' where id = ${recent.attemptId}`;
    await admin`update sandbox_leases set rotation_requested_at = now() - interval '61 minutes',
      rotation_reason = 'provider_deadline', provider_created_at = now() - interval '23 hours',
      provider_deadline_at = now() - interval '1 minute' + interval '1 hour'
      where id = ${fixture.leaseId}`;
    await admin`update sandbox_retained_processes set reconcile_attempts = 260,
      started_at = now() - interval '2 hours',
      cancellation_requested_at = now() - interval '60 minutes', cancellation_reason = 'provider_deadline',
      deadline_cancellation_requested_at = now() - interval '60 minutes'
      where id = ${fixture.processId}`;
    // The group is far from idle for the window, but the backstop must act.
    expect((await enrollRetainedCommandContainment(db, scope(fixture)))?.mode).toBe("deadline");
    const { result, persisted } = await drain(fixture);
    expect(result.status).toBe("terminated");
    expect(persisted).toEqual([true]);
    const lease = await readLease(db, fixture.workspaceId, fixture.sandboxGroupId);
    expect(lease?.liveness).toBe("cold");
    expect(lease?.archiveGeneration).toBe(lease?.workspaceGeneration);
    expect((await commandTerminalRecord(fixture)).command?.settlement_reason).toBe(
      "provider_deadline_containment",
    );
  }, 180_000);

  test("provider loss seen by routing settles linked commands with their notice", async () => {
    const fixture = await idleFixture();
    const marked = await markWarmLeaseInstanceLost(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sandboxGroupId: fixture.sandboxGroupId,
      expectedEpoch: EPOCH,
      expectedInstanceId: fixture.instanceId,
      expectedBackend: "modal",
      diagnostic: "provider_not_found_during_routed_operation",
    });
    expect(marked.status).toBe("marked");
    if (marked.status !== "marked") throw new Error("loss was not marked");
    expect(marked.settlement.processesLost).toBe(1);
    expect(marked.backgroundCommandEvents?.map((event) => event.type)).toEqual([
      "session.command.finished",
      "system.update.pending",
    ]);
    const record = await commandTerminalRecord(fixture);
    expect(record.command).toEqual({
      state: "lost",
      exit_code: null,
      settlement_reason: "provider_instance_lost",
    });
    expect(record.finished).toHaveLength(1);
    expect(record.updates[0]?.summary).toBe(
      "`bun run dev --port 3000` is no longer running because its sandbox was shut down or lost; whether it finished is unknown. Check its effects before running it again.",
    );
  }, 180_000);

  test("a drain enrolled without a recorded reason settles with neutral loss wording", async () => {
    // A pre-0547 worker enrolled this lease: drain ids but no containment reason.
    const fixture = await idleFixture();
    await admin`update sandbox_leases set unobservable_command_drain_ids = array[${fixture.processId}::uuid],
      liveness = 'draining', rotation_requested_at = now(), rotation_reason = 'operator',
      expires_at = now() where id = ${fixture.leaseId}`;
    const { result } = await drain(fixture);
    expect(result.status).toBe("terminated");
    const record = await commandTerminalRecord(fixture);
    expect(record.command?.settlement_reason).toBe("provider_instance_lost");
    expect(record.updates[0]?.summary).toBe(
      "`bun run dev --port 3000` is no longer running because its sandbox was shut down or lost; whether it finished is unknown. Check its effects before running it again.",
    );
  }, 180_000);

  test("the reaper sweep reports each inspection outcome", async () => {
    const fixture = await idleFixture();
    const outcomes: CommandContainmentInspection[] = [];
    const sweep = () =>
      reapStaleLeaseHoldersGlobal(db, {
        viewerHolderTtlMs: 90_000,
        idleGraceMs: SETTINGS.sandboxIdleGraceMs,
        idleCommandContainmentMs: WINDOW_MS,
        onCommandContainment: (outcome) => outcomes.push(outcome),
      });
    const inventory = async () =>
      (
        await admin<{ sandbox_group_id: string }[]>`select sandbox_group_id
          from opengeni_private.list_command_containment_candidates(100, ${WINDOW_MS}::bigint)`
      ).map((row) => row.sandbox_group_id);
    // A group used five minutes ago is not even an inventory candidate, so it
    // never costs the exclusive workspace-control fence.
    await idleFor(fixture, 5);
    expect(await inventory()).not.toContain(fixture.sandboxGroupId);
    // Pending quiescence (a settled interruption without a receipt) passes the
    // coarse inventory, not exact enrollment.
    await admin`update session_turn_attempts set quiesced_at = null
      where id = ${fixture.attempt.attemptId}`;
    const [receipt] = await admin<{ id: string }[]>`insert into session_command_receipts (
      account_id, workspace_id, actor_type, actor_subject_id, action, target_session_id,
      target_turn_id, operation_key, canonical_request_hash) values (
      ${fixture.accountId}, ${fixture.workspaceId}, 'human', 'containment-fixture',
      'session.queue.steer', ${fixture.attempt.sessionId}, ${fixture.attempt.turnId},
      ${crypto.randomUUID()}, 'containment-fixture') returning id`;
    const [interruption] = await admin<{ id: string }[]>`insert into session_attempt_interruptions (
      account_id, workspace_id, session_id, operation_id, attempt_id, kind, control_revision, state)
      values (${fixture.accountId}, ${fixture.workspaceId}, ${fixture.attempt.sessionId},
        ${receipt!.id}, ${fixture.attempt.attemptId}, 'steer', 1, 'settled') returning id`;
    await idleFor(fixture, 31);
    expect(await inventory()).toContain(fixture.sandboxGroupId);
    await sweep();
    expect(outcomes).toContain("not_eligible");
    await admin`delete from session_attempt_interruptions where id = ${interruption!.id}`;
    outcomes.length = 0;
    expect((await sweep()).some((row) => row.sandboxGroupId === fixture.sandboxGroupId)).toBe(true);
    expect(outcomes).toContain("idle_enrolled");
    outcomes.length = 0;
    await sweep();
    expect(outcomes).toContain("resumed_enrolled");
  }, 180_000);
});
