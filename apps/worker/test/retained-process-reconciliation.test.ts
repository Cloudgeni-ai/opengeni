import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, execFile, type ChildProcess } from "node:child_process";
import { mkdtempSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { Manifest } from "@openai/agents/sandbox";
import {
  createSandboxClientForBackend,
  isInSandboxSupervisedProcess,
  processGroupStopCommand,
  RoutingSandboxSession,
  serializeEstablishedSandboxEnvelope,
} from "@opengeni/runtime";
import {
  WORKSPACE_TRANSFER_RECEIPT_MARKER,
  workspaceDestinationPathSha256,
  workspaceTransferDirectory,
  type WorkspaceTransferReceipt,
} from "@opengeni/runtime/sandbox";
import { createConnectedCommandOutputCapture } from "@opengeni/db/session-command-output";
import { sessionAttemptPendingWritersSql } from "../../../packages/db/src/session-attempt-writers";
import type { SandboxProviderCommand } from "@opengeni/contracts";
import {
  createProviderCommandRetainer,
  getRetainedProviderCommand,
  reserveRetainedProviderInput,
  requestRetainedProcessCancellation,
} from "@opengeni/db/retained-provider-commands";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  addSessionSystemUpdate,
  applySessionTurnSettlement,
  getSessionTurn,
  getActiveSessionHistoryItems,
  registerPendingSessionToolCall,
  readWorkspaceArchiveCapturePreflight,
  recordInternalConnectedMachineOperation,
  settleConnectedMachineSessionBackgroundCommand,
  peekSessionWork,
  recoverSessionDispatch,
  reconcileSessionAttemptQuiescence,
  adoptManagedSessionBackgroundCommand,
  recoverManagedSessionBackgroundCommand,
  advanceWorkspaceGeneration,
  advanceWorkspaceGenerationForDirectRequest,
  advanceWorkspaceGenerationForRetainedProcess,
  claimSessionWorkForAttempt,
  claimTerminalRetainedProcesses,
  countActiveRetainedProcessesByOwnerState,
  countExpiredDrainingSandboxLeases,
  evaluateSessionControl,
  createDb,
  createSession,
  findRunningSessionBackgroundProcess,
  getRetainedProcess,
  initializeSessionStartAtomically,
  mutateSessionControlInTransaction,
  readLease,
  recordRetainedProcessReconciliationProof,
  rejectRetainedSupervisedLaunch,
  releaseLeaseHolder,
  requestSessionTurnRecovery,
  retainedProcessSettlementIdentity,
  retainWorkspaceMutationProcess,
  SandboxRetainedProcessPromotionFencedError,
  SandboxRetainedProcessTerminalError,
  SessionBackgroundCommandAdoptionFencedError,
  SandboxWorkspaceMutationFencedError,
  verifyWorkspaceMutationSettlement,
  verifyRetainedProcessMutationSettlement,
  settleRetainedProcess,
  type Database,
  type DbClient,
  type RetainedProcessProviderProof,
  type SandboxRetainedProcess,
  type SandboxRetainedProcessIdentity,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import {
  listSessionBackgroundCommands,
  readSessionBackgroundCommandOutput,
  requestSessionBackgroundCommandCancellation,
} from "@opengeni/db/session-background-commands";
import { createObservability, type Observability } from "@opengeni/observability";
import {
  classifyRetainedProcessPollResult,
  captureRetainedProbeOutput,
  probeRetainedProcessAtProvider,
  stopRetainedProcessGroup,
  stopRetainedProcessBeforeRead,
} from "../src/activities/sandbox-lease/retained-process-probe";
import { createSandboxLeaseActivities } from "../src/activities/sandbox-lease";
import {
  settleConnectedWorkspaceTransfer,
  sweepWorkspaceTransferJobs,
} from "../src/activities/sandbox-lease/workspace-transfers";
import {
  RETAINED_PROCESS_GROUP_TERM_GRACE_MS,
  RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS,
  RETAINED_PROCESS_BINDING_QUARANTINE_RETRY_MS,
  RETAINED_PROCESS_STOP_SETTLE_WAIT_MS,
} from "../src/activities/sandbox-lease/limits";
import {
  type HistoricalModalSandboxLifecycleProbeFn,
  type RetainedProcessProbeFn,
  type WorkspaceTransferSettler,
} from "../src/activities/sandbox-lease/types";
import { recordExpiredDrainingSandboxLeaseGauges } from "../src/observability-metrics/sandbox-drains";
import {
  recordRetainedProcessInventoryGauges,
  recordRetainedProcessReconciliation,
} from "../src/observability-metrics/retained-processes";
import { sandboxLeaseHolderIdForAttempt } from "../src/sandbox-resume/services";
import type { ActivityServices } from "../src/activities/types";

const retainWorkspaceProviderCommand = createProviderCommandRetainer(
  retainWorkspaceMutationProcess,
  (error) => (error instanceof SandboxRetainedProcessPromotionFencedError ? error.process : null),
);

const SETTINGS = testSettings({
  sandboxBackend: "local",
  webSearchEnabled: false,
  sandboxOwnershipEnabled: true,
  sandboxViewerHolderTtlMs: 90_000,
  sandboxIdleGraceMs: 45_000,
  sandboxLeaseReaperPeriodMs: 30_000,
});

test("legacy capture retries preserve pending chunk identity without trusting output text", async () => {
  const processId = crypto.randomUUID();
  const result = "Command journal: 123:0:5\nProcess running with session ID 123\nOutput:\nhello";
  const ids: string[] = [];
  await expect(
    captureRetainedProbeOutput(processId, result, async (_value, id) => {
      ids.push(id);
      throw new Error("persistence unavailable");
    }),
  ).rejects.toThrow("persistence unavailable");
  await captureRetainedProbeOutput(processId, result, async (_value, id) => {
    ids.push(id);
  });
  await captureRetainedProbeOutput(processId, result, async (_value, id) => {
    ids.push(id);
  });
  expect(ids[0]).toBe(ids[1]);
  expect(ids[2]).not.toBe(ids[0]);
  expect(ids).not.toContain("modal:123:0:5");
});
const MODAL_PROVIDER_BINDING = {
  key: '{"version":1,"serverUrl":"https://modal.test","workspaceName":"opengeni-test","environment":"test"}',
  binding: {
    version: 1 as const,
    serverUrl: "https://modal.test",
    workspaceName: "opengeni-test",
    environment: "test",
  },
};

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let available = true;
let shared: RestrictedRuntimeTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
const cleanupRows: Array<{ accountId: string; workspaceId: string }> = [];

type WorkspaceIds = {
  accountId: string;
  workspaceId: string;
  groupId: string;
};

type TurnFixture = {
  sessionId: string;
  turnId: string;
  triggerEventId: string;
  attemptId: string;
  executionGeneration: number;
  holderId: `turn-attempt:${string}`;
};

type ProcessFixture = WorkspaceIds & {
  leaseId: string;
  sessionId: string;
  process: SandboxRetainedProcess;
  providerSessionId: number;
  admissionId: string;
  attempt?: TurnFixture;
  directOwner?: { holderId: string };
};

async function freshWorkspace(): Promise<WorkspaceIds> {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('retained-process-test') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${account!.id}, 'retained-process-test') returning id`;
  await admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  cleanupRows.push({ accountId: account!.id, workspaceId: workspace!.id });
  return {
    accountId: account!.id,
    workspaceId: workspace!.id,
    groupId: crypto.randomUUID(),
  };
}

async function freshTurn(ids: WorkspaceIds): Promise<TurnFixture> {
  const session = await createSession(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    initialMessage: "retain this process",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  ids.groupId = session.sandboxGroupId;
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
    dispatchId: `retained-process-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed")
    throw new Error(`Could not claim retained-process fixture: ${claim.reason}`);
  return {
    sessionId: session.id,
    turnId: claim.turn.id,
    triggerEventId: claim.turn.triggerEventId,
    attemptId,
    executionGeneration: claim.turn.executionGeneration,
    holderId: sandboxLeaseHolderIdForAttempt(attemptId),
  };
}

/** A real provider box for the lease instead of the default synthetic Modal one. */
type LeaseBox = {
  backend: string;
  resumeBackendId: string;
  instanceId: string;
  resumeState: Record<string, unknown>;
};

async function insertWarmLease(
  ids: WorkspaceIds,
  input: { sessionId: string; holderId: string; holderKind: "turn" | "direct"; box?: LeaseBox },
): Promise<{ leaseId: string; instanceId: string }> {
  const instanceId = input.box?.instanceId ?? `retained-process-box-${crypto.randomUUID()}`;
  const backend = input.box?.backend ?? "modal";
  const resumeBackendId = input.box?.resumeBackendId ?? "modal";
  const resumeState = input.box?.resumeState ?? {
    backendId: "modal",
    sessionState: { providerState: { sandboxId: instanceId } },
    workspaceArchive: "UNCHANGED_ARCHIVE",
  };
  const [lease] = await admin<{ id: string }[]>`
    insert into sandbox_leases (
      account_id, workspace_id, sandbox_group_id, liveness, refcount,
      turn_holders, viewer_holders, instance_id, backend, lease_epoch,
      resume_backend_id, resume_state, expires_at
    ) values (
      ${ids.accountId}, ${ids.workspaceId}, ${ids.groupId}, 'warm', 1,
      ${input.holderKind === "turn" ? 1 : 0}, 0, ${instanceId}, ${backend}, 7,
      ${resumeBackendId}, ${JSON.stringify(resumeState)}::text::jsonb, now() + interval '10 minutes'
    ) returning id`;
  await admin`
    insert into sandbox_lease_holders (
      account_id, workspace_id, lease_id, kind, holder_id, subject_id
    ) values (
      ${ids.accountId}, ${ids.workspaceId}, ${lease!.id}, ${input.holderKind},
      ${input.holderId}, ${input.sessionId}
    )`;
  return { leaseId: lease!.id, instanceId };
}

const ownerTurnStatus = {
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  superseded: "superseded",
  interrupted_recoverable: "recovering",
  lease_lost_recoverable: "recovering",
} as const;

type ClosedAttemptOutcome = keyof typeof ownerTurnStatus;

async function closeTurnOwner(
  ids: WorkspaceIds,
  attempt: TurnFixture,
  outcome: ClosedAttemptOutcome,
): Promise<void> {
  await admin`
    update session_turn_attempts set
      state = 'closed', outcome = ${outcome}, closed_at = now(), updated_at = now()
    where workspace_id = ${ids.workspaceId} and id = ${attempt.attemptId}`;
  await admin`
    update session_turns set
      status = ${ownerTurnStatus[outcome]}, active_attempt_id = null,
      finished_at = case when ${ownerTurnStatus[outcome]} in
        ('completed', 'failed', 'cancelled', 'superseded') then now() else finished_at end,
      updated_at = now()
    where workspace_id = ${ids.workspaceId} and id = ${attempt.turnId}`;
  await releaseLeaseHolder(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    sandboxGroupId: ids.groupId,
    kind: "turn",
    holderId: attempt.holderId,
    idleGraceMs: SETTINGS.sandboxIdleGraceMs,
  });
}

async function promoteTurnProcess(
  input: {
    outcome?: ClosedAttemptOutcome;
    providerSessionId?: number;
    backgroundCommand?: string;
    providerCommand?: boolean;
    supervised?: boolean;
    routerCommand?: boolean;
    providerCommandSandboxId?: string;
    box?: LeaseBox;
    inSandboxSupervisor?: boolean;
  } = {},
): Promise<ProcessFixture> {
  const ids = await freshWorkspace();
  const attempt = await freshTurn(ids);
  const { leaseId, instanceId } = await insertWarmLease(ids, {
    sessionId: attempt.sessionId,
    holderId: attempt.holderId,
    holderKind: "turn",
    ...(input.box ? { box: input.box } : {}),
  });
  const operation = `retainedProcessTurn-${crypto.randomUUID()}`;
  const admission = await advanceWorkspaceGeneration(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    sessionId: attempt.sessionId,
    turnId: attempt.turnId,
    executionGeneration: attempt.executionGeneration,
    attemptId: attempt.attemptId,
    holderId: attempt.holderId,
    sandboxGroupId: ids.groupId,
    expectedEpoch: 7,
    expectedInstanceId: instanceId,
    operation,
  });
  const processId = crypto.randomUUID();
  const providerSessionId = input.providerSessionId ?? 71;
  const invocationId = crypto.randomUUID();
  const command: SandboxProviderCommand | null =
    input.supervised || input.routerCommand || input.providerCommand
      ? {
          kind: "modal-router-v1",
          sandboxId: input.providerCommandSandboxId ?? instanceId,
          taskId: "ta-test",
          execId: crypto.randomUUID(),
          ...(input.supervised
            ? {
                supervision: {
                  protocol: "native-subreaper-v1" as const,
                  invocationId,
                  nonce: "a".repeat(64),
                  controlPath: `/tmp/opengeni-supervision/${invocationId}.sock`,
                },
              }
            : {}),
          streams: {
            stdout: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
            stderr: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
          },
        }
      : null;
  const process = await retainWorkspaceProviderCommand(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    sessionId: attempt.sessionId,
    processId,
    providerSessionId,
    admissionId: admission.id,
    admittedWorkspaceGeneration: admission.workspaceGeneration,
    operation,
    providerCommand: command,
    ...(input.box && input.box.backend !== "modal"
      ? {}
      : { providerBinding: MODAL_PROVIDER_BINDING }),
    ...(input.backgroundCommand
      ? {
          backgroundCommand: { commandId: processId, command: input.backgroundCommand },
        }
      : {}),
    ...(input.inSandboxSupervisor ? { inSandboxSupervisor: true } : {}),
    owner: {
      kind: "turn",
      turnId: attempt.turnId,
      executionGeneration: attempt.executionGeneration,
      attemptId: attempt.attemptId,
      holderId: attempt.holderId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 7,
      expectedInstanceId: instanceId,
    },
  });
  if (input.outcome) await closeTurnOwner(ids, attempt, input.outcome);
  return {
    ...ids,
    leaseId,
    sessionId: attempt.sessionId,
    process,
    providerSessionId,
    admissionId: admission.id,
    attempt,
  };
}

async function promoteDirectProcess(
  input: {
    releaseOwner?: boolean;
    purpose?: "workspace_transfer";
    transferPartialPath?: string;
  } = {},
): Promise<ProcessFixture> {
  const ids = await freshWorkspace();
  const session = await createSession(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    initialMessage: "direct retained process",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  ids.groupId = session.sandboxGroupId;
  const requestId = crypto.randomUUID();
  const holderId = `direct:${requestId}`;
  const { leaseId, instanceId } = await insertWarmLease(ids, {
    sessionId: session.id,
    holderId,
    holderKind: "direct",
  });
  const operation = `retainedProcessDirect-${crypto.randomUUID()}`;
  const admission = await advanceWorkspaceGenerationForDirectRequest(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    sessionId: session.id,
    requestId,
    holderId,
    initiatorSubjectId: "subject-retained-direct",
    sandboxGroupId: ids.groupId,
    expectedEpoch: 7,
    expectedInstanceId: instanceId,
    routeTargetId: null,
    routeEpoch: 0,
    operation,
  });
  const processId = crypto.randomUUID();
  const process = await retainWorkspaceMutationProcess(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    sessionId: session.id,
    processId,
    providerSessionId: 81,
    admissionId: admission.id,
    admittedWorkspaceGeneration: admission.workspaceGeneration,
    operation,
    providerBinding: MODAL_PROVIDER_BINDING,
    ...(input.purpose ? { purpose: input.purpose } : {}),
    ...(input.transferPartialPath ? { transferPartialPath: input.transferPartialPath } : {}),
    owner: {
      kind: "direct",
      requestId,
      holderId,
      initiatorSubjectId: "subject-retained-direct",
      sandboxGroupId: ids.groupId,
      expectedEpoch: 7,
      expectedInstanceId: instanceId,
      routeTargetId: null,
      routeEpoch: 0,
    },
  });
  if (input.releaseOwner !== false) {
    await releaseLeaseHolder(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      kind: "direct",
      holderId,
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
  }
  return {
    ...ids,
    leaseId,
    sessionId: session.id,
    process,
    providerSessionId: 81,
    admissionId: admission.id,
    directOwner: { holderId },
  };
}

function reaperServices(observability: Observability): () => Promise<ActivityServices> {
  return async () => ({
    settings: SETTINGS,
    db,
    bus: null as never,
    runtime: null as never,
    objectStorage: null,
    documentServices: null as never,
    observability,
    wakeSessionWorkflow: null,
  });
}

async function runReaper(
  probe: RetainedProcessProbeFn,
  inspectHistoricalModalSandbox?: HistoricalModalSandboxLifecycleProbeFn,
): Promise<Observability> {
  const observability = createObservability(SETTINGS, {
    component: "worker-retained-process-test",
  });
  const activities = createSandboxLeaseActivities(reaperServices(observability), {
    probeRetainedProcess: probe,
    ...(inspectHistoricalModalSandbox ? { inspectHistoricalModalSandbox } : {}),
    terminateBox: async () => {
      throw new Error("retained-process reconciliation must not terminate a provider instance");
    },
    sweepModalOrphans: async () => 0,
  });
  await activities.reapSandboxLeases();
  return observability;
}

async function durableProcess(fixture: ProcessFixture): Promise<SandboxRetainedProcess> {
  const process = await getRetainedProcess(db, {
    workspaceId: fixture.workspaceId,
    sessionId: fixture.sessionId,
    processId: fixture.process.id,
  });
  if (!process) throw new Error("Expected durable retained process");
  return process;
}

async function settlementProjection(fixture: ProcessFixture) {
  const [row] = await admin<
    {
      processState: string;
      processReason: string | null;
      processExitCode: number | null;
      admissionOutcome: string | null;
      admissionSettled: boolean;
      processHolders: number;
      refcount: number;
      liveness: string;
      leaseEpoch: number;
      instanceId: string | null;
      resumeState: unknown;
      workspaceGeneration: number;
      archiveGeneration: number;
    }[]
  >`
    select process.state as "processState", process.settlement_reason as "processReason",
      process.exit_code as "processExitCode",
      admission.provider_outcome as "admissionOutcome",
      admission.settled_at is not null as "admissionSettled",
      (select count(*)::integer from sandbox_lease_holders holder
        where holder.lease_id = lease.id and holder.kind = 'process'
          and holder.holder_id = process.holder_id) as "processHolders",
      lease.refcount, lease.liveness, lease.lease_epoch as "leaseEpoch",
      lease.instance_id as "instanceId", lease.resume_state as "resumeState",
      lease.workspace_generation as "workspaceGeneration",
      lease.archive_generation as "archiveGeneration"
    from sandbox_retained_processes process
    join sandbox_workspace_mutation_admissions admission
      on admission.id = process.parent_admission_id
    join sandbox_leases lease on lease.id = process.lease_id
    where process.id = ${fixture.process.id}`;
  return row!;
}

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase(
    "worker-retained-process-reconciliation",
    "public",
  );
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error("OPENGENI_REQUIRE_REAL_DB=1 but PostgreSQL is unavailable");
    }
    available = false;
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterEach(async () => {
  if (!available) return;
  for (const ids of cleanupRows.splice(0).reverse()) {
    // A background command refers to its workspace twice: one key cascades, the
    // other only checks. Postgres runs them in the order of their generated
    // names, which differs between databases, so defer the check as every
    // workspace deletion does.
    await admin.begin(async (tx) => {
      await tx`select opengeni_private.defer_workspace_cascade_foreign_keys()`;
      await tx`delete from workspaces where id = ${ids.workspaceId}`;
    });
    await admin`delete from managed_accounts where id = ${ids.accountId}`;
  }
}, 180_000);

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    // noop
  }
  await shared?.release();
}, 180_000);

describe("retained-process terminal-owner reconciliation", () => {
  for (const operation of ["execCommand", "writeFile"] as const) {
    test(`locator-less legacy recovery preserves unknown truth (${operation})`, async () => {
      if (!available) return;
      const ids = await freshWorkspace();
      const attempt = await freshTurn(ids);
      const { leaseId, instanceId } = await insertWarmLease(ids, {
        sessionId: attempt.sessionId,
        holderId: attempt.holderId,
        holderKind: "turn",
      });
      const admission = await advanceWorkspaceGeneration(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 7,
        expectedInstanceId: instanceId,
        operation,
      });
      const callId = crypto.randomUUID();
      expect(
        await registerPendingSessionToolCall(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          turnId: attempt.turnId,
          executionGeneration: attempt.executionGeneration,
          attemptId: attempt.attemptId,
          callId,
          callType: "function_call",
          callItem: { type: "function_call", callId, name: operation, arguments: "{}" },
        }),
      ).toMatchObject({ accepted: true, registered: true });
      expect(
        await recoverSessionDispatch(db, ids.workspaceId, {
          sessionId: attempt.sessionId,
          attemptId: attempt.attemptId,
          timeoutType: "HEARTBEAT",
          maxRedispatches: 3,
        }),
      ).toMatchObject({ action: "recovering" });
      const claim = () =>
        claimSessionWorkForAttempt(db, ids.workspaceId, {
          sessionId: attempt.sessionId,
          workflowId: `session-${attempt.sessionId}`,
          workflowRunId: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          dispatchId: crypto.randomUUID(),
          trigger: { kind: "next" },
        });
      if (operation === "execCommand") {
        for (const [
          name,
          admissionOverride,
          attemptOverride,
          inferencePending,
          retainedLocator = false,
        ] of [
          ["exact legacy owner", {}, {}, false],
          ["live owner", {}, { state: "running" }, true],
          ["completed owner", {}, { outcome: "completed" }, true],
          ["other provider", { provider_backend: "local" }, {}, true],
          [
            "active route",
            { route_kind: "active", route_target_id: crypto.randomUUID() },
            {},
            true,
          ],
          ["non-exec", { operation: "writeFile" }, {}, true],
          ["wrong actor", { actor_id: crypto.randomUUID() }, {}, true],
          ["wrong turn", { turn_id: crypto.randomUUID() }, {}, true],
          ["wrong generation", { execution_generation: attempt.executionGeneration + 1 }, {}, true],
          ["known provider outcome", { provider_outcome: "retained" }, {}, true],
          ["retained parent locator", {}, {}, true, true],
        ] as const) {
          const [predicate] = await withWorkspaceSessionActivityRls(
            db,
            ids.workspaceId,
            (scopedDb) =>
              scopedDb.execute<{ physical: boolean; inference: boolean }>(sql`
            with sandbox_workspace_mutation_admissions as (
              select (jsonb_populate_record(null::sandbox_workspace_mutation_admissions,
                to_jsonb(source) || ${JSON.stringify(admissionOverride)}::jsonb)).*
              from public.sandbox_workspace_mutation_admissions source where id=${admission.id}
            ), sandbox_retained_processes as (
              select * from public.sandbox_retained_processes where parent_admission_id=${admission.id}
              union all select (jsonb_populate_record(null::sandbox_retained_processes,
                ${JSON.stringify({ id: crypto.randomUUID(), parent_admission_id: admission.id, account_id: ids.accountId, workspace_id: ids.workspaceId, session_id: attempt.sessionId, owner_attempt_id: attempt.attemptId, state: "exited" })}::jsonb)).*
              where ${retainedLocator}
            ), owner as (
              select (jsonb_populate_record(null::session_turn_attempts,
                to_jsonb(source) || ${JSON.stringify(attemptOverride)}::jsonb)).*
              from session_turn_attempts source where id=${attempt.attemptId}
            )
            select ${sessionAttemptPendingWritersSql(sql`owner`)} as physical,
              ${sessionAttemptPendingWritersSql(sql`owner`, "inference")} as inference from owner
          `),
          );
          expect(predicate, name).toEqual({ physical: true, inference: inferencePending });
        }
        const operationId = crypto.randomUUID();
        await admin`insert into session_command_receipts (id,account_id,workspace_id,actor_type,actor_subject_id,
          action,target_session_id,operation_key,canonical_request_hash)
          values (${operationId},${ids.accountId},${ids.workspaceId},'human','user:test-owner',
          'prompt.steer',${attempt.sessionId},${crypto.randomUUID()},${"a".repeat(64)})`;
        await admin`insert into session_attempt_interruptions (account_id,workspace_id,session_id,operation_id,
          attempt_id,kind,control_revision,state,settled_at)
          values (${ids.accountId},${ids.workspaceId},${attempt.sessionId},${operationId},
          ${attempt.attemptId},'steer',0,'settled',now())`;
        expect(await peekSessionWork(db, ids.workspaceId, attempt.sessionId)).toEqual({
          kind: "cancellation-wait",
          attemptId: attempt.attemptId,
        });
        expect(await claim()).toMatchObject({ action: "unclaimed", reason: "control-pending" });
        await admin`delete from session_attempt_interruptions where operation_id=${operationId}`;
        await admin`delete from session_command_receipts where id=${operationId}`;
        expect(await peekSessionWork(db, ids.workspaceId, attempt.sessionId)).toEqual({
          kind: "runnable",
        });
        expect(await claim()).toMatchObject({ action: "claimed", turn: { id: attempt.turnId } });
        const history = await getActiveSessionHistoryItems(db, ids.workspaceId, attempt.sessionId);
        const result = history.find(
          ({ item }) => item.type === "function_call_result" && item.callId === callId,
        );
        expect(result?.item).toMatchObject({
          type: "function_call_result",
          output: { type: "text" },
        });
        expect(JSON.stringify(result?.item)).toContain(
          "side-effect outcome is unknown; inspect actual state before repeating the call",
        );
      } else {
        expect(await peekSessionWork(db, ids.workspaceId, attempt.sessionId)).toEqual({
          kind: "cancellation-wait",
          attemptId: attempt.attemptId,
        });
        expect(await claim()).toMatchObject({ action: "unclaimed", reason: "control-pending" });
      }
      const [unchanged] =
        await admin`select admission.provider_outcome, admission.settled_at, attempt.quiesced_at
        from sandbox_workspace_mutation_admissions admission join session_turn_attempts attempt on attempt.id=admission.attempt_id
        where admission.id=${admission.id}`;
      expect(unchanged).toMatchObject({
        provider_outcome: null,
        settled_at: null,
        quiesced_at: null,
      });
      expect(
        await readWorkspaceArchiveCapturePreflight(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.groupId,
          expectedEpoch: 7,
          expectedInstanceId: instanceId,
          liveness: "warm",
        }),
      ).toBeNull();
      const [lease] = await admin`select instance_id from sandbox_leases where id=${leaseId}`;
      expect(lease!.instance_id).toBe(instanceId);
    }, 60_000);
  }

  test.skipIf(process.platform !== "linux")(
    "SIGKILL after native launch preserves the pre-dispatch DB reservation and cancels the original idle invocation",
    async () => {
      const ids = await freshWorkspace();
      const attempt = await freshTurn(ids);
      const { leaseId, instanceId } = await insertWarmLease(ids, {
        sessionId: attempt.sessionId,
        holderId: attempt.holderId,
        holderKind: "turn",
      });
      const operation = "execCommand";
      const admission = await advanceWorkspaceGeneration(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 7,
        expectedInstanceId: instanceId,
        operation,
      });
      const directory = mkdtempSync(join(tmpdir(), "sandbox_rotation-launch-crash-"));
      const binary = join(directory, "supervisor");
      const marker = join(directory, "user-code-ran");
      const source = resolve(
        import.meta.dir,
        "../../../agent/native/command-supervisor/supervisor.c",
      );
      const compilation = spawnSync("cc", ["-O2", "-o", binary, source], { encoding: "utf8" });
      expect(compilation.status).toBe(0);
      let native: ChildProcess | undefined;
      let providerTerminal: Promise<number | null> | undefined;
      let reserved: SandboxRetainedProcess | undefined;
      let starts = 0;
      let serverError: unknown;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          try {
            const body = await request.json();
            if (new URL(request.url).pathname === "/reserve") {
              expect(starts).toBe(0);
              reserved = await retainWorkspaceProviderCommand(db, {
                accountId: ids.accountId,
                workspaceId: ids.workspaceId,
                sessionId: attempt.sessionId,
                processId: body.id,
                providerSessionId: body.providerSessionId,
                providerCommand: body.providerCommand,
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
                  expectedEpoch: 7,
                  expectedInstanceId: instanceId,
                },
              });
              return Response.json({ retained: true });
            }
            expect(reserved).toBeDefined();
            const committed = await getRetainedProviderCommand(db, {
              accountId: ids.accountId,
              workspaceId: ids.workspaceId,
              sessionId: attempt.sessionId,
              processId: reserved!.id,
            });
            expect(committed?.execId).toBe(body.execId);
            starts++;
            native = spawn(binary, body.commandArgs.slice(1), {
              stdio: ["ignore", "pipe", "pipe"],
            });
            providerTerminal = new Promise((resolveExit, reject) => {
              native!.once("error", reject);
              native!.once("exit", (code) => resolveExit(code));
            });
            const socket = body.commandArgs[body.commandArgs.indexOf("--socket") + 1];
            for (let poll = 0; poll < 100 && !existsSync(socket); poll++) await Bun.sleep(10);
            expect(existsSync(socket)).toBe(true);
            return Response.json({ accepted: true });
          } catch (error) {
            serverError = error;
            return new Response("fixture failed", { status: 500 });
          }
        },
      });
      const worker = spawn(
        process.execPath,
        [resolve(import.meta.dir, "fixtures/supervised-launch-crash-worker.ts")],
        {
          env: {
            ...process.env,
            TEST_SUPERVISION_ENDPOINT: `http://127.0.0.1:${server.port}`,
            TEST_SUPERVISION_SANDBOX: instanceId,
            TEST_SUPERVISION_MARKER: marker,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let workerError = "";
      worker.stderr!.on("data", (chunk) => {
        workerError += chunk;
      });
      try {
        const signal = await new Promise<NodeJS.Signals | null>((resolveExit, reject) => {
          worker.once("error", reject);
          worker.once("exit", (_code, exitSignal) => resolveExit(exitSignal));
        });
        if (serverError) throw serverError;
        expect(workerError).toBe("");
        expect(signal).toBe("SIGKILL");
        expect(starts).toBe(1);
        expect(existsSync(marker)).toBe(false);
        const scope = {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          processId: reserved!.id,
        };
        const command = await getRetainedProviderCommand(db, scope);
        if (command?.kind !== "modal-router-v1" || !command.supervision)
          throw new Error("Lost durable reservation");
        const control = async (action: string, receiptId?: string) =>
          JSON.parse(
            (
              await promisify(execFile)(
                binary,
                [
                  "control",
                  "--invocation",
                  command.supervision!.invocationId,
                  "--nonce",
                  command.supervision!.nonce,
                  "--socket",
                  command.supervision!.controlPath,
                  "--action",
                  action,
                  ...(receiptId ? ["--receipt", receiptId] : []),
                ],
                { timeout: 5_000 },
              )
            ).stdout,
          );
        expect((await control("status")).state).toBe("idle");
        await closeTurnOwner(ids, attempt, "failed");
        await admin`update sandbox_leases set rotation_requested_at=now(), rotation_reason='provider_deadline' where id=${leaseId}`;
        await runReaper(async (_settings, _lease, retained, _mode, _capture, persistence) => {
          expect(retained.id).toBe(reserved!.id);
          expect(await persistence!.load()).toEqual(command);
          expect(await persistence!.cancellationRequested!()).toBe(true);
          let observation = await control("cancel");
          for (let n = 0; n < 100 && !observation.receipt; n++) {
            await Bun.sleep(10);
            observation = await control("status");
          }
          expect(observation.receipt.leaderExitCode).toBe(125);
          await persistence!.recordSupervisionReceipt!(observation.receipt);
          await control("ack", observation.receipt.receiptId);
          expect(await providerTerminal).toBe(0);
          const terminal = structuredClone(command);
          for (const stream of ["stdout", "stderr"] as const)
            terminal.streams[stream] = { ...terminal.streams[stream], eof: true, exitCode: 0 };
          await persistence!.captureRouterPage!({
            expected: command,
            command: terminal,
            stdout: "",
            stderr: "",
          });
          return {
            status: "proved",
            proof: { outcome: "exited", exitCode: 125, reason: "provider_exit_banner" },
          };
        });
        expect((await getRetainedProcess(db, scope))?.state).toBe("exited");
        expect(starts).toBe(1);
        expect(existsSync(marker)).toBe(false);
      } finally {
        worker.kill("SIGKILL");
        if (native?.exitCode === null) native.kill("SIGKILL");
        server.stop(true);
        rmSync(directory, { recursive: true, force: true });
      }
    },
    60_000,
  );

  test("supervised background command survives turn completion and settles only after deadline dual proof", async () => {
    const fixture = await promoteTurnProcess({
      supervised: true,
      outcome: "completed",
      backgroundCommand: "preview",
    });
    let observations = 0;
    await runReaper(async (_settings, _lease, _process, _mode, _capture, persistence) => {
      observations++;
      expect(await persistence!.cancellationRequested!()).toBe(false);
      return { status: "deferred", reason: "provider_running" };
    });
    expect(observations).toBe(1);
    expect((await durableProcess(fixture)).state).toBe("active");
    await admin`update sandbox_leases set rotation_requested_at=now(), rotation_reason='provider_deadline' where id=${fixture.leaseId}`;
    await admin`update sandbox_retained_processes set reconcile_after=now()-interval '1 second' where id=${fixture.process.id}`;
    await runReaper(async (_settings, _lease, _process, _mode, _capture, persistence) => {
      observations++;
      expect(await persistence!.cancellationRequested!()).toBe(true);
      const command = await persistence!.load();
      if (command?.kind !== "modal-router-v1" || !command.supervision)
        throw new Error("Expected supervised command");
      await persistence!.recordSupervisionReceipt!({
        protocol: "native-subreaper-v1",
        invocationId: command.supervision.invocationId,
        receiptId: crypto.randomUUID(),
        leaderExitCode: 7,
      });
      const terminal = structuredClone(command);
      for (const stream of ["stdout", "stderr"] as const)
        terminal.streams[stream] = { ...terminal.streams[stream], eof: true, exitCode: 0 };
      await persistence!.captureRouterPage!({
        expected: command,
        command: terminal,
        stdout: "",
        stderr: "",
      });
      return {
        status: "proved",
        proof: { outcome: "exited", exitCode: 7, reason: "provider_exit_banner" },
      };
    });
    expect(observations).toBe(2);
    expect(await durableProcess(fixture)).toMatchObject({ state: "exited", exitCode: 7 });
  }, 60_000);

  test("a running background server cannot back off beyond its rotation lead boundary", async () => {
    if (!available) throw new Error("PostgreSQL required for deadline retry regression");
    const fixture = await promoteTurnProcess({
      supervised: true,
      outcome: "completed",
      backgroundCommand: "preview",
    });
    const deadlineMs = SETTINGS.sandboxRotationLeadMs + 90_000;
    await admin`update sandbox_leases set provider_created_at=now(),
      provider_deadline_at=now()+(${deadlineMs}::bigint * interval '1 millisecond')
      where id=${fixture.leaseId}`;
    await admin`update sandbox_retained_processes set reconcile_attempts=10
      where id=${fixture.process.id}`;
    let probes = 0;
    await runReaper(async (_settings, _lease, _process, _mode, _capture, persistence) => {
      probes++;
      expect(await persistence!.cancellationRequested!()).toBe(false);
      return { status: "deferred", reason: "provider_running" };
    });
    const [row] = await admin`select p.state, p.cancellation_requested_at,
      extract(epoch from (p.reconcile_after - now())) * 1000 as retry_ms,
      extract(epoch from (p.reconcile_after - l.provider_deadline_at)) * 1000
        + ${SETTINGS.sandboxRotationLeadMs}::bigint as past_lead_ms
      from sandbox_retained_processes p join sandbox_leases l on l.id=p.lease_id
      where p.id=${fixture.process.id}`;
    try {
      expect(probes).toBe(1);
      expect(row!.state).toBe("active");
      expect(row!.cancellation_requested_at).toBeNull();
      expect(Number(row!.retry_ms)).toBeGreaterThan(30_000);
      expect(Number(row!.retry_ms)).toBeLessThanOrEqual(95_000);
      expect(Number(row!.past_lead_ms)).toBeLessThan(5_000);
    } finally {
      // The fixture retains a supervised writer: retire it with both terminal
      // receipts before the suite removes its workspace, including on failure.
      await admin`update sandbox_retained_processes set reconcile_after=now()
        where id=${fixture.process.id}`;
      await runReaper(async (_settings, _lease, _process, _mode, _capture, persistence) => {
        const command = await persistence!.load();
        if (command?.kind !== "modal-router-v1" || !command.supervision)
          throw new Error("Expected supervised command");
        await persistence!.recordSupervisionReceipt!({
          protocol: "native-subreaper-v1",
          invocationId: command.supervision.invocationId,
          receiptId: crypto.randomUUID(),
          leaderExitCode: 0,
        });
        const terminal = structuredClone(command);
        for (const stream of ["stdout", "stderr"] as const)
          terminal.streams[stream] = { ...terminal.streams[stream], eof: true, exitCode: 0 };
        await persistence!.captureRouterPage!({
          expected: command,
          command: terminal,
          stdout: "",
          stderr: "",
        });
        return {
          status: "proved",
          proof: { outcome: "exited", exitCode: 0, reason: "provider_exit_banner" },
        };
      });
    }
  }, 60_000);

  test("a completed attempt's final provider mutation re-arms the cleanup wake", async () => {
    if (!available) throw new Error("PostgreSQL is required for cleanup admission proof");
    const ids = await freshWorkspace();
    const attempt = await freshTurn(ids);
    const { instanceId } = await insertWarmLease(ids, {
      sessionId: attempt.sessionId,
      holderId: attempt.holderId,
      holderKind: "turn",
    });
    const authority = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      turnId: attempt.turnId,
      executionGeneration: attempt.executionGeneration,
      attemptId: attempt.attemptId,
      holderId: attempt.holderId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 7,
      expectedInstanceId: instanceId,
      operation: "test-final-mutation",
    };
    const admission = await advanceWorkspaceGeneration(db, authority);
    await applySessionTurnSettlement(db, ids.workspaceId, {
      sessionId: attempt.sessionId,
      turnId: attempt.turnId,
      triggerEventId: attempt.triggerEventId,
      attemptId: attempt.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "done" } }],
    });
    expect(await peekSessionWork(db, ids.workspaceId, attempt.sessionId)).toEqual({
      kind: "cancellation-wait",
      attemptId: attempt.attemptId,
    });
    const [before] =
      await admin`select wake_revision from session_workflow_wake_outbox where session_id=${attempt.sessionId}`;
    await verifyWorkspaceMutationSettlement(db, { ...authority, admission, outcome: "rejected" });
    const [after] =
      await admin`select wake_revision from session_workflow_wake_outbox where session_id=${attempt.sessionId}`;
    expect(Number(after!.wake_revision)).toBeGreaterThan(Number(before!.wake_revision));
    expect(await peekSessionWork(db, ids.workspaceId, attempt.sessionId)).toEqual({ kind: "idle" });
    await verifyWorkspaceMutationSettlement(db, { ...authority, admission, outcome: "rejected" });
    const [replayed] =
      await admin`select wake_revision from session_workflow_wake_outbox where session_id=${attempt.sessionId}`;
    expect(replayed!.wake_revision).toBe(after!.wake_revision);
  }, 60_000);

  for (const adopted of [false, true]) {
    test(`completed cleanup fences unadopted remote writers (adopted=${adopted})`, async () => {
      if (!available) throw new Error("PostgreSQL is required for cleanup admission proof");
      const fixture = await promoteTurnProcess(
        adopted ? { backgroundCommand: "independent work" } : {},
      );
      const attempt = fixture.attempt!;
      await applySessionTurnSettlement(db, fixture.workspaceId, {
        sessionId: fixture.sessionId,
        turnId: attempt.turnId,
        triggerEventId: attempt.triggerEventId,
        attemptId: attempt.attemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [{ type: "turn.completed", payload: { output: "done" } }],
      });
      const update = await addSessionSystemUpdate(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        kind: "child_terminal_result",
        classification: "success",
        sourceId: crypto.randomUUID(),
        dedupeKey: crypto.randomUUID(),
        summary: "Child finished",
        payload: {
          type: "child_terminal_result",
          childSessionId: crypto.randomUUID(),
          status: "idle",
        },
      });
      expect(update.added).toBe(true);
      expect(
        await recoverSessionDispatch(db, fixture.workspaceId, {
          sessionId: fixture.sessionId,
          attemptId: attempt.attemptId,
          timeoutType: "HEARTBEAT",
          maxRedispatches: 3,
        }),
      ).toMatchObject({ action: "stale", turnStatus: "completed" });
      const claim = () =>
        claimSessionWorkForAttempt(db, fixture.workspaceId, {
          sessionId: fixture.sessionId,
          workflowId: `session-${fixture.sessionId}`,
          workflowRunId: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          dispatchId: crypto.randomUUID(),
          trigger: { kind: "next" },
        });
      if (adopted) {
        expect(await peekSessionWork(db, fixture.workspaceId, fixture.sessionId)).toEqual({
          kind: "runnable",
        });
        expect((await claim()).action).toBe("claimed");
        expect(
          (await getRetainedProcess(db, { ...fixture, processId: fixture.process.id }))?.state,
        ).toBe("active");
        return;
      }
      expect(await peekSessionWork(db, fixture.workspaceId, fixture.sessionId)).toEqual({
        kind: "cancellation-wait",
        attemptId: attempt.attemptId,
      });
      expect(await claim()).toEqual({ action: "unclaimed", reason: "control-pending" });
      const [dispatch] =
        await admin`select temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id from session_turn_attempts where id=${attempt.attemptId}`;
      expect(
        await reconcileSessionAttemptQuiescence(db, {
          accountId: fixture.accountId,
          workspaceId: fixture.workspaceId,
          sessionId: fixture.sessionId,
          attemptId: attempt.attemptId,
          temporalWorkflowId: dispatch!.temporal_workflow_id,
          temporalWorkflowRunId: dispatch!.temporal_workflow_run_id,
          temporalActivityId: dispatch!.temporal_activity_id,
          activitySettled: true,
        }),
      ).toEqual({ action: "pending", events: [] });
      const [before] =
        await admin`select wake_revision from session_workflow_wake_outbox where session_id=${fixture.sessionId}`;
      await settleRetainedProcess(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        processId: fixture.process.id,
        expected: retainedProcessSettlementIdentity(fixture.process),
        outcome: "exited",
        exitCode: 0,
        reason: "provider_exit_banner",
        idleGraceMs: SETTINGS.sandboxIdleGraceMs,
      });
      const [after] =
        await admin`select wake_revision from session_workflow_wake_outbox where session_id=${fixture.sessionId}`;
      expect(Number(after!.wake_revision)).toBeGreaterThan(Number(before!.wake_revision));
      expect(await peekSessionWork(db, fixture.workspaceId, fixture.sessionId)).toEqual({
        kind: "runnable",
      });
      expect((await claim()).action).toBe("claimed");
      expect(await getSessionTurn(db, fixture.workspaceId, attempt.turnId)).toMatchObject({
        status: "completed",
        executionGeneration: attempt.executionGeneration,
      });
    }, 60_000);
  }

  test("provider identity survives fresh database reads and input reservations stay monotonic", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ providerCommand: true });
    const scope = { ...fixture, processId: fixture.process.id };
    const original = (await getRetainedProviderCommand(db, scope))!;
    expect(original.sandboxId).toBe(fixture.process.providerInstanceId);
    expect(await getRetainedProviderCommand(db, scope)).toEqual(original);
    expect(
      (
        await Promise.all(
          Array.from({ length: 5 }, () => reserveRetainedProviderInput(db, scope, 2)),
        )
      ).sort(),
    ).toEqual([0, 2, 4, 6, 8]);
    expect(
      await getRetainedProviderCommand(db, { ...scope, sessionId: crypto.randomUUID() }),
    ).toBeNull();
  });

  test("provider locator mismatch rolls back retention instead of leaving an unbound holder", async () => {
    if (!available) return;
    await expect(
      promoteTurnProcess({ providerCommand: true, providerCommandSandboxId: "sb-foreign" }),
    ).rejects.toThrow("retained sandbox");
    const ids = cleanupRows[cleanupRows.length - 1]!;
    const [row] =
      await admin`select count(*)::int as count from sandbox_retained_processes where workspace_id = ${ids.workspaceId}`;
    expect(row!.count).toBe(0);
  });

  test("failed destructive probe capture retries the same receipt before touching the provider", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    const lease = await readLease(db, fixture.workspaceId, fixture.groupId);
    const chunkIds: string[] = [];
    const result = "Process exited with code 0\n\nOutput:\nnonreplayable tail";
    await expect(
      captureRetainedProbeOutput(fixture.process.id, result, async (_result, chunkId) => {
        chunkIds.push(chunkId);
        throw new Error("database unavailable");
      }),
    ).rejects.toThrow("database unavailable");
    const recovered = await probeRetainedProcessAtProvider(
      SETTINGS,
      lease!,
      fixture.process,
      "observe",
      async (output, chunkId) => {
        expect(output).toBe(result);
        chunkIds.push(chunkId);
      },
    );
    expect(recovered).toMatchObject({ status: "proved", proof: { exitCode: 0 } });
    expect(new Set(chunkIds).size).toBe(1);
  }, 60_000);

  test("local SDK resume identity can recover retained terminal output without crossing providers", async () => {
    if (!available) throw new Error("PostgreSQL required for retained-process regression");
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    const originalLease = await readLease(db, fixture.workspaceId, fixture.groupId);
    if (!originalLease) throw new Error("Expected lease");
    const process = { ...fixture.process, providerBackend: "local" };
    const lease = { ...originalLease, backend: "local", resumeBackendId: "unix_local" };
    const result = "Process exited with code 0\n\nOutput:\nretained tail";
    await expect(
      captureRetainedProbeOutput(process.id, result, async () => {
        throw new Error("temporary persistence failure");
      }),
    ).rejects.toThrow("temporary persistence failure");
    expect(
      await probeRetainedProcessAtProvider(
        SETTINGS,
        { ...lease, resumeBackendId: "docker" },
        process,
      ),
    ).toEqual({ status: "deferred", reason: "identity_mismatch" });
    const outputs: unknown[] = [];
    expect(
      await probeRetainedProcessAtProvider(SETTINGS, lease, process, "observe", async (output) => {
        outputs.push(output);
      }),
    ).toMatchObject({ status: "proved", proof: { outcome: "exited", exitCode: 0 } });
    expect(outputs).toEqual([result]);
  }, 60_000);

  test("a local shell outlives its turn: the reaper reads it, a later turn drives it, cancellation stops it", async () => {
    if (!available) throw new Error("PostgreSQL required for session-owned process regression");
    type LocalSession = {
      state: { workspaceRootPath: string };
      execCommand(args: Record<string, unknown>): Promise<string>;
      writeStdin(args: Record<string, unknown>): Promise<string>;
      close(): Promise<void>;
    };
    type LocalClient = {
      create(manifest: Manifest): Promise<LocalSession>;
      resumeExact(state: unknown): Promise<LocalSession>;
    };
    const localClient = createSandboxClientForBackend("local", SETTINGS) as LocalClient;
    // Keep the host PATH so the in-sandbox supervisor finds mkfifo on any host.
    const box = await localClient.create(
      new Manifest({ environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }),
    );
    try {
      const root = box.state.workspaceRootPath;
      const handleOf = (banner: string) =>
        Number(/Process running with session ID (\d+)/.exec(banner)?.[1] ?? Number.NaN);
      const started = await box.execCommand({ cmd: "sh", yieldTimeMs: 200 });
      const shellId = handleOf(started);
      expect(shellId).toBeGreaterThanOrEqual(1_000_000);
      const resumeState = await serializeEstablishedSandboxEnvelope({
        client: localClient,
        session: box,
        sessionState: box.state,
        instanceId: root,
        backendId: "unix_local",
      } as never);
      if (!resumeState) throw new Error("Expected a resumable local envelope");
      const fixture = await promoteTurnProcess({
        providerSessionId: shellId,
        backgroundCommand: "sh",
        box: { backend: "local", resumeBackendId: "unix_local", instanceId: root, resumeState },
      });
      await adoptManagedSessionBackgroundCommand(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        turnId: fixture.attempt!.turnId,
        executionGeneration: fixture.attempt!.executionGeneration,
        attemptId: fixture.attempt!.attemptId,
        processId: fixture.process.id,
        expected: retainedProcessSettlementIdentity(fixture.process),
        command: "sh",
      });
      // The turn ends. Nothing stops the shell: it is session-owned now.
      await closeTurnOwner(fixture, fixture.attempt!, "completed");
      const lease = await readLease(db, fixture.workspaceId, fixture.groupId);
      if (!lease) throw new Error("Expected lease");
      const retained = await durableProcess(fixture);
      expect(retained).toMatchObject({ state: "active", providerBackend: "local" });

      // The reaper reaches it from a session object of its own.
      expect(
        await probeRetainedProcessAtProvider(SETTINGS, lease, retained, "observe", async () => {}),
      ).toEqual({ status: "deferred", reason: "provider_running" });

      // A later turn finds it by the handle the model was given and drives it.
      const lookup = {
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        providerSessionId: shellId,
        providerBackend: "local",
      };
      expect(
        await findRunningSessionBackgroundProcess(db, {
          ...lookup,
          providerInstanceId: "another-workspace",
          leaseEpoch: 7,
        }),
      ).toBeNull();
      expect(
        await findRunningSessionBackgroundProcess(db, { ...lookup, providerBackend: "docker" }),
      ).toBeNull();
      const later = await localClient.resumeExact(structuredClone(box.state));
      const owner = {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
      };
      const laterTurn = new RoutingSandboxSession({
        defaultResolved: {
          session: later as never,
          sandboxId: null,
          kind: "local",
          leaseEpoch: 7,
          providerInstanceId: root,
        },
        readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
        resolveActiveBackend: async () => ({
          session: later as never,
          sandboxId: null,
          kind: "local",
        }),
        findSessionProcess: async (providerSessionId) => {
          const found = await findRunningSessionBackgroundProcess(db, {
            ...lookup,
            providerSessionId,
            providerInstanceId: root,
            leaseEpoch: 7,
          });
          return found
            ? {
                process: { id: found.id, providerSessionId: found.providerSessionId },
                backend: {
                  sandboxId: null,
                  leaseEpoch: found.leaseEpoch,
                  providerInstanceId: found.providerInstanceId,
                  activeEpoch: found.routeEpoch,
                },
              }
            : null;
        },
        beforeProcessMutation: async ({ op, process }) =>
          await advanceWorkspaceGenerationForRetainedProcess(db, {
            ...owner,
            processId: process.id,
            operation: op,
            captureWaitMs: 1_000,
          }),
        afterProcessMutation: async ({ op, process, admission, outcome }) => {
          await verifyRetainedProcessMutationSettlement(db, {
            ...owner,
            processId: process.id,
            admission: admission as never,
            operation: op,
            outcome,
          });
        },
      });
      const driven = await laterTurn.writeStdin({
        sessionId: shellId,
        chars: "echo from-later-turn; exit 3\n",
        yieldTimeMs: 2_000,
      });
      expect(driven).toContain("from-later-turn");
      // The shell may already report its exit within this read.
      expect(driven).toMatch(
        new RegExp(`Process (exited with code 3|running with session ID ${shellId})`),
      );

      // The reaper then proves the exit the later turn caused.
      expect(
        await probeRetainedProcessAtProvider(SETTINGS, lease, retained, "observe", async () => {}),
      ).toMatchObject({ status: "proved", proof: { outcome: "exited", exitCode: 3 } });

      // An explicit stop reaches a session-owned command through the supervisor.
      const server = handleOf(await box.execCommand({ cmd: "sleep 600", yieldTimeMs: 200 }));
      expect(server).toBeGreaterThanOrEqual(1_000_000);
      let stopped: unknown;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        stopped = await probeRetainedProcessAtProvider(
          SETTINGS,
          lease,
          { ...retained, providerSessionId: server },
          attempt === 0 ? "cancel" : "observe",
          async () => {},
        );
        if ((stopped as { status: string }).status === "proved") break;
      }
      expect(stopped).toMatchObject({ status: "proved", proof: { outcome: "exited" } });
    } finally {
      await box.close();
    }
  }, 120_000);

  test("rolling deploy: an older worker's reaper never claims a supervised local command", async () => {
    if (!available) throw new Error("PostgreSQL required for the mixed-version reaper regression");
    type LocalSession = {
      state: { workspaceRootPath: string };
      execCommand(args: Record<string, unknown>): Promise<string>;
      close(): Promise<void>;
    };
    type LocalClient = { create(manifest: Manifest): Promise<LocalSession> };
    const localClient = createSandboxClientForBackend("local", SETTINGS) as LocalClient;
    const box = await localClient.create(
      new Manifest({ environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }),
    );
    try {
      const root = box.state.workspaceRootPath;
      const started = await box.execCommand({ cmd: "sleep 600", yieldTimeMs: 200 });
      const handle = Number(/Process running with session ID (\d+)/.exec(started)?.[1]);
      // The worker derives the flag from the live session, as routing does.
      expect(isInSandboxSupervisedProcess(box, handle)).toBe(true);
      expect(isInSandboxSupervisedProcess(box, 71)).toBe(false);
      const resumeState = await serializeEstablishedSandboxEnvelope({
        client: localClient,
        session: box,
        sessionState: box.state,
        instanceId: root,
        backendId: "unix_local",
      } as never);
      if (!resumeState) throw new Error("Expected a resumable local envelope");
      const supervised = await promoteTurnProcess({
        providerSessionId: handle,
        backgroundCommand: "sleep 600",
        inSandboxSupervisor: isInSandboxSupervisedProcess(box, handle),
        box: { backend: "local", resumeBackendId: "unix_local", instanceId: root, resumeState },
      });
      await adoptManagedSessionBackgroundCommand(db, {
        accountId: supervised.accountId,
        workspaceId: supervised.workspaceId,
        sessionId: supervised.sessionId,
        turnId: supervised.attempt!.turnId,
        executionGeneration: supervised.attempt!.executionGeneration,
        attemptId: supervised.attempt!.attemptId,
        processId: supervised.process.id,
        expected: retainedProcessSettlementIdentity(supervised.process),
        command: "sleep 600",
      });
      await closeTurnOwner(supervised, supervised.attempt!, "completed");
      // A process an older worker could also reach keeps the original version.
      const legacy = await promoteTurnProcess({ outcome: "completed" });
      const versions = await admin<{ id: string; reconciler_version: number }[]>`
        select id, reconciler_version from sandbox_retained_processes
        where id in (${supervised.process.id}, ${legacy.process.id})`;
      expect(Object.fromEntries(versions.map((row) => [row.id, row.reconciler_version]))).toEqual({
        [supervised.process.id]: 2,
        [legacy.process.id]: 1,
      });

      // An older worker still calls the three-argument claim it was built with.
      // It keeps reconciling the rows it understands, but is never handed the
      // supervised command, so it can never probe its own memory for it and
      // settle a live command as lost.
      const oldReaperClaim = async () =>
        (
          await db.execute<{ process_id: string }>(sql`
            select process_id from opengeni_private.claim_terminal_retained_processes(
              ${crypto.randomUUID()}::uuid, 100::integer, 0::bigint
            )`)
        ).map((row) => row.process_id);
      const oldClaims = await oldReaperClaim();
      expect(oldClaims).toContain(legacy.process.id);
      expect(oldClaims).not.toContain(supervised.process.id);
      expect(await durableProcess(supervised)).toMatchObject({
        state: "active",
        reconcileClaimId: null,
      });

      // A newer worker running next to it claims and reaches the command.
      const newClaims = await claimTerminalRetainedProcesses(db, {
        claimId: crypto.randomUUID(),
        limit: 100,
        claimTtlMs: 0,
      });
      expect(newClaims.map((claim) => claim.process.id)).toContain(supervised.process.id);
      const lease = await readLease(db, supervised.workspaceId, supervised.groupId);
      if (!lease) throw new Error("Expected lease");
      const retained = await durableProcess(supervised);
      expect(
        await probeRetainedProcessAtProvider(SETTINGS, lease, retained, "observe", async () => {}),
      ).toEqual({ status: "deferred", reason: "provider_running" });
      // Repeated old-reaper passes, including after the newer claim expires,
      // still never return it.
      expect(await oldReaperClaim()).not.toContain(supervised.process.id);
      expect(await durableProcess(supervised)).toMatchObject({ state: "active" });
      await expect(
        (async () =>
          await db.execute(sql`
            select * from opengeni_private.claim_terminal_retained_processes(
              ${crypto.randomUUID()}::uuid, 1::integer, 0::bigint, 0::integer
            )`))(),
      ).rejects.toThrow();

      let stopped: unknown;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        stopped = await probeRetainedProcessAtProvider(
          SETTINGS,
          lease,
          retained,
          attempt === 0 ? "cancel" : "observe",
          async () => {},
        );
        if ((stopped as { status: string }).status === "proved") break;
      }
      expect(stopped).toMatchObject({ status: "proved", proof: { outcome: "exited" } });
    } finally {
      await box.close();
    }
  }, 120_000);

  test("a Stop of a supervised local command that ignores TERM settles in one reaper pass", async () => {
    if (!available) throw new Error("PostgreSQL required for the supervised stop regression");
    type LocalSession = {
      state: { workspaceRootPath: string };
      execCommand(args: Record<string, unknown>): Promise<string>;
      close(): Promise<void>;
    };
    type LocalClient = { create(manifest: Manifest): Promise<LocalSession> };
    const localClient = createSandboxClientForBackend("local", SETTINGS) as LocalClient;
    const box = await localClient.create(
      new Manifest({ environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }),
    );
    try {
      const root = box.state.workspaceRootPath;
      // A command that survives TERM ends only at the supervisor's KILL.
      const command = "trap '' TERM; while :; do sleep 1; done";
      const started = await box.execCommand({ cmd: command, yieldTimeMs: 200 });
      const handle = Number(/Process running with session ID (\d+)/.exec(started)?.[1]);
      const resumeState = await serializeEstablishedSandboxEnvelope({
        client: localClient,
        session: box,
        sessionState: box.state,
        instanceId: root,
        backendId: "unix_local",
      } as never);
      if (!resumeState) throw new Error("Expected a resumable local envelope");
      const supervised = await promoteTurnProcess({
        providerSessionId: handle,
        backgroundCommand: command,
        inSandboxSupervisor: isInSandboxSupervisedProcess(box, handle),
        box: { backend: "local", resumeBackendId: "unix_local", instanceId: root, resumeState },
      });
      await adoptManagedSessionBackgroundCommand(db, {
        accountId: supervised.accountId,
        workspaceId: supervised.workspaceId,
        sessionId: supervised.sessionId,
        turnId: supervised.attempt!.turnId,
        executionGeneration: supervised.attempt!.executionGeneration,
        attemptId: supervised.attempt!.attemptId,
        processId: supervised.process.id,
        expected: retainedProcessSettlementIdentity(supervised.process),
        command,
      });
      await closeTurnOwner(supervised, supervised.attempt!, "completed");
      const lease = await readLease(db, supervised.workspaceId, supervised.groupId);
      if (!lease) throw new Error("Expected lease");
      const retained = await durableProcess(supervised);

      // The one cancelling probe waits through the KILL escalation, so the
      // Stop settles in this pass instead of after a reconciliation backoff.
      const startedAt = Date.now();
      const stopped = await probeRetainedProcessAtProvider(
        SETTINGS,
        lease,
        retained,
        "cancel",
        async () => {},
      );
      expect(stopped).toMatchObject({ status: "proved" });
      expect(Date.now() - startedAt).toBeLessThan(RETAINED_PROCESS_STOP_SETTLE_WAIT_MS + 3_000);
    } finally {
      await box.close();
    }
  }, 120_000);

  test("running and terminal reaper output is retained without observing completion", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed", backgroundCommand: "work" });
    const identity = {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      commandId: fixture.process.id,
    };
    await runReaper(async (_settings, _lease, process, mode, capture) => {
      expect(process.id).toBe(fixture.process.id);
      expect(mode).toBe("observe");
      await capture?.(
        `Process running with session ID ${process.providerSessionId}\n\nOutput:\nprogress\n`,
        "running-reaper-chunk",
      );
      return { status: "deferred", reason: "provider_running" };
    });
    const running = await readSessionBackgroundCommandOutput(db, identity);
    expect(running.chunks.map((item) => item.chunk).join("")).toBe("progress\n");
    expect(running.completionObservedAt).toBeNull();
    await admin`update sandbox_retained_processes set reconcile_after=now() where id=${fixture.process.id}`;
    await runReaper(async (_settings, _lease, _process, _mode, capture) => {
      await capture?.("Process exited with code 0\n\nOutput:\ndone\n", "terminal-reaper-chunk");
      return {
        status: "proved",
        proof: { outcome: "exited", exitCode: 0, reason: "provider_exit_banner" },
      };
    });
    const [command] =
      await admin`select completion_observed_at from session_background_commands where id=${fixture.process.id}`;
    expect(command!.completion_observed_at).toBeNull();
    const terminal = await readSessionBackgroundCommandOutput(db, {
      ...identity,
      cursor: running.nextCursor,
    });
    expect(terminal.chunks.map((item) => item.chunk).join("")).toBe("done\n");
    expect(terminal.terminal).toBe(true);
  }, 60_000);

  test("managed process retention does not background until exact-attempt adoption", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess();

    expect(
      await listSessionBackgroundCommands(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
      }),
    ).toEqual([]);

    const adopt = () =>
      adoptManagedSessionBackgroundCommand(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        turnId: fixture.attempt.turnId,
        executionGeneration: fixture.attempt.executionGeneration,
        attemptId: fixture.attempt.attemptId,
        processId: fixture.process.id,
        expected: retainedProcessSettlementIdentity(fixture.process),
        command: "sleep 60",
      });
    await adopt();
    await adopt();

    const commands = await listSessionBackgroundCommands(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      id: fixture.process.id,
      provider: "managed",
      state: "running",
    });
  });

  test("lost legacy observation after turn completion recovers background ownership and admits the next turn", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ routerCommand: true });
    const originalCommand = await getRetainedProviderCommand(db, {
      ...fixture,
      processId: fixture.process.id,
    });
    const attempt = fixture.attempt!;
    await applySessionTurnSettlement(db, fixture.workspaceId, {
      sessionId: fixture.sessionId,
      turnId: attempt.turnId,
      triggerEventId: attempt.triggerEventId,
      attemptId: attempt.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "done" } }],
    });
    await addSessionSystemUpdate(db, {
      ...fixture,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: crypto.randomUUID(),
      summary: "Child finished",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
    });
    expect(await peekSessionWork(db, fixture.workspaceId, fixture.sessionId)).toMatchObject({
      kind: "cancellation-wait",
    });
    let probes = 0;
    await runReaper(async () => {
      probes++;
      throw new Error("Original command observation unavailable");
    });
    expect(probes).toBe(1);
    const commands = await listSessionBackgroundCommands(db, fixture);
    expect(commands).toEqual([
      expect.objectContaining({ id: fixture.process.id, state: "running" }),
    ]);
    expect(commands[0]!.commandPreview).toContain("outcome unknown");
    expect(await settlementProjection(fixture)).toMatchObject({
      processState: "active",
      processExitCode: null,
      admissionOutcome: "retained",
      admissionSettled: false,
      processHolders: 1,
    });
    expect(
      await getRetainedProviderCommand(db, { ...fixture, processId: fixture.process.id }),
    ).toEqual(originalCommand);
    expect(await peekSessionWork(db, fixture.workspaceId, fixture.sessionId)).toEqual({
      kind: "runnable",
    });
    expect(
      (
        await claimSessionWorkForAttempt(db, fixture.workspaceId, {
          sessionId: fixture.sessionId,
          workflowId: `session-${fixture.sessionId}`,
          workflowRunId: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          dispatchId: crypto.randomUUID(),
          trigger: { kind: "next" },
        })
      ).action,
    ).toBe("claimed");
    const [wake] =
      await admin`select reason from session_workflow_wake_outbox where session_id=${fixture.sessionId}`;
    expect(wake?.reason).toBe("retained_command_background_recovery");
  }, 60_000);

  test("closed legacy command recovery rejects a stale claim and mismatched process, then is idempotent", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({
      routerCommand: true,
      outcome: "interrupted_recoverable",
    });
    const claimId = crypto.randomUUID();
    const claims = await claimTerminalRetainedProcesses(db, {
      claimId,
      limit: 100,
      claimTtlMs: 60_000,
    });
    const claim = claims.find((item) => item.process.id === fixture.process.id)!;
    expect(claim).toBeDefined();
    const input = {
      ...fixture,
      processId: fixture.process.id,
      expected: retainedProcessSettlementIdentity(claim.process),
      reconciliationClaimId: claim.claimId,
    };
    expect(
      await recoverManagedSessionBackgroundCommand(db, {
        ...input,
        reconciliationClaimId: crypto.randomUUID(),
      }),
    ).toBeNull();
    expect(
      await recoverManagedSessionBackgroundCommand(db, {
        ...input,
        expected: { ...input.expected, leaseEpoch: 8 },
      }),
    ).toBeNull();
    expect(await listSessionBackgroundCommands(db, fixture)).toEqual([]);
    const controlQueries: string[] = [];
    const dialect = new PgDialect();
    const observe = (database: Database): Database =>
      new Proxy(database, {
        get(target, property, receiver) {
          if (property === "transaction")
            return (run: (tx: Database) => Promise<unknown>, config?: unknown) =>
              target.transaction((tx) => run(observe(tx)), config as never);
          if (property === "execute")
            return (query: Parameters<Database["execute"]>[0]) => {
              controlQueries.push(
                typeof query === "string" ? query : dialect.sqlToQuery(query.getSQL()).sql,
              );
              return target.execute(query);
            };
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    expect(await recoverManagedSessionBackgroundCommand(observe(db), input)).toMatchObject({
      id: fixture.process.id,
      state: "running",
    });
    expect(
      controlQueries.filter(
        (query) =>
          /count\s*\(/i.test(query) &&
          /session_background_commands|session_attempt_interruptions/i.test(query),
      ),
    ).toEqual([]);
    expect(await recoverManagedSessionBackgroundCommand(db, input)).toBeNull();
    expect(await listSessionBackgroundCommands(db, fixture)).toHaveLength(1);
  }, 60_000);

  test.each([false, true])(
    "background recovery preserves cancellation intent (paused=%s)",
    async (paused) => {
      if (!available) return;
      const fixture = await promoteTurnProcess({ routerCommand: true });
      if (paused)
        await withWorkspaceSessionActivityRls(db, fixture.workspaceId, (tx) =>
          mutateSessionControlInTransaction(tx, {
            accountId: fixture.accountId,
            workspaceId: fixture.workspaceId,
            sessionId: fixture.sessionId,
            actor: { type: "human", subjectId: "user:test-owner" },
            operationKey: crypto.randomUUID(),
            action: "pause",
          }),
        );
      else
        await requestRetainedProcessCancellation(
          db,
          {
            ...fixture,
            processId: fixture.process.id,
          },
          "explicit_stop",
        );
      await closeTurnOwner(fixture, fixture.attempt!, "cancelled");
      let cancelProbes = 0;
      await runReaper(async (_settings, _lease, _process, mode) => {
        expect(mode).toBe("cancel");
        cancelProbes++;
        return { status: "deferred", reason: "provider_error" };
      });
      expect(cancelProbes).toBe(1);
      expect(await listSessionBackgroundCommands(db, fixture)).toEqual([
        expect.objectContaining({ state: "stopping" }),
      ]);
      const control = await withWorkspaceSessionActivityRls(db, fixture.workspaceId, (tx) =>
        evaluateSessionControl(tx, fixture.workspaceId, fixture.sessionId),
      );
      expect(control.state).toBe(paused ? "paused" : "active");
      expect((await durableProcess(fixture)).state).toBe("active");
    },
    60_000,
  );

  test.each([false, true])(
    "background recovery refuses a live owner or supervised command (supervised=%s)",
    async (supervised) => {
      if (!available) return;
      const fixture = await promoteTurnProcess({
        routerCommand: true,
        supervised,
        ...(supervised ? { outcome: "interrupted_recoverable" as const } : {}),
      });
      const claimId = crypto.randomUUID();
      await admin`update sandbox_retained_processes set reconcile_claim_id=${claimId}, reconcile_claimed_at=now() where id=${fixture.process.id}`;
      expect(
        await recoverManagedSessionBackgroundCommand(db, {
          ...fixture,
          processId: fixture.process.id,
          expected: retainedProcessSettlementIdentity(fixture.process),
          reconciliationClaimId: claimId,
        }),
      ).toBeNull();
      expect(await listSessionBackgroundCommands(db, fixture)).toEqual([]);
      expect((await durableProcess(fixture)).state).toBe("active");
      if (supervised) {
        // This synthetic fixture reserved the invocation but never launched it.
        const scope = { ...fixture, processId: fixture.process.id };
        const command = await getRetainedProviderCommand(db, scope);
        if (command?.kind !== "modal-router-v1") throw new Error("Expected router command");
        await rejectRetainedSupervisedLaunch(db, scope, command);
      }
    },
    60_000,
  );

  test("a retained command that finishes during foreground waiting creates no background input", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess();

    const settled = await settleRetainedProcess(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected: retainedProcessSettlementIdentity(fixture.process),
      outcome: "exited",
      exitCode: 0,
      reason: "provider_exit_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });

    expect(settled.backgroundCommandEvents).toEqual([]);
    expect(
      await listSessionBackgroundCommands(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
      }),
    ).toEqual([]);
  });

  test("Pause between retention and receipt adoption fences session ownership", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess();
    await withWorkspaceSessionActivityRls(
      db,
      fixture.workspaceId,
      async (scopedDb) =>
        await mutateSessionControlInTransaction(scopedDb, {
          accountId: fixture.accountId,
          workspaceId: fixture.workspaceId,
          sessionId: fixture.sessionId,
          actor: { type: "human", subjectId: "user:test-owner" },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
    );

    await expect(
      adoptManagedSessionBackgroundCommand(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        turnId: fixture.attempt.turnId,
        executionGeneration: fixture.attempt.executionGeneration,
        attemptId: fixture.attempt.attemptId,
        processId: fixture.process.id,
        expected: retainedProcessSettlementIdentity(fixture.process),
        command: "sleep 60",
      }),
    ).rejects.toBeInstanceOf(SessionBackgroundCommandAdoptionFencedError);
    expect(
      await listSessionBackgroundCommands(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
      }),
    ).toEqual([]);
  });

  test.each([false, true])(
    "Pause before managed adoption preserves cleanup authority (provider locator: %s)",
    async (withProviderCommand) => {
      if (!available) return;
      const ids = await freshWorkspace();
      const attempt = await freshTurn(ids);
      const { instanceId } = await insertWarmLease(ids, {
        sessionId: attempt.sessionId,
        holderId: attempt.holderId,
        holderKind: "turn",
      });
      const operation = `retainedProcessPaused-${crypto.randomUUID()}`;
      const admission = await advanceWorkspaceGeneration(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: attempt.attemptId,
        holderId: attempt.holderId,
        sandboxGroupId: ids.groupId,
        expectedEpoch: 7,
        expectedInstanceId: instanceId,
        operation,
      });
      await withWorkspaceSessionActivityRls(
        db,
        ids.workspaceId,
        async (scopedDb) =>
          await mutateSessionControlInTransaction(scopedDb, {
            accountId: ids.accountId,
            workspaceId: ids.workspaceId,
            sessionId: attempt.sessionId,
            actor: { type: "human", subjectId: "user:test-owner" },
            operationKey: crypto.randomUUID(),
            action: "pause",
          }),
      );

      const processId = crypto.randomUUID();
      let fenced: SandboxRetainedProcessPromotionFencedError | null = null;
      const providerCommand: SandboxProviderCommand | null = withProviderCommand
        ? {
            kind: "modal-router-v1",
            sandboxId: instanceId,
            taskId: "ta-test",
            execId: crypto.randomUUID(),
            streams: {
              stdout: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
              stderr: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
            },
          }
        : null;
      try {
        await retainWorkspaceProviderCommand(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          processId,
          providerSessionId: 72,
          providerCommand,
          admissionId: admission.id,
          admittedWorkspaceGeneration: admission.workspaceGeneration,
          operation,
          providerBinding: MODAL_PROVIDER_BINDING,
          backgroundCommand: { commandId: processId, command: "sleep 60" },
          owner: {
            kind: "turn",
            turnId: attempt.turnId,
            executionGeneration: attempt.executionGeneration,
            attemptId: attempt.attemptId,
            holderId: attempt.holderId,
            sandboxGroupId: ids.groupId,
            expectedEpoch: 7,
            expectedInstanceId: instanceId,
          },
        });
      } catch (error) {
        if (!(error instanceof SandboxRetainedProcessPromotionFencedError)) throw error;
        fenced = error;
      }

      expect(fenced?.process).toMatchObject({ id: processId, state: "active" });
      expect(
        await getRetainedProviderCommand(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
          processId,
        }),
      ).toEqual(providerCommand);
      expect(
        await listSessionBackgroundCommands(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: attempt.sessionId,
        }),
      ).toHaveLength(0);
    },
  );

  test("session-owned cancellation is interrupted and settled with the process", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({
      outcome: "completed",
      backgroundCommand: "bun test --watch",
    });
    const cancellation = await requestSessionBackgroundCommandCancellation(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      commandId: fixture.process.id,
      subjectId: "user:test-owner",
    });
    expect(cancellation).toMatchObject({ accepted: true, command: { state: "stopping" } });

    let observedMode: "observe" | "cancel" | undefined;
    await runReaper(async (_settings, _lease, process, mode) => {
      expect(process.id).toBe(fixture.process.id);
      observedMode = mode;
      return {
        status: "proved",
        proof: { outcome: "exited", exitCode: 130, reason: "provider_exit_banner" },
      };
    });

    expect(observedMode).toBe("cancel");
    expect(await settlementProjection(fixture)).toMatchObject({
      processState: "exited",
      processExitCode: 130,
      processHolders: 0,
    });
    const commands = await listSessionBackgroundCommands(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
    });
    expect(commands[0]).toMatchObject({
      id: fixture.process.id,
      state: "exited",
      exitCode: 130,
      settlementReason: "provider_exit_banner",
    });
    // The agent learns the command was stopped, not that it failed or (for a
    // terminal wrapper that exits 0 on a stop) that it completed successfully.
    const updates = await admin<{ classification: string; summary: string }[]>`
      select classification, summary from session_system_updates
      where session_id = ${fixture.sessionId} and source_id = ${fixture.process.id}
        and kind = 'background_command_result'`;
    expect(updates).toEqual([
      { classification: "info", summary: "`bun test --watch` was stopped." },
    ]);
  });

  test.each([true, false])(
    "an unsupervised stopping command hands its process-group marker to the cancelling probe (marker: %s)",
    async (withMarker) => {
      if (!available) return;
      // Pause, terminal Cancel and an explicit stop all move an adopted
      // command to `stopping`. Without a supervisor, only the wrapper's marker
      // lets the reconciler stop a command that ignores INT/TERM.
      const fixture = await promoteTurnProcess();
      const marker = `/tmp/opengeni-turn-shell/${crypto.randomUUID()}`;
      await adoptManagedSessionBackgroundCommand(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        turnId: fixture.attempt!.turnId,
        executionGeneration: fixture.attempt!.executionGeneration,
        attemptId: fixture.attempt!.attemptId,
        processId: fixture.process.id,
        expected: retainedProcessSettlementIdentity(fixture.process),
        command: "bash pause.sh",
        ...(withMarker ? { processGroupMarker: marker } : {}),
      });
      await closeTurnOwner(fixture, fixture.attempt!, "completed");
      expect(
        await requestSessionBackgroundCommandCancellation(db, {
          accountId: fixture.accountId,
          workspaceId: fixture.workspaceId,
          sessionId: fixture.sessionId,
          commandId: fixture.process.id,
          subjectId: "user:test-owner",
        }),
      ).toMatchObject({ accepted: true, command: { state: "stopping" } });

      const observed: { mode?: string; marker?: string | null } = {};
      await runReaper(async (_settings, _lease, process, mode, _c, _p, _b, processGroupMarker) => {
        expect(process.id).toBe(fixture.process.id);
        observed.mode = mode;
        observed.marker = processGroupMarker;
        return {
          status: "proved",
          proof: { outcome: "exited", exitCode: 137, reason: "provider_exit_banner" },
        };
      });
      expect(observed).toEqual({ mode: "cancel", marker: withMarker ? marker : null });
    },
  );

  test("a malformed process-group marker is dropped without failing adoption", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess();
    await adoptManagedSessionBackgroundCommand(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      turnId: fixture.attempt!.turnId,
      executionGeneration: fixture.attempt!.executionGeneration,
      attemptId: fixture.attempt!.attemptId,
      processId: fixture.process.id,
      expected: retainedProcessSettlementIdentity(fixture.process),
      command: "sleep 60",
      processGroupMarker: "relative/opengeni-turn-shell/x'; rm -rf /",
    });
    const rows = await admin<{ state: string; marker: string | null }[]>`
      select state, process_group_marker as marker from session_background_commands
      where retained_process_id = ${fixture.process.id}`;
    expect(rows).toEqual([{ state: "running", marker: null }]);
  });

  test("a retained process-group stop succeeds only when the helper proves the group absent", async () => {
    const marker = `/tmp/opengeni-turn-shell/${crypto.randomUUID()}`;
    const commands: Array<{ cmd: string; yieldTimeMs?: number }> = [];
    const session = (exitCode: number | "throw") => ({
      execCommand: async (args: { cmd: string; yieldTimeMs?: number }) => {
        commands.push(args);
        if (exitCode === "throw") throw new Error("exec unavailable");
        return `Process exited with code ${exitCode}\nOutput:\n`;
      },
    });
    expect(await stopRetainedProcessGroup(session(0), marker)).toBe(true);
    // A missing marker is not a stop: the group may live on without it.
    expect(await stopRetainedProcessGroup(session(74), marker)).toBe(false);
    expect(await stopRetainedProcessGroup(session(75), marker)).toBe(false);
    expect(await stopRetainedProcessGroup(session(76), marker)).toBe(false);
    expect(await stopRetainedProcessGroup(session("throw"), marker)).toBe(false);
    expect(commands).toHaveLength(5);
    // The reconciler gives TERM the same grace as a supervised stop and waits
    // long enough for it.
    expect(commands[0]!.cmd).toBe(
      processGroupStopCommand(marker, { termGraceMs: RETAINED_PROCESS_GROUP_TERM_GRACE_MS }),
    );
    expect(RETAINED_PROCESS_GROUP_TERM_GRACE_MS).toBe(5_000);
    expect(commands[0]!.yieldTimeMs).toBeGreaterThan(RETAINED_PROCESS_GROUP_TERM_GRACE_MS);
    expect(await stopRetainedProcessGroup(session(0), "/tmp/opengeni-turn-shell/../x")).toBe(false);
    expect(await stopRetainedProcessGroup({}, marker)).toBe(false);
    expect(commands).toHaveLength(5);
  });

  test("a cancelling probe stops an unsupervised command's process group before its read", async () => {
    const marker = `/tmp/opengeni-turn-shell/${crypto.randomUUID()}`;
    const fakeSession = (input: { supervisedCancel: boolean; stopExit: number }) => {
      const calls = { supervisedCancels: 0, execs: [] as string[] };
      return {
        calls,
        session: {
          cancelSupervisedCommand: async () => {
            calls.supervisedCancels += 1;
            return input.supervisedCancel;
          },
          execCommand: async (args: { cmd: string }) => {
            calls.execs.push(args.cmd);
            return `Process exited with code ${input.stopExit}\nOutput:\n`;
          },
        },
      };
    };
    const stop = async (
      session: ReturnType<typeof fakeSession>["session"],
      overrides: Partial<Parameters<typeof stopRetainedProcessBeforeRead>[1]> = {},
    ) =>
      await stopRetainedProcessBeforeRead(session, {
        mode: "cancel",
        providerSessionId: 71,
        providerDeadline: false,
        processGroupMarker: marker,
        budgetUntil: Infinity,
        ...overrides,
      });

    // Unsupervised, with a marker: the group stop runs, and its proof lets the
    // read wait for the exit.
    const unsupervised = fakeSession({ supervisedCancel: false, stopExit: 0 });
    expect(await stop(unsupervised.session)).toEqual({
      supervisedCancelled: false,
      groupStopped: true,
      readWaitMs: RETAINED_PROCESS_STOP_SETTLE_WAIT_MS,
    });
    expect(unsupervised.calls.execs).toEqual([
      processGroupStopCommand(marker, { termGraceMs: RETAINED_PROCESS_GROUP_TERM_GRACE_MS }),
    ]);

    // A missing marker or a live group is no stop: the read stays short.
    for (const stopExit of [74, 75, 76]) {
      const failed = fakeSession({ supervisedCancel: false, stopExit });
      expect(await stop(failed.session)).toMatchObject({ groupStopped: false, readWaitMs: 1_000 });
      expect(failed.calls.execs).toHaveLength(1);
    }

    // A supervised cancellation never runs the marker stop.
    const supervised = fakeSession({ supervisedCancel: true, stopExit: 0 });
    expect(await stop(supervised.session)).toEqual({
      supervisedCancelled: true,
      groupStopped: false,
      readWaitMs: RETAINED_PROCESS_STOP_SETTLE_WAIT_MS,
    });
    expect(supervised.calls.execs).toEqual([]);

    // Observation and markerless commands never signal anything.
    const observed = fakeSession({ supervisedCancel: false, stopExit: 0 });
    expect(await stop(observed.session, { mode: "observe" })).toMatchObject({ readWaitMs: 1_000 });
    expect(await stop(observed.session, { processGroupMarker: null })).toMatchObject({
      groupStopped: false,
      readWaitMs: 1_000,
    });
    expect(observed.calls).toEqual({ supervisedCancels: 1, execs: [] });

    // A stop that could overrun the sweep's budget waits for the next sweep.
    const late = fakeSession({ supervisedCancel: false, stopExit: 0 });
    expect(await stop(late.session, { budgetUntil: Date.now() + 1_000 })).toEqual({
      supervisedCancelled: false,
      groupStopped: false,
      readWaitMs: 1_000,
    });
    expect(late.calls.execs).toEqual([]);
  });

  test("command-result failure rolls back retained-process settlement and retries proof without replay", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({
      outcome: "completed",
      backgroundCommand: "bun test --watch",
    });
    const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const functionName = `fail_command_settlement_${suffix}`;
    const triggerName = `fail_command_settlement_${suffix}`;
    expect(
      await listSessionBackgroundCommands(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
      }),
    ).toEqual([expect.objectContaining({ id: fixture.process.id, state: "running" })]);
    await admin.unsafe(`
      create function ${functionName}() returns trigger language plpgsql as $$
      begin
        raise exception 'forced command settlement failure';
      end
      $$;
      create trigger ${triggerName}
      before update on session_background_commands
      for each row execute function ${functionName}();
    `);

    let settlementFailure: unknown;
    try {
      await settleRetainedProcess(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        processId: fixture.process.id,
        expected: retainedProcessSettlementIdentity(fixture.process),
        outcome: "exited",
        exitCode: 0,
        reason: "provider_exit_banner",
        idleGraceMs: SETTINGS.sandboxIdleGraceMs,
      });
    } catch (error) {
      settlementFailure = error;
    } finally {
      await admin.unsafe(`
        drop trigger if exists ${triggerName} on session_background_commands;
        drop function if exists ${functionName}();
      `);
    }
    expect(settlementFailure).toBeInstanceOf(Error);
    const failureMessages: string[] = [];
    let currentFailure: unknown = settlementFailure;
    while (currentFailure instanceof Error) {
      failureMessages.push(currentFailure.message);
      currentFailure = currentFailure.cause;
    }
    expect(failureMessages.join("\n")).toContain("forced command settlement failure");

    expect(await settlementProjection(fixture)).toMatchObject({
      processState: "active",
      admissionOutcome: "retained",
      admissionSettled: false,
      processHolders: 1,
    });
    expect(
      await listSessionBackgroundCommands(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
      }),
    ).toEqual([expect.objectContaining({ id: fixture.process.id, state: "running" })]);

    const settled = await settleRetainedProcess(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected: retainedProcessSettlementIdentity(fixture.process),
      outcome: "exited",
      exitCode: 0,
      reason: "provider_exit_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    expect(settled.settled).toBe(true);
    expect(settled.backgroundCommandEvents.map((event) => event.type)).toEqual([
      "session.command.finished",
      "system.update.pending",
    ]);
    const replay = await settleRetainedProcess(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected: retainedProcessSettlementIdentity(settled.process),
      outcome: "exited",
      exitCode: 0,
      reason: "provider_exit_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    expect(replay).toMatchObject({ settled: false, backgroundCommandEvents: [] });
  });

  test("classifies only exact provider exit/loss banners and defers running or malformed output", () => {
    expect(
      classifyRetainedProcessPollResult(
        "Chunk ID: abc\nWall time: 0.05 seconds\nProcess exited with code 67\nOutput:\ndone",
        9,
      ),
    ).toEqual({
      status: "proved",
      proof: {
        outcome: "exited",
        exitCode: 67,
        reason: "provider_exit_banner",
      },
    });
    expect(classifyRetainedProcessPollResult("session not found: 9", 9)).toEqual({
      status: "proved",
      proof: {
        outcome: "lost",
        exitCode: null,
        reason: "provider_session_lost_banner",
      },
    });
    expect(
      classifyRetainedProcessPollResult(
        "Wall time: 0.001 seconds\nProcess exited with code 1\nOutput:\nwrite_stdin failed: session not found: 9",
        9,
      ),
    ).toEqual({
      status: "proved",
      proof: {
        outcome: "lost",
        exitCode: null,
        reason: "provider_session_lost_banner",
      },
    });
    expect(
      classifyRetainedProcessPollResult(
        "Process running with session ID 9\n\nOutput:\nstill working",
        9,
      ),
    ).toEqual({ status: "deferred", reason: "provider_running" });
    expect(classifyRetainedProcessPollResult("session not found: 10", 9)).toEqual({
      status: "deferred",
      reason: "provider_unknown",
    });
    expect(classifyRetainedProcessPollResult("Output:\nProcess exited with code 0", 9)).toEqual({
      status: "deferred",
      reason: "provider_unknown",
    });
    expect(classifyRetainedProcessPollResult({ exitCode: 0 }, 9)).toEqual({
      status: "deferred",
      reason: "provider_unknown",
    });
  });

  test("refuses provider proof when the resume envelope names a different instance", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    await admin`
      update sandbox_leases set resume_state = jsonb_set(
        resume_state,
        '{sessionState,providerState,sandboxId}',
        to_jsonb('different-provider-instance'::text)
      )
      where id = ${fixture.leaseId}`;
    const lease = await readLease(db, fixture.workspaceId, fixture.groupId);
    if (!lease) throw new Error("Expected retained-process lease");
    expect(
      await probeRetainedProcessAtProvider(SETTINGS, lease, await durableProcess(fixture)),
    ).toEqual({ status: "deferred", reason: "identity_mismatch" });
    expect(await settlementProjection(fixture)).toMatchObject({
      processState: "active",
      admissionOutcome: "retained",
      processHolders: 1,
    });
  });

  test("a terminal current Modal box binds and settles an unbound legacy process", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    await admin`
      update sandbox_retained_processes
      set provider_binding_key = null, provider_binding = null
      where id = ${fixture.process.id}`;

    let currentLeaseProbes = 0;
    let lifecycleProbes = 0;
    await runReaper(
      async () => {
        currentLeaseProbes += 1;
        throw new Error("a terminal lifecycle observation must settle without polling the process");
      },
      async (_settings, sandboxId, expectedProviderBindingKey) => {
        lifecycleProbes += 1;
        expect(sandboxId).toBe(fixture.process.providerInstanceId);
        expect(expectedProviderBindingKey).toBeNull();
        return {
          status: "terminated",
          exitCode: 137,
          providerBindingKey: MODAL_PROVIDER_BINDING.key,
          providerBinding: MODAL_PROVIDER_BINDING.binding,
        };
      },
    );

    expect(currentLeaseProbes).toBe(0);
    expect(lifecycleProbes).toBe(1);
    expect(await settlementProjection(fixture)).toMatchObject({
      processState: "lost",
      processReason: "provider_instance_terminated",
      admissionOutcome: "rejected",
      admissionSettled: true,
      processHolders: 0,
      refcount: 0,
      leaseEpoch: fixture.process.leaseEpoch,
      instanceId: fixture.process.providerInstanceId,
    });
    expect(await durableProcess(fixture)).toMatchObject({
      providerBindingKey: MODAL_PROVIDER_BINDING.key,
      providerBinding: MODAL_PROVIDER_BINDING.binding,
    });
  }, 60_000);

  test("an unbound legacy observer cannot strand deadline cancellation", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    await admin`update sandbox_retained_processes
      set provider_binding_key = null, provider_binding = null
      where id = ${fixture.process.id}`;
    await admin`update sandbox_leases
      set rotation_requested_at = now(), rotation_reason = 'provider_deadline'
      where id = ${fixture.leaseId}`;
    await runReaper(
      async () => {
        throw new Error("unbound command must be inspected before provider process probing");
      },
      async () => ({ status: "not_found" }),
    );
    expect(await durableProcess(fixture)).toMatchObject({
      state: "active",
      lastReconcileOutcome: "provider_binding_missing",
      cancellationRequestedAt: expect.any(String),
      deadlineCancellationRequestedAt: expect.any(String),
    });
  }, 60_000);

  test("deadline rotation records its own grace after an earlier explicit stop", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed", backgroundCommand: "work" });
    await admin`update sandbox_retained_processes set
      cancellation_requested_at = now() - interval '10 minutes',
      cancellation_reason = 'explicit_stop'
      where id = ${fixture.process.id}`;
    await admin`update sandbox_leases set rotation_requested_at = now(),
      rotation_reason = 'provider_deadline' where id = ${fixture.leaseId}`;
    let probes = 0;
    await runReaper(async (_settings, _lease, process, mode) => {
      probes += 1;
      expect(process.cancellationReason).toBe("explicit_stop");
      expect(mode).toBe("cancel");
      return { status: "deferred", reason: "provider_running" };
    });
    expect(probes).toBe(1);
    const upgraded = await durableProcess(fixture);
    expect(upgraded.cancellationReason).toBe("explicit_stop");
    expect(Date.now() - Date.parse(upgraded.deadlineCancellationRequestedAt!)).toBeLessThan(5_000);
  }, 60_000);

  test("deadline cancellation probes a stopping command without sending another stop", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed", backgroundCommand: "work" });
    await admin`update sandbox_retained_processes set
      cancellation_requested_at = now(), cancellation_reason = 'provider_deadline',
      deadline_cancellation_requested_at = now()
      where id = ${fixture.process.id}`;
    await admin`update session_background_commands set state = 'stopping',
      cancel_requested_at = now(), cancel_requested_by = 'test-user'
      where id = ${fixture.process.id}`;
    await admin`update sandbox_leases set rotation_requested_at = now(),
      rotation_reason = 'provider_deadline' where id = ${fixture.leaseId}`;
    let probes = 0;
    await runReaper(async (_settings, _lease, process, mode) => {
      probes += 1;
      expect(process.deadlineCancellationRequestedAt).not.toBeNull();
      expect(mode).toBe("observe");
      return { status: "deferred", reason: "provider_running" };
    });
    expect(probes).toBe(1);
  }, 60_000);

  test("a terminal historical Modal box settles its stale process holder after lease succession", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    await admin`
      update sandbox_leases set
        lease_epoch = lease_epoch + 1,
        instance_id = 'successor-modal-sandbox'
      where id = ${fixture.leaseId}`;
    await admin`
      update sandbox_retained_processes
      set provider_binding_key = null, provider_binding = null
      where id = ${fixture.process.id}`;

    let currentLeaseProbes = 0;
    let historicalProbes = 0;
    const observability = await runReaper(
      async () => {
        currentLeaseProbes += 1;
        return { status: "deferred", reason: "provider_unknown" };
      },
      async (_settings, sandboxId) => {
        historicalProbes += 1;
        expect(sandboxId).toBe(fixture.process.providerInstanceId);
        return {
          status: "terminated",
          exitCode: 137,
          providerBindingKey: MODAL_PROVIDER_BINDING.key,
          providerBinding: MODAL_PROVIDER_BINDING.binding,
        };
      },
    );

    expect(currentLeaseProbes).toBe(0);
    expect(historicalProbes).toBe(1);
    expect(await observability.prometheusMetrics()).toMatch(
      /opengeni_retained_process_reconciliation_total\{[^}]*outcome="settled_lost"[^}]*\} 1/,
    );
    expect(await settlementProjection(fixture)).toMatchObject({
      processState: "lost",
      processReason: "provider_instance_terminated",
      admissionOutcome: "rejected",
      admissionSettled: true,
      processHolders: 0,
      refcount: 0,
      leaseEpoch: fixture.process.leaseEpoch + 1,
      instanceId: "successor-modal-sandbox",
    });
    expect(await durableProcess(fixture)).toMatchObject({
      providerBindingKey: MODAL_PROVIDER_BINDING.key,
      providerBinding: MODAL_PROVIDER_BINDING.binding,
    });
  }, 60_000);

  test("a still-running historical Modal box remains unsettled after lease succession", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    await admin`
      update sandbox_leases set
        lease_epoch = lease_epoch + 1,
        instance_id = 'successor-modal-sandbox'
      where id = ${fixture.leaseId}`;
    await admin`
      update sandbox_retained_processes
      set provider_binding_key = null, provider_binding = null
      where id = ${fixture.process.id}`;

    await runReaper(
      async () => {
        throw new Error("current successor lease must not probe the historical process");
      },
      async () => ({
        status: "running",
        providerBindingKey: MODAL_PROVIDER_BINDING.key,
        providerBinding: MODAL_PROVIDER_BINDING.binding,
      }),
    );

    expect(await settlementProjection(fixture)).toMatchObject({
      processState: "active",
      admissionOutcome: "retained",
      admissionSettled: false,
      processHolders: 1,
      refcount: 1,
      leaseEpoch: fixture.process.leaseEpoch + 1,
      instanceId: "successor-modal-sandbox",
    });
    expect(await durableProcess(fixture)).toMatchObject({
      providerBindingKey: MODAL_PROVIDER_BINDING.key,
      providerBinding: MODAL_PROVIDER_BINDING.binding,
    });
  }, 60_000);

  test("NotFound cannot assign a Modal namespace to an unbound legacy process", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    await admin`
      update sandbox_leases set
        lease_epoch = lease_epoch + 1,
        instance_id = 'successor-modal-sandbox'
      where id = ${fixture.leaseId}`;
    await admin`
      update sandbox_retained_processes
      set provider_binding_key = null, provider_binding = null
      where id = ${fixture.process.id}`;

    await runReaper(
      async () => {
        throw new Error("current successor lease must not probe the historical process");
      },
      async () => ({
        status: "not_found",
        providerBindingKey: MODAL_PROVIDER_BINDING.key,
        providerBinding: MODAL_PROVIDER_BINDING.binding,
      }),
    );

    expect(await settlementProjection(fixture)).toMatchObject({
      processState: "active",
      admissionOutcome: "retained",
      admissionSettled: false,
      processHolders: 1,
      refcount: 1,
      leaseEpoch: fixture.process.leaseEpoch + 1,
      instanceId: "successor-modal-sandbox",
    });
    expect(await durableProcess(fixture)).toMatchObject({
      providerBindingKey: null,
      providerBinding: null,
      lastReconcileOutcome: "provider_binding_missing",
    });
  }, 60_000);

  test("unavailable Modal process observation remains visible and cannot release its holder", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed", backgroundCommand: "work" });
    await admin`
      update sandbox_retained_processes set
        reconcile_attempts = ${RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS - 1},
        reconcile_after = now()
      where id = ${fixture.process.id}`;
    const before = await settlementProjection(fixture);
    const observability = await runReaper(async () => ({
      status: "deferred",
      reason: "process_observation_unavailable",
    }));
    expect(await durableProcess(fixture)).toMatchObject({
      state: "active",
      lastReconcileOutcome: "quarantined_process_observation_unavailable",
      reconcileProofOutcome: null,
      reconcileClaimId: null,
    });
    expect(await settlementProjection(fixture)).toEqual(before);
    expect(await observability.prometheusMetrics()).toContain(
      'outcome="quarantined_process_observation_unavailable"',
    );
    // Quarantine is only a probe schedule: exact owner exit proof still wins now.
    const current = await durableProcess(fixture);
    const settled = await settleRetainedProcess(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected: retainedProcessSettlementIdentity(current),
      outcome: "exited",
      exitCode: 0,
      reason: "provider_exit_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    expect(settled.process.state).toBe("exited");
    expect(settled.process.exitCode).toBe(0);
  }, 60_000);

  test("repeated missing Modal binding is quarantined without releasing its blocker", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    await admin`
      update sandbox_leases set
        lease_epoch = lease_epoch + 1,
        instance_id = 'successor-modal-sandbox'
      where id = ${fixture.leaseId}`;
    await admin`
      update sandbox_retained_processes set
        provider_binding_key = null,
        provider_binding = null,
        reconcile_attempts = ${RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS - 1},
        reconcile_after = now()
      where id = ${fixture.process.id}`;
    const before = await settlementProjection(fixture);
    const startedAt = Date.now();

    const observability = await runReaper(
      async () => {
        throw new Error("successor lease must not probe the historical process");
      },
      async () => ({
        status: "not_found",
        providerBindingKey: MODAL_PROVIDER_BINDING.key,
        providerBinding: MODAL_PROVIDER_BINDING.binding,
      }),
    );

    const process = await durableProcess(fixture);
    expect(process).toMatchObject({
      state: "active",
      providerBindingKey: null,
      providerBinding: null,
      reconcileClaimId: null,
      reconcileAttempts: RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS,
      lastReconcileOutcome: "quarantined_provider_binding_missing",
      reconcileProofOutcome: null,
    });
    expect(new Date(process.reconcileAfter).getTime()).toBeGreaterThanOrEqual(
      startedAt + RETAINED_PROCESS_BINDING_QUARANTINE_RETRY_MS - 5_000,
    );
    expect(await settlementProjection(fixture)).toEqual(before);
    expect(await observability.prometheusMetrics()).toMatch(
      /opengeni_retained_process_reconciliation_total\{[^}]*outcome="quarantined_binding_missing"[^}]*\} 1/,
    );
  }, 60_000);

  test("claims every closed terminal/recovery attempt and direct owner, but not a live attempt", async () => {
    if (!available) return;
    const expected = new Map<string, string>();
    for (const outcome of Object.keys(ownerTurnStatus) as ClosedAttemptOutcome[]) {
      const fixture = await promoteTurnProcess({ outcome });
      expected.set(fixture.process.id, outcome);
    }
    const direct = await promoteDirectProcess();
    expected.set(direct.process.id, "direct");
    const active = await promoteTurnProcess();

    const claims = await claimTerminalRetainedProcesses(db, {
      claimId: crypto.randomUUID(),
      limit: 100,
      claimTtlMs: 300_000,
    });
    const selected = claims.filter((claim) => expected.has(claim.process.id));
    expect(selected).toHaveLength(expected.size);
    expect(claims.some((claim) => claim.process.id === active.process.id)).toBe(false);
    for (const claim of selected) {
      const expectedOutcome = expected.get(claim.process.id)!;
      if (expectedOutcome === "direct") {
        expect(claim.ownerState).toBe("direct");
        expect(claim.ownerAttemptOutcome).toBeNull();
      } else {
        expect(claim.ownerAttemptOutcome).toBe(expectedOutcome);
      }
    }
  }, 60_000);

  test("does not reconcile a direct process until its exact request holder closes", async () => {
    if (!available) return;
    const fixture = await promoteDirectProcess({ releaseOwner: false });

    const activeClaims = await claimTerminalRetainedProcesses(db, {
      claimId: crypto.randomUUID(),
      limit: 100,
      claimTtlMs: 300_000,
    });
    expect(activeClaims.some((claim) => claim.process.id === fixture.process.id)).toBe(false);
    expect(await countActiveRetainedProcessesByOwnerState(db)).toContainEqual({
      ownerState: "direct",
      activeCount: 1,
      terminalOwnerCount: 0,
    });

    await releaseLeaseHolder(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sandboxGroupId: fixture.groupId,
      kind: "direct",
      holderId: fixture.directOwner!.holderId,
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    await admin`
      update sandbox_retained_processes
      set reconcile_after = now()
      where id = ${fixture.process.id}`;

    const closedClaims = await claimTerminalRetainedProcesses(db, {
      claimId: crypto.randomUUID(),
      limit: 100,
      claimTtlMs: 300_000,
    });
    expect(closedClaims.some((claim) => claim.process.id === fixture.process.id)).toBe(true);
  }, 60_000);

  test("an API-direct transfer job outlives its request and the holder TTL, then settles on its exit or loss", async () => {
    if (!available) return;
    const proofs: RetainedProcessProviderProof[] = [
      { outcome: "exited", exitCode: 0, reason: "provider_exit_banner" },
      { outcome: "lost", exitCode: null, reason: "provider_session_lost_banner" },
    ];
    for (const proof of proofs) {
      // A workspace file transfer job: direct-owned, not a model-visible
      // background command. The request that started it has ended.
      const fixture = await promoteDirectProcess();
      expect((await durableProcess(fixture)).ownerActorKind).toBe("direct");
      // Nobody polls for ten minutes, far past the request holder TTL.
      await admin`
        update sandbox_lease_holders
        set last_heartbeat_at = now() - interval '10 minutes',
          created_at = now() - interval '10 minutes'
        where lease_id = ${fixture.leaseId}`;
      await admin`
        update sandbox_retained_processes set reconcile_after = now()
        where id = ${fixture.process.id}`;
      await runReaper(async () => ({ status: "deferred", reason: "provider_running" }));
      // Its process holder keeps the box while it runs.
      expect(await settlementProjection(fixture)).toMatchObject({
        processState: "active",
        processHolders: 1,
        refcount: 1,
        liveness: "warm",
      });

      await admin`
        update sandbox_retained_processes set reconcile_after = now()
        where id = ${fixture.process.id}`;
      await runReaper(async () => ({ status: "proved", proof }));
      expect(await settlementProjection(fixture)).toMatchObject({
        processState: proof.outcome,
        processHolders: 0,
        refcount: 0,
        liveness: "draining",
      });
    }
  }, 120_000);

  test("only a workspace transfer job's probe is given the settler for its box's finished jobs", async () => {
    if (!available) return;
    const partial = `/workspace/downloads/.opengeni-download-${crypto.randomUUID()}.tmp`;
    const transfer = await promoteDirectProcess({
      purpose: "workspace_transfer",
      transferPartialPath: partial,
    });
    const plain = await promoteDirectProcess({ transferPartialPath: partial });
    expect((await durableProcess(transfer)).purpose).toBe("workspace_transfer");
    // An import job's custody keeps the partial file it writes, so a settle
    // after its box lost the job can remove it; nothing else records one.
    expect((await durableProcess(transfer)).transferPartialPath).toBe(partial);
    expect((await durableProcess(plain)).purpose ?? null).toBeNull();
    expect((await durableProcess(plain)).transferPartialPath ?? null).toBeNull();
    await admin`
      update sandbox_retained_processes set reconcile_after = now()
      where id in (${transfer.process.id}, ${plain.process.id})`;
    const settlers = new Map<string, WorkspaceTransferSettler | undefined>();
    const settled: string[][] = [];
    await runReaper(async (...args) => {
      const [, , process] = args;
      const settler = args[8];
      settlers.set(process.id, settler);
      // What the in-box sweep hands it: a receipt of an import that is no
      // browser download save, which it leaves for a request to read.
      if (settler)
        settled.push(
          await settler([
            {
              kind: "import",
              operationId: crypto.randomUUID(),
              outcome: "created",
              destinationPathSha256: workspaceDestinationPathSha256("downloads/file.bin"),
              sizeBytes: 3,
              sha256: "c".repeat(64),
            },
          ]),
        );
      return {
        status: "proved",
        proof: { outcome: "exited", exitCode: 0, reason: "provider_exit_banner" },
      };
    });
    expect(typeof settlers.get(transfer.process.id)).toBe("function");
    expect(settlers.has(plain.process.id)).toBeTrue();
    expect(settlers.get(plain.process.id)).toBeUndefined();
    expect(settled).toEqual([[]]);
    expect(await settlementProjection(transfer)).toMatchObject({ processState: "exited" });
  }, 60_000);

  test("a transfer job's proved end on a live box runs the sweep through the real probe", async () => {
    if (!available) throw new Error("PostgreSQL required for transfer sweep regression");
    type LocalSession = {
      state: { workspaceRootPath: string };
      execCommand(args: Record<string, unknown>): Promise<string>;
      close(): Promise<void>;
    };
    const localClient = createSandboxClientForBackend("local", SETTINGS) as unknown as {
      create(manifest: Manifest): Promise<LocalSession>;
    };
    const box = await localClient.create(
      new Manifest({ environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }),
    );
    const operationId = crypto.randomUUID();
    const dir = workspaceTransferDirectory("import", operationId);
    try {
      const root = box.state.workspaceRootPath;
      const started = await box.execCommand({ cmd: "sleep 1", yieldTimeMs: 200 });
      const handle = Number(/Process running with session ID (\d+)/.exec(started)?.[1]);
      const resumeState = await serializeEstablishedSandboxEnvelope({
        client: localClient,
        session: box,
        sessionState: box.state,
        instanceId: root,
        backendId: "unix_local",
      } as never);
      const fixture = await promoteTurnProcess({
        providerSessionId: handle,
        backgroundCommand: "sleep 1",
        box: { backend: "local", resumeBackendId: "unix_local", instanceId: root, resumeState },
      });
      const lease = await readLease(db, fixture.workspaceId, fixture.groupId);
      if (!lease) throw new Error("Expected lease");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        `${dir}/receipt`,
        `import\t${operationId}\treplaced\t5\t${"e".repeat(64)}\t${workspaceDestinationPathSha256("downloads/out.bin")}`,
      );
      writeFileSync(`${dir}/status`, "0");
      // The settled process's own import, lost with its job directory (the
      // box's private directory went away): its partial file is removed.
      const lostOperation = crypto.randomUUID();
      const partial = join(root, `.opengeni-download-${lostOperation}.tmp`);
      writeFileSync(partial, "partial bytes");
      await Bun.sleep(1_500);
      const handed: WorkspaceTransferReceipt[] = [];
      const settler: WorkspaceTransferSettler = async (receipts) => {
        handed.push(...receipts.filter((receipt) => receipt.operationId === operationId));
        return [operationId];
      };
      const retained = {
        ...(await durableProcess(fixture)),
        purpose: "workspace_transfer" as const,
        transferPartialPath: partial,
      };
      // Another purpose never sweeps.
      const observed = await probeRetainedProcessAtProvider(
        SETTINGS,
        lease,
        { ...retained, purpose: null },
        "observe",
        async () => {},
        undefined,
        undefined,
        null,
        settler,
      );
      expect(observed).toMatchObject({ status: "proved", proof: { outcome: "exited" } });
      expect(handed).toEqual([]);
      expect(existsSync(dir)).toBeTrue();
      expect(existsSync(partial)).toBeTrue();
      expect(
        await probeRetainedProcessAtProvider(
          SETTINGS,
          lease,
          retained,
          "observe",
          async () => {},
          undefined,
          undefined,
          null,
          settler,
        ),
      ).toMatchObject({ status: "proved", proof: { outcome: "exited" } });
      expect(handed).toEqual([
        {
          kind: "import",
          operationId,
          outcome: "replaced",
          destinationPathSha256: workspaceDestinationPathSha256("downloads/out.bin"),
          sizeBytes: 5,
          sha256: "e".repeat(64),
        },
      ]);
      expect(existsSync(dir)).toBeFalse();
      expect(existsSync(partial)).toBeFalse();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await box.close();
    }
  }, 60_000);

  test("a Connected Machine transfer job's settled end hands its whole receipt lines to the settler", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const session = await createSession(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      initialMessage: "connected transfer",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const machine = {
      controlWorkspaceId: ids.workspaceId,
      enrollmentId: crypto.randomUUID(),
      connectionInstanceId: crypto.randomUUID(),
    };
    const operationId = crypto.randomUUID();
    const opId = crypto.randomUUID();
    const recorded = await recordInternalConnectedMachineOperation(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      commandId: crypto.randomUUID(),
      ...machine,
      opId,
      command: "exec bash run.sh",
      purpose: "workspace_transfer",
    });
    const claim = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      commandId: recorded.id,
    };
    // A destination near the longest a path may be (4096 characters): the
    // receipt names it by its digest, so the line stays small and whole in
    // the command's kept output tail (4096 characters), even after other
    // output filled most of it.
    const destinationPath = `${"c d".repeat(60)}/`.repeat(22) + "x".repeat(30) + ".bin";
    expect(destinationPath.length).toBeGreaterThan(4_000);
    expect(destinationPath.length).toBeLessThanOrEqual(4_096);
    const line = `${WORKSPACE_TRANSFER_RECEIPT_MARKER}\timport\t${operationId}\tcreated\t9\t${"a".repeat(64)}\t${workspaceDestinationPathSha256(destinationPath)}`;
    expect(line.length).toBeLessThan(400);
    // The receipt line arrives in two frames; a cut one is never a receipt.
    await createConnectedCommandOutputCapture(db, { ...ids, sessionId: session.id })(recorded.id, [
      {
        sequence: "1",
        stream: "stdout",
        chunk: `${"-".repeat(3_500)}\nlaunched\tstarted\n${line.slice(0, 40)}`,
      },
    ]);
    await settleConnectedMachineSessionBackgroundCommand(db, {
      ...claim,
      ...machine,
      opId,
      outcome: "exited",
      exitCode: 0,
      reason: "op_exit",
    });
    const observability = createObservability(SETTINGS, { component: "worker-transfer-test" });
    const handed: WorkspaceTransferReceipt[][] = [];
    const settler: WorkspaceTransferSettler = async (receipts) => {
      handed.push(receipts);
      return [];
    };
    await settleConnectedWorkspaceTransfer(db, observability, claim, settler);
    expect(handed).toEqual([]);
    await createConnectedCommandOutputCapture(db, { ...ids, sessionId: session.id })(recorded.id, [
      { sequence: "2", stream: "stdout", chunk: `${line.slice(40)}\n` },
    ]);
    await settleConnectedWorkspaceTransfer(db, observability, claim, settler);
    expect(handed).toEqual([
      [
        {
          kind: "import",
          operationId,
          outcome: "created",
          destinationPathSha256: workspaceDestinationPathSha256(destinationPath),
          sizeBytes: 9,
          sha256: "a".repeat(64),
        },
      ],
    ]);
    // Through the real settler, a receipt no save owns is left alone.
    await settleConnectedWorkspaceTransfer(db, observability, claim);
  }, 60_000);

  test("the in-box sweep settles finished jobs' receipts and removes only the settled jobs", async () => {
    const sandboxClient = createSandboxClientForBackend("local", SETTINGS) as unknown as {
      create: (manifest?: unknown) => Promise<{
        execCommand: (args: {
          cmd: string;
          tty?: boolean;
          yieldTimeMs?: number;
          maxOutputTokens?: number;
        }) => Promise<unknown>;
        close?: () => Promise<void>;
      }>;
    };
    const session = await sandboxClient.create({});
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    const dirs = ids.map((id) => workspaceTransferDirectory("import", id));
    try {
      for (const [index, dir] of dirs.entries()) {
        mkdirSync(dir, { recursive: true });
        // A finished import: its result recorded last, after its receipt.
        writeFileSync(
          `${dir}/receipt`,
          `import\t${ids[index]}\tcreated\t${index + 1}\t${"d".repeat(64)}\t${workspaceDestinationPathSha256(`downloads/a b ${index}.bin`)}`,
        );
        writeFileSync(`${dir}/status`, "0");
      }
      const seen: WorkspaceTransferReceipt[][] = [];
      const result = await sweepWorkspaceTransferJobs(session, async (receipts) => {
        seen.push(receipts);
        // Only the first belongs to a save.
        return [ids[0]!];
      });
      // In the box's directory order; compared in the order of `ids`.
      const mine = (receipts: WorkspaceTransferReceipt[]) =>
        receipts
          .filter((receipt) => ids.includes(receipt.operationId))
          .sort((a, b) => ids.indexOf(a.operationId) - ids.indexOf(b.operationId));
      expect(mine(seen[0] ?? [])).toEqual(
        ids.map((operationId, index) => ({
          kind: "import",
          operationId,
          outcome: "created",
          destinationPathSha256: workspaceDestinationPathSha256(`downloads/a b ${index}.bin`),
          sizeBytes: index + 1,
          sha256: "d".repeat(64),
        })),
      );
      expect(mine(result.receipts)).toHaveLength(2);
      expect(result.removed).toEqual([ids[0]!]);
      expect(existsSync(dirs[0]!)).toBeFalse();
      // The one no save owns stays for the request that reads it.
      expect(existsSync(`${dirs[1]!}/receipt`)).toBeTrue();

      // A settler that fails leaves every job in place for the next try.
      const failing = await sweepWorkspaceTransferJobs(session, async () => {
        throw new Error("database unavailable");
      });
      expect(mine(failing.receipts)).toHaveLength(1);
      expect(failing.removed).toEqual([]);
      expect(existsSync(`${dirs[1]!}/receipt`)).toBeTrue();
      // A box without an exec surface is left alone.
      expect(await sweepWorkspaceTransferJobs({}, async () => [ids[1]!])).toEqual({
        receipts: [],
        removed: [],
      });
    } finally {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
      await session.close?.();
    }
  }, 60_000);

  test("restricted app TEMP shadows cannot influence privileged claims or inventories", async () => {
    if (!available) return;
    const fixture = await promoteDirectProcess();
    const restricted = postgres(shared!.appUrl, { max: 1, prepare: false });
    try {
      const result = await restricted.begin(async (tx) => {
        // A raw driver must advertise the same supported schema protocol as createDb.
        await tx`set local application_name = 'opengeni-lossless-v1-session-variable-sets-v1'`;
        await tx`set local search_path = pg_temp, public, opengeni_private, pg_catalog`;
        const [identity] = await tx<
          {
            currentUser: string;
            superuser: boolean;
            bypassRls: boolean;
            hasTemp: boolean;
            forceRls: boolean;
          }[]
        >`
          select current_user as "currentUser", role.rolsuper as "superuser",
            role.rolbypassrls as "bypassRls",
            has_database_privilege(current_user, current_database(), 'TEMP') as "hasTemp",
            retained.relforcerowsecurity as "forceRls"
          from pg_catalog.pg_roles role
          cross join pg_catalog.pg_class retained
          join pg_catalog.pg_namespace namespace on namespace.oid = retained.relnamespace
          where role.rolname = current_user
            and namespace.nspname = 'public'
            and retained.relname = 'sandbox_retained_processes'`;

        await tx.unsafe(`
          CREATE TEMP TABLE privileged_hijack_calls (helper text NOT NULL);
          CREATE FUNCTION pg_temp.now() RETURNS timestamptz LANGUAGE plpgsql AS $shadow$
          BEGIN
            INSERT INTO pg_temp.privileged_hijack_calls VALUES ('now');
            RETURN '1900-01-01 00:00:00+00'::timestamptz;
          END $shadow$;
          CREATE FUNCTION pg_temp.set_config(text, text, boolean) RETURNS text
          LANGUAGE plpgsql AS $shadow$
          BEGIN
            INSERT INTO pg_temp.privileged_hijack_calls VALUES ('set_config');
            RETURN $2;
          END $shadow$;
          CREATE FUNCTION pg_temp.make_interval(secs double precision) RETURNS interval
          LANGUAGE plpgsql AS $shadow$
          BEGIN
            INSERT INTO pg_temp.privileged_hijack_calls VALUES ('make_interval');
            RETURN interval '100 years';
          END $shadow$;

          CREATE TEMP TABLE sandbox_retained_processes (
            id uuid PRIMARY KEY,
            account_id uuid,
            workspace_id uuid,
            session_id uuid,
            state text,
            reconcile_after timestamptz,
            started_at timestamptz,
            owner_actor_kind text,
            owner_turn_id uuid,
            owner_attempt_id uuid,
            reconcile_claim_id uuid,
            reconcile_claimed_at timestamptz,
            reconcile_attempts integer,
            last_reconcile_outcome text
          );
          CREATE TEMP TABLE session_turns (workspace_id uuid, id uuid, status text);
          CREATE TEMP TABLE session_turn_attempts (
            workspace_id uuid, id uuid, state text, outcome text
          );
          CREATE TEMP TABLE sandbox_leases (backend text, liveness text, expires_at timestamptz);
          INSERT INTO sandbox_retained_processes VALUES (
            '00000000-0000-0000-0000-000000000001',
            '00000000-0000-0000-0000-000000000002',
            '00000000-0000-0000-0000-000000000003',
            '00000000-0000-0000-0000-000000000004',
            'active', pg_catalog.now() - interval '1 day',
            pg_catalog.now() - interval '1 day',
            'direct', NULL, NULL, NULL, NULL, 0, NULL
          );
          INSERT INTO sandbox_leases VALUES (
            'shadow', 'draining', pg_catalog.now() - interval '1 day'
          );
        `);

        const functions = await tx<{ name: string; config: string[] | null; definition: string }[]>`
          select procedure.proname as name, procedure.proconfig as config,
            pg_catalog.pg_get_functiondef(procedure.oid) as definition
          from pg_catalog.pg_proc procedure
          join pg_catalog.pg_namespace namespace on namespace.oid = procedure.pronamespace
          where namespace.nspname = 'opengeni_private'
            and procedure.proname in (
              'claim_terminal_retained_processes',
              'count_active_retained_processes_by_owner_state',
              'count_expired_draining_sandbox_leases',
              'validate_sandbox_retained_process_v2'
            )
          order by procedure.proname`;
        const owners = await tx<
          { ownerState: string; activeCount: number; terminalOwnerCount: number }[]
        >`
          select owner_state as "ownerState", active_count::integer as "activeCount",
            terminal_owner_count::integer as "terminalOwnerCount"
          from opengeni_private.count_active_retained_processes_by_owner_state()`;
        const expired = await tx`
          select * from opengeni_private.count_expired_draining_sandbox_leases()`;
        const claims = await tx<{ processId: string }[]>`
          select process_id as "processId"
          from opengeni_private.claim_terminal_retained_processes(
            ${crypto.randomUUID()}::uuid, 1, 300000
          )`;
        const [shadow] = await tx<{ outcome: string | null }[]>`
          select last_reconcile_outcome as outcome
          from pg_temp.sandbox_retained_processes`;
        const [hijackCalls] = await tx<{ count: number }[]>`
          select count(*)::integer as count from pg_temp.privileged_hijack_calls`;
        return { identity, functions, owners, expired, claims, shadow, hijackCalls };
      });

      expect(result.identity).toEqual({
        currentUser: "opengeni_app",
        superuser: false,
        bypassRls: false,
        hasTemp: true,
        forceRls: true,
      });
      // The three-argument claim an older worker calls and the versioned claim
      // it wraps both pin the same search path.
      expect(result.functions).toHaveLength(5);
      for (const fn of result.functions) {
        if (fn.name === "claim_terminal_retained_processes") {
          expect(fn.config).toEqual(["search_path=pg_catalog, public, pg_temp"]);
          expect(fn.definition).toContain("SET search_path TO 'pg_catalog', 'public', 'pg_temp'");
        } else {
          // The owner definers and the validation helper resolve the caller's
          // temporary schema last.
          expect(fn.config).toEqual(["search_path=pg_catalog, pg_temp"]);
        }
      }
      expect(result.owners).toContainEqual({
        ownerState: "direct",
        activeCount: 1,
        terminalOwnerCount: 1,
      });
      expect(result.expired).toHaveLength(0);
      expect(result.claims).toEqual([{ processId: fixture.process.id }]);
      expect(result.shadow).toEqual({ outcome: null });
      expect(result.hijackCalls).toEqual({ count: 0 });
    } finally {
      await restricted.end().catch(() => undefined);
    }
  }, 60_000);

  test("large corpus keeps candidate joins batch-capped and inventories on live-subset indexes", async () => {
    if (!available) return;
    const fixtures: ProcessFixture[] = [];
    for (let offset = 0; offset < 128; offset += 8) {
      fixtures.push(
        ...(await Promise.all(
          Array.from({ length: 8 }, () => promoteTurnProcess({ outcome: "completed" })),
        )),
      );
    }
    await admin`
      update sandbox_leases set liveness = 'draining', expires_at = now() - interval '2 hours'
      where id = ${fixtures[0]!.leaseId}`;

    const plans = await admin.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      // Prove the ordered live-subset access path is available, independently
      // of small-fixture costs favoring another index followed by a sort.
      await tx`set local enable_sort = off`;
      await tx`set local enable_incremental_sort = off`;
      const candidates = await tx`
        explain (analyze, buffers, format json, costs off, summary off, timing off)
        with candidate_window as materialized (
          select process.id, process.workspace_id, process.owner_actor_kind,
            process.owner_turn_id, process.owner_attempt_id,
            process.reconcile_after as due_at, process.started_at
          from sandbox_retained_processes process
          where process.state = 'active' and process.reconcile_after <= pg_catalog.now()
          order by process.reconcile_after, process.started_at, process.id
          for update of process skip locked
          limit 7
        )
        select candidate.id, turn_row.status, attempt.state, attempt.outcome
        from candidate_window candidate
        left join lateral (
          select source_turn.status from session_turns source_turn
          where source_turn.workspace_id = candidate.workspace_id
            and source_turn.id = candidate.owner_turn_id
          limit 1
        ) turn_row on true
        left join lateral (
          select source_attempt.state, source_attempt.outcome
          from session_turn_attempts source_attempt
          where source_attempt.workspace_id = candidate.workspace_id
            and source_attempt.id = candidate.owner_attempt_id
          limit 1
        ) attempt on true`;
      await tx`set local enable_bitmapscan = off`;
      await tx`set local enable_sort = off`;
      await tx`set local enable_incremental_sort = off`;
      const retainedInventory = await tx`
        explain (format json, costs off)
        select process.owner_actor_kind, process.workspace_id,
          process.owner_turn_id, process.owner_attempt_id
        from sandbox_retained_processes process
        where process.state = 'active' and process.owner_actor_kind = 'turn'
        order by process.owner_actor_kind, process.workspace_id,
          process.owner_turn_id, process.owner_attempt_id`;
      const leaseInventory = await tx`
        explain (format json, costs off)
        select lease.backend, lease.expires_at
        from sandbox_leases lease
        where lease.liveness = 'draining' and lease.expires_at < pg_catalog.now()`;
      return { candidates, retainedInventory, leaseInventory };
    });

    const candidatePlan = JSON.stringify(plans.candidates);
    expect(candidatePlan).toContain("sandbox_retained_processes_reconcile_due_idx");
    expect(candidatePlan).toContain('"Node Type":"Limit"');
    expect(candidatePlan).toContain('"Actual Rows":7');
    expect(candidatePlan).toMatch(
      /session_turn_attempts_(?:workspace_id_uq|pkey|latest_session_idx|authority_epoch_idx|turn_fk_idx)/,
    );
    expect(candidatePlan).not.toContain('"Actual Loops":128');
    expect(JSON.stringify(plans.retainedInventory)).toContain(
      "sandbox_retained_processes_active_inventory_idx",
    );
    expect(JSON.stringify(plans.leaseInventory)).toContain(
      "sandbox_leases_expired_draining_inventory_idx",
    );

    const claimId = crypto.randomUUID();
    const claims = await claimTerminalRetainedProcesses(db, {
      claimId,
      limit: 7,
      claimTtlMs: 300_000,
    });
    expect(claims).toHaveLength(7);
    const [mutationCount] = await admin<{ count: number }[]>`
      select count(*)::integer as count from sandbox_retained_processes
      where reconcile_claim_id = ${claimId}`;
    expect(mutationCount).toEqual({ count: 7 });
  }, 120_000);

  test("running, timeout, unknown, and probe errors fail closed without workspace or snapshot loss", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    const before = await settlementProjection(fixture);
    const observations = [
      { status: "deferred", reason: "provider_running" },
      { status: "deferred", reason: "provider_timeout" },
      { status: "deferred", reason: "provider_unknown" },
    ] as const;
    for (const observation of observations) {
      await admin`
        update sandbox_retained_processes set reconcile_after = now()
        where id = ${fixture.process.id}`;
      await runReaper(async () => observation);
      const after = await settlementProjection(fixture);
      expect(after).toEqual(before);
    }
    await admin`
      update sandbox_retained_processes set reconcile_after = now()
      where id = ${fixture.process.id}`;
    await runReaper(async () => {
      throw new Error("transient provider transport failure");
    });
    expect(await settlementProjection(fixture)).toEqual(before);
    expect(await durableProcess(fixture)).toMatchObject({
      state: "active",
      lastReconcileOutcome: "provider_error",
      reconcileClaimId: null,
      reconcileProofOutcome: null,
    });
  }, 60_000);

  test("definitive exit proof atomically closes PTY/admission/holder and drains the exact lease", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "failed" });
    const before = await settlementProjection(fixture);
    const ptyId = crypto.randomUUID();
    await admin`
      insert into sandbox_pty_sessions (
        id, account_id, workspace_id, session_id, lease_id, sandbox_group_id,
        retained_process_id, open_admission_id, exec_session_id, lease_epoch,
        provider_backend, provider_instance_id, route_kind, route_target_id,
        route_epoch, cols, rows, shell, cwd, status, opened_by
      ) values (
        ${ptyId}, ${fixture.accountId}, ${fixture.workspaceId}, ${fixture.sessionId},
        ${fixture.leaseId}, ${fixture.groupId}, ${fixture.process.id},
        ${fixture.admissionId}, ${fixture.providerSessionId},
        ${fixture.process.leaseEpoch}, ${fixture.process.providerBackend},
        ${fixture.process.providerInstanceId}, ${fixture.process.routeKind},
        ${fixture.process.routeTargetId}, ${fixture.process.routeEpoch}, 120, 40,
        '/bin/bash', '/workspace', 'open', 'retained-process-test'
      )`;
    const proof: RetainedProcessProviderProof = {
      outcome: "exited",
      exitCode: 23,
      reason: "provider_exit_banner",
    };
    const observability = await runReaper(async () => ({
      status: "proved",
      proof,
    }));
    const after = await settlementProjection(fixture);
    expect(after).toMatchObject({
      processState: "exited",
      processReason: "provider_exit_banner",
      admissionOutcome: "resolved",
      admissionSettled: true,
      processHolders: 0,
      refcount: 0,
      liveness: "draining",
    });
    expect(after.resumeState).toEqual(before.resumeState);
    expect(after.workspaceGeneration).toBe(before.workspaceGeneration);
    expect(after.archiveGeneration).toBe(before.archiveGeneration);
    const [pty] = await admin<{ status: string; closedAt: Date | null }[]>`
      select status, closed_at as "closedAt" from sandbox_pty_sessions where id = ${ptyId}`;
    expect(pty?.status).toBe("closed");
    expect(pty?.closedAt).toBeInstanceOf(Date);

    const terminal = await durableProcess(fixture);
    const replay = await settleRetainedProcess(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected: retainedProcessSettlementIdentity(terminal),
      outcome: "exited",
      exitCode: 23,
      reason: "provider_exit_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    expect(replay.settled).toBe(false);
    const conflicting = await settleRetainedProcess(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected: retainedProcessSettlementIdentity(terminal),
      outcome: "lost",
      exitCode: null,
      reason: "provider_session_lost_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    }).catch((error) => error);
    expect(conflicting).toBeInstanceOf(SandboxRetainedProcessTerminalError);
    expect(conflicting).toMatchObject({
      code: "process_fenced",
      state: "exited",
      exitCode: 23,
    });
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_retained_process_reconciliation_total\{[^}]*outcome="settled_exited"[^}]*\} 1/,
    );
  }, 60_000);

  test("retained-process settlement atomically advances a recoverable attempt wake", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess();
    expect(fixture.attempt).toBeDefined();
    const attempt = fixture.attempt!;
    expect(
      await requestSessionTurnRecovery(db, fixture.workspaceId, {
        sessionId: fixture.sessionId,
        turnId: attempt.turnId,
        triggerEventId: attempt.triggerEventId,
        attemptId: attempt.attemptId,
        reason: "worker_shutdown",
      }),
    ).toMatchObject({ action: "recovering" });
    const [before] = await admin<
      { wakeRevision: number; deliveredRevision: number; reason: string }[]
    >`
      select wake_revision::int as "wakeRevision",
        delivered_revision::int as "deliveredRevision", reason
      from session_workflow_wake_outbox
      where workspace_id = ${fixture.workspaceId} and session_id = ${fixture.sessionId}`;
    expect(before?.reason).toBe("turn_recovery_requested");

    const settled = await settleRetainedProcess(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected: retainedProcessSettlementIdentity(fixture.process),
      outcome: "exited",
      exitCode: 0,
      reason: "provider_exit_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    expect(settled.settled).toBe(true);
    const [after] = await admin<
      { wakeRevision: number; deliveredRevision: number; reason: string }[]
    >`
      select wake_revision::int as "wakeRevision",
        delivered_revision::int as "deliveredRevision", reason
      from session_workflow_wake_outbox
      where workspace_id = ${fixture.workspaceId} and session_id = ${fixture.sessionId}`;
    expect(after).toEqual({
      wakeRevision: before!.wakeRevision + 1,
      deliveredRevision: before!.deliveredRevision,
      reason: "retained_process_settled_quiescence",
    });

    const replay = await settleRetainedProcess(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected: retainedProcessSettlementIdentity(settled.process),
      outcome: "exited",
      exitCode: 0,
      reason: "provider_exit_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    expect(replay.settled).toBe(false);
    const [afterReplay] = await admin<{ wakeRevision: number }[]>`
      select wake_revision::int as "wakeRevision"
      from session_workflow_wake_outbox
      where workspace_id = ${fixture.workspaceId} and session_id = ${fixture.sessionId}`;
    expect(afterReplay?.wakeRevision).toBe(after!.wakeRevision);
  }, 60_000);

  /** Archive cancels the running turn and stores the chat before the turn's
   * activity proves it stopped: the attempt is closed without a quiescence
   * receipt, and the session is read-only. */
  async function archiveSession(fixture: ProcessFixture, status: "cancelled" | "idle") {
    await admin`
      update sessions set status = ${status},
        content_archive_state = 'archived', content_archive_started_at = now(),
        content_archived_at = now(), content_archive = '{"sha256": "test"}'::jsonb
      where workspace_id = ${fixture.workspaceId} and id = ${fixture.sessionId}`;
  }

  async function wakeOutbox(fixture: ProcessFixture) {
    const [row] = await admin<{ wakeRevision: number; reason: string }[]>`
      select wake_revision::int as "wakeRevision", reason
      from session_workflow_wake_outbox
      where workspace_id = ${fixture.workspaceId} and session_id = ${fixture.sessionId}`;
    return row ?? null;
  }

  // A cancelled chat already settled without agent input before this fix; an
  // archived chat in any other status reached the refused writes.
  for (const outcome of ["cancelled", "interrupted_recoverable"] as const) {
    test(`the reaper settles a background command of an archived idle chat (owner ${outcome})`, async () => {
      if (!available) return;
      const fixture = await promoteTurnProcess({ outcome, backgroundCommand: "sleep 3600" });
      const wakeBefore = await wakeOutbox(fixture);
      await archiveSession(fixture, "idle");
      await runReaper(async () => ({
        status: "proved",
        proof: { outcome: "exited", exitCode: 0, reason: "provider_exit_banner" },
      }));
      expect(await settlementProjection(fixture)).toMatchObject({
        processState: "exited",
        admissionOutcome: "resolved",
        admissionSettled: true,
        processHolders: 0,
      });
      const [command] = await admin<{ state: string }[]>`
        select state from session_background_commands
        where workspace_id = ${fixture.workspaceId} and retained_process_id = ${fixture.process.id}`;
      expect(command?.state).toBe("exited");
      // A read-only chat takes no model input and no wake; its audit event stays.
      expect(await wakeOutbox(fixture)).toEqual(wakeBefore);
      const [updates] = await admin<{ count: number }[]>`
        select count(*)::int as count from session_system_updates
        where workspace_id = ${fixture.workspaceId} and session_id = ${fixture.sessionId}
          and kind = 'background_command_result'`;
      expect(updates?.count).toBe(0);
      const [finished] = await admin<{ count: number }[]>`
        select count(*)::int as count from session_events
        where workspace_id = ${fixture.workspaceId} and session_id = ${fixture.sessionId}
          and type = 'session.command.finished'`;
      expect(finished?.count).toBe(1);
    }, 60_000);
  }

  test("a late request settlement for an archived chat whose turn awaits quiescence commits without a wake", async () => {
    if (!available) return;
    const ids = await freshWorkspace();
    const attempt = await freshTurn(ids);
    const { instanceId } = await insertWarmLease(ids, {
      sessionId: attempt.sessionId,
      holderId: attempt.holderId,
      holderKind: "turn",
    });
    const scope = {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: attempt.sessionId,
      turnId: attempt.turnId,
      executionGeneration: attempt.executionGeneration,
      attemptId: attempt.attemptId,
      holderId: attempt.holderId,
      sandboxGroupId: ids.groupId,
      expectedEpoch: 7,
      expectedInstanceId: instanceId,
    };
    const operation = `archivedLateSettlement-${crypto.randomUUID()}`;
    const admission = await advanceWorkspaceGeneration(db, { ...scope, operation });
    await closeTurnOwner(ids, attempt, "interrupted_recoverable");
    const fixture = { ...ids, sessionId: attempt.sessionId } as ProcessFixture;
    const wakeBefore = await wakeOutbox(fixture);
    await archiveSession(fixture, "idle");
    await verifyWorkspaceMutationSettlement(db, {
      ...scope,
      admission,
      operation,
      outcome: "rejected",
    });
    const [row] = await admin<{ outcome: string | null; settled: boolean }[]>`
      select provider_outcome as outcome, settled_at is not null as settled
      from sandbox_workspace_mutation_admissions where id = ${admission.id}`;
    expect(row).toEqual({ outcome: "rejected", settled: true });
    expect(await wakeOutbox(fixture)).toEqual(wakeBefore);
  }, 60_000);

  test("copied identity, claim, and admission fences reject; durable proof safely removes a superseded holder", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "superseded" });
    const claimId = crypto.randomUUID();
    const [claim] = await claimTerminalRetainedProcesses(db, {
      claimId,
      limit: 1,
      claimTtlMs: 300_000,
    });
    expect(claim?.process.id).toBe(fixture.process.id);
    const expected = retainedProcessSettlementIdentity(claim!.process);
    const proof: RetainedProcessProviderProof = {
      outcome: "lost",
      exitCode: null,
      reason: "provider_instance_not_found",
    };
    await recordRetainedProcessReconciliationProof(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected,
      claimId,
      proof,
    });
    const before = await settlementProjection(fixture);
    const wrongIdentities: SandboxRetainedProcessIdentity[] = [
      { ...expected, leaseId: crypto.randomUUID() },
      { ...expected, sandboxGroupId: crypto.randomUUID() },
      { ...expected, parentAdmissionId: crypto.randomUUID() },
      { ...expected, holderId: `process:${crypto.randomUUID()}` },
      { ...expected, leaseEpoch: expected.leaseEpoch + 1 },
      { ...expected, providerBackend: "local" },
      { ...expected, providerInstanceId: "successor-provider" },
      { ...expected, routeKind: "active" },
      { ...expected, routeTargetId: crypto.randomUUID() },
      { ...expected, routeEpoch: expected.routeEpoch + 1 },
      { ...expected, providerSessionId: expected.providerSessionId + 1 },
    ];
    for (const wrong of wrongIdentities) {
      await expect(
        settleRetainedProcess(db, {
          accountId: fixture.accountId,
          workspaceId: fixture.workspaceId,
          sessionId: fixture.sessionId,
          processId: fixture.process.id,
          expected: wrong,
          reconciliationClaimId: claimId,
          ...proof,
          idleGraceMs: SETTINGS.sandboxIdleGraceMs,
        }),
      ).rejects.toBeInstanceOf(SandboxWorkspaceMutationFencedError);
      expect(await settlementProjection(fixture)).toEqual(before);
    }
    await expect(
      settleRetainedProcess(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        processId: fixture.process.id,
        expected,
        reconciliationClaimId: crypto.randomUUID(),
        ...proof,
        idleGraceMs: SETTINGS.sandboxIdleGraceMs,
      }),
    ).rejects.toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    expect(await settlementProjection(fixture)).toEqual(before);

    await admin`
      update sandbox_workspace_mutation_admissions set route_epoch = route_epoch + 1
      where id = ${fixture.admissionId}`;
    await expect(
      settleRetainedProcess(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        processId: fixture.process.id,
        expected,
        reconciliationClaimId: claimId,
        ...proof,
        idleGraceMs: SETTINGS.sandboxIdleGraceMs,
      }),
    ).rejects.toBeInstanceOf(SandboxWorkspaceMutationFencedError);
    await admin`
      update sandbox_workspace_mutation_admissions set route_epoch = route_epoch - 1
      where id = ${fixture.admissionId}`;
    expect(await settlementProjection(fixture)).toEqual(before);

    await admin`
      update sandbox_leases set lease_epoch = lease_epoch + 1,
        instance_id = 'retained-process-successor'
      where id = ${fixture.leaseId}`;
    await settleRetainedProcess(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected,
      reconciliationClaimId: claimId,
      outcome: "lost",
      exitCode: null,
      reason: "provider_session_lost_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    const successor = await settlementProjection(fixture);
    expect(successor).toMatchObject({
      processState: "lost",
      processReason: "provider_instance_not_found",
      admissionOutcome: "rejected",
      admissionSettled: true,
      processHolders: 0,
      refcount: 0,
      leaseEpoch: expected.leaseEpoch + 1,
      instanceId: "retained-process-successor",
    });
    const replay = await settleRetainedProcess(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected,
      outcome: "lost",
      exitCode: null,
      reason: "provider_session_lost_banner",
      idleGraceMs: SETTINGS.sandboxIdleGraceMs,
    });
    expect(replay).toMatchObject({
      settled: false,
      process: {
        state: "lost",
        exitCode: null,
        settlementReason: "provider_instance_not_found",
      },
    });
  }, 60_000);

  test("durable proof survives worker death and is reused after claim expiry without another probe", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({
      outcome: "interrupted_recoverable",
    });
    const claimId = crypto.randomUUID();
    const [claim] = await claimTerminalRetainedProcesses(db, {
      claimId,
      limit: 1,
      claimTtlMs: 300_000,
    });
    const expected = retainedProcessSettlementIdentity(claim!.process);
    const proof: RetainedProcessProviderProof = {
      outcome: "lost",
      exitCode: null,
      reason: "provider_session_lost_banner",
    };
    await recordRetainedProcessReconciliationProof(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      processId: fixture.process.id,
      expected,
      claimId,
      proof,
    });
    await expect(
      recordRetainedProcessReconciliationProof(db, {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sessionId: fixture.sessionId,
        processId: fixture.process.id,
        expected,
        claimId,
        proof: {
          outcome: "exited",
          exitCode: 0,
          reason: "provider_exit_banner",
        },
      }),
    ).rejects.toBeInstanceOf(SandboxWorkspaceMutationFencedError);

    // Model a worker crash after proof COMMIT and before settlement. The persisted
    // reconcile_after claim expiry restores coordination only; the checkpointed
    // exact proof remains authority.
    await admin`
      update sandbox_retained_processes set
        reconcile_claimed_at = now() - interval '6 minutes',
        reconcile_after = now() - interval '1 minute'
      where id = ${fixture.process.id}`;
    let probes = 0;
    await runReaper(async () => {
      probes += 1;
      return { status: "deferred", reason: "provider_unknown" };
    });
    expect(probes).toBe(0);
    expect(await settlementProjection(fixture)).toMatchObject({
      processState: "lost",
      processReason: "provider_session_lost_banner",
      admissionOutcome: "rejected",
      admissionSettled: true,
      processHolders: 0,
    });
  }, 60_000);

  test("bounded oldest-first claims are fair and concurrent claimers remain disjoint", async () => {
    if (!available) return;
    const fixtures: ProcessFixture[] = [];
    for (let index = 0; index < 5; index += 1) {
      const fixture = await promoteTurnProcess({
        outcome: "lease_lost_recoverable",
      });
      fixtures.push(fixture);
      await admin`
        update sandbox_retained_processes set
          reconcile_after = now() - (${String(50 - index)} || ' seconds')::interval,
          started_at = now() - (${String(100 - index)} || ' seconds')::interval
        where id = ${fixture.process.id}`;
    }
    const oldest = await claimTerminalRetainedProcesses(db, {
      claimId: crypto.randomUUID(),
      limit: 2,
      claimTtlMs: 300_000,
    });
    expect(oldest.map((claim) => claim.process.id)).toEqual(
      fixtures.slice(0, 2).map((fixture) => fixture.process.id),
    );
    await admin`
      update sandbox_retained_processes set reconcile_claim_id = null,
        reconcile_claimed_at = null,
        reconcile_after = now() - interval '1 minute'
      where id in (${fixtures[0]!.process.id}, ${fixtures[1]!.process.id})`;

    const [left, right] = await Promise.all([
      claimTerminalRetainedProcesses(db, {
        claimId: crypto.randomUUID(),
        limit: 2,
        claimTtlMs: 300_000,
      }),
      claimTerminalRetainedProcesses(db, {
        claimId: crypto.randomUUID(),
        limit: 2,
        claimTtlMs: 300_000,
      }),
    ]);
    const leftIds = new Set(left.map((claim) => claim.process.id));
    const rightIds = new Set(right.map((claim) => claim.process.id));
    expect(left).toHaveLength(2);
    expect(right).toHaveLength(2);
    expect([...leftIds].some((id) => rightIds.has(id))).toBe(false);
  }, 60_000);

  test("a row that becomes due while the claim takes its fences waits for the next claim", async () => {
    if (!available) return;
    const fenced = await promoteTurnProcess({ outcome: "completed" });
    const late = await promoteTurnProcess({ outcome: "completed" });
    await admin`
      update sandbox_retained_processes set reconcile_after = now() + interval '1 hour'
      where id = ${late.process.id}`;

    // A migration owner that bypasses row security (for example a superuser) runs
    // the claim without the fenced-owner policy, so only the claim's own
    // workspace selection keeps it to fenced rows.
    await admin.unsafe(`ALTER ROLE "${shared!.ownerRole}" BYPASSRLS`);
    // Hold the first workspace's fence exclusively so the claim stops inside its
    // fence loop, after it has chosen which workspaces to fence.
    const fenceHolder = await admin.reserve();
    try {
      await fenceHolder`begin`;
      const [holder] = await fenceHolder<{ pid: number }[]>`
        select pg_backend_pid() as pid,
          pg_advisory_xact_lock(hashtextextended(
            'session-tenancy:' || ${fenced.workspaceId}::text, 0
          ))`;
      const claim = claimTerminalRetainedProcesses(db, {
        claimId: crypto.randomUUID(),
        limit: 100,
        claimTtlMs: 300_000,
      }).then(
        (claims) => ({ claims, error: null }),
        (error: unknown) => ({ claims: null, error }),
      );
      const waitStarted = Date.now();
      for (;;) {
        const [blocked] = await admin<{ waiting: boolean }[]>`
          select exists (
            select 1 from pg_stat_activity activity
            where ${holder!.pid}::integer = any(pg_blocking_pids(activity.pid))
          ) as waiting`;
        if (blocked!.waiting) break;
        if (Date.now() - waitStarted > 20_000) throw new Error("claim never reached the fence");
        await Bun.sleep(20);
      }

      // Another workspace's row becomes due and commits before the claim's next statement.
      await admin`
        update sandbox_retained_processes set reconcile_after = now() - interval '1 hour'
        where id = ${late.process.id}`;
      await fenceHolder`commit`;

      const result = await claim;
      expect(result.error).toBeNull();
      const claimedIds = result.claims!.map((entry) => entry.process.id);
      expect(claimedIds).toContain(fenced.process.id);
      expect(claimedIds).not.toContain(late.process.id);
    } finally {
      await fenceHolder`rollback`.catch(() => undefined);
      fenceHolder.release();
      await admin.unsafe(`ALTER ROLE "${shared!.ownerRole}" NOBYPASSRLS`);
    }

    const [untouched] = await admin<{ claimId: string | null; attempts: number }[]>`
      select reconcile_claim_id as "claimId", reconcile_attempts as attempts
      from sandbox_retained_processes where id = ${late.process.id}`;
    expect(untouched).toEqual({ claimId: null, attempts: late.process.reconcileAttempts });

    const next = await claimTerminalRetainedProcesses(db, {
      claimId: crypto.randomUUID(),
      limit: 100,
      claimTtlMs: 300_000,
    });
    expect(next.map((entry) => entry.process.id)).toContain(late.process.id);
  }, 60_000);

  test("inventory functions report terminal owners and fixed expired-draining buckets", async () => {
    if (!available) return;
    const fixture = await promoteTurnProcess({ outcome: "completed" });
    await admin`
      update sandbox_leases set liveness = 'draining', expires_at = now() - interval '2 hours'
      where id = ${fixture.leaseId}`;
    const owners = await countActiveRetainedProcessesByOwnerState(db);
    expect(owners).toContainEqual({
      ownerState: "completed",
      activeCount: 1,
      terminalOwnerCount: 1,
    });
    const expired = await countExpiredDrainingSandboxLeases(db);
    expect(expired).toContainEqual({
      backend: "modal",
      ageBucket: "1h_1d",
      count: 1,
    });
  });

  test("inventory counts an adopted background command as session-owned, not a terminal-owner backlog", async () => {
    if (!available) return;
    // A server the agent left running is session-owned once its turn ends.
    const fixture = await promoteTurnProcess({
      outcome: "completed",
      backgroundCommand: "ollama serve",
    });
    const byState = async () =>
      new Map(
        (await countActiveRetainedProcessesByOwnerState(db)).map((row) => [row.ownerState, row]),
      );

    let owners = await byState();
    expect(owners.get("background_running")).toEqual({
      ownerState: "background_running",
      activeCount: 1,
      terminalOwnerCount: 0,
    });
    // Its completed launch turn no longer classifies it.
    expect(owners.get("completed")).toBeUndefined();

    // The claim path already classifies it the same way.
    const claims = await claimTerminalRetainedProcesses(db, {
      claimId: crypto.randomUUID(),
      limit: 100,
      claimTtlMs: 300_000,
    });
    expect(claims.find((claim) => claim.process.id === fixture.process.id)?.ownerState).toBe(
      "background_running",
    );

    // A stop request that has not yet produced exit/loss proof is backlog.
    await requestSessionBackgroundCommandCancellation(db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.sessionId,
      commandId: fixture.process.id,
      subjectId: "user:test-owner",
    });
    owners = await byState();
    expect(owners.get("background_running")).toBeUndefined();
    expect(owners.get("background_stopping")).toEqual({
      ownerState: "background_stopping",
      activeCount: 1,
      terminalOwnerCount: 1,
    });
  });
});

describe("retained-process metric contracts", () => {
  test("normalizes fixed labels and zeros absent retained-process and drain series", async () => {
    const observability = createObservability(SETTINGS, {
      component: "worker-retained-process-metrics",
    });
    recordRetainedProcessInventoryGauges(observability, [
      { ownerState: "completed", activeCount: 2, terminalOwnerCount: 2 },
      { ownerState: "future-state", activeCount: 3, terminalOwnerCount: 1 },
    ]);
    recordRetainedProcessInventoryGauges(observability, [
      { ownerState: "completed", activeCount: 4, terminalOwnerCount: 4 },
      { ownerState: "future-state", activeCount: 3, terminalOwnerCount: 2 },
    ]);
    recordExpiredDrainingSandboxLeaseGauges(observability, [
      { backend: "modal", ageBucket: "1h_1d", count: 7 },
      { backend: "future-backend", ageBucket: "gte_1d", count: 2 },
    ]);
    recordRetainedProcessReconciliation(observability, "settlement_failed");
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_retained_processes_active\{[^}]*owner_state="completed"[^}]*\} 4/,
    );
    expect(metrics).toMatch(
      /opengeni_retained_processes_active\{[^}]*owner_state="running"[^}]*\} 0/,
    );
    expect(metrics).toMatch(
      /opengeni_retained_processes_active\{[^}]*owner_state="unknown"[^}]*\} 3/,
    );
    for (const ownerState of ["background_running", "background_stopping"]) {
      expect(metrics).toMatch(
        new RegExp(
          `opengeni_retained_processes_terminal_owner_backlog\\{[^}]*owner_state="${ownerState}"[^}]*\\} 0`,
        ),
      );
    }
    expect(metrics).toMatch(
      /opengeni_retained_process_reconciliation_total\{[^}]*outcome="settlement_failed"[^}]*\} 1/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_leases_expired_draining\{[^}]*age_bucket="1h_1d"[^}]*backend="modal"[^}]*\} 7/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_leases_expired_draining\{[^}]*age_bucket="gte_1d"[^}]*backend="unknown"[^}]*\} 2/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_leases_expired_draining\{[^}]*age_bucket="lt_5m"[^}]*backend="modal"[^}]*\} 0/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_leases_expired_draining\{[^}]*age_bucket="lt_5m"[^}]*backend="cloudflare"[^}]*\} 0/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_leases_expired_draining\{[^}]*age_bucket="lt_5m"[^}]*backend="vercel"[^}]*\} 0/,
    );
    expect(metrics).not.toContain("opengeni_retained_process_terminal_owner_backlog_growth_total");
  });
});
