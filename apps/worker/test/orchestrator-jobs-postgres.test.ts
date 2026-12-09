import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import { ORCHESTRATOR_STEP_POLICIES, ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { createDb, type DbClient } from "@opengeni/db";
import {
  createOrchestratorWorkflowFacade,
  openOrchestratorJobStarts,
  ORCHESTRATOR_JOB_QUEUES,
  type OrchestratorJobs,
  type OrchestratorJobStarts,
  orchestratorRetryDelayMs,
  type OrchestratorStepPolicy,
} from "@opengeni/orchestrator/jobs";
import { orchestratorDbosSchema } from "@opengeni/orchestrator/testing";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  JOB_WORKFLOW_DEFINITIONS,
  JOB_WORKFLOW_TYPES,
  jobStepDefinition,
} from "../src/orchestrator/jobs/definitions";
import { openPostgresJobsRuntime, type PostgresJobsRuntime } from "@opengeni/orchestrator/jobs";
import { POSTGRES_INTERNAL_JOB_SCHEDULES } from "../src/orchestrator/jobs/worker-jobs";

// Read from the worker entry's source so the test does not start its imports.
const workerEntry = readFileSync(join(import.meta.dir, "../src/index.ts"), "utf8");
const entryConstant = (name: string) => {
  const match = new RegExp(`export const ${name} = ([^;]+);`).exec(workerEntry);
  if (!match) throw new Error(`${name} not found`);
  return Function(`return (${match[1]});`)() as string | number;
};
const FILE_UPLOAD_REAPER_SCHEDULE_ID = entryConstant("FILE_UPLOAD_REAPER_SCHEDULE_ID");
const FILE_UPLOAD_REAPER_PERIOD_MS = entryConstant("FILE_UPLOAD_REAPER_PERIOD_MS");
const SESSION_STORAGE_MAINTENANCE_SCHEDULE_ID = entryConstant(
  "SESSION_STORAGE_MAINTENANCE_SCHEDULE_ID",
);
const SESSION_STORAGE_MAINTENANCE_PERIOD_MS = entryConstant(
  "SESSION_STORAGE_MAINTENANCE_PERIOD_MS",
);

// The Postgres orchestrator's job engine (DBOS Transact) on real PostgreSQL,
// on the restricted runtime role with FORCE RLS (docs/postgres-orchestrator.md
// §2.3). DBOS allows one launch per process, so each test opens at most one
// runtime at a time; other processes' starts use a DBOS client.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let dbos = "";
const runtimes: PostgresJobsRuntime[] = [];
const clients: Array<{ close: () => Promise<void> }> = [];

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-jobs", "og_jobs");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  dbos = orchestratorDbosSchema(shared.schema);
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
}, 300_000);

// Every test's runtimes share the queues, so none may outlive its test.
afterEach(async () => {
  for (const opened of runtimes.splice(0)) await opened.close().catch(() => undefined);
  await Promise.allSettled(clients.splice(0).map((opened) => opened.close()));
  // Nor may their leftover runs reach the next test's runtime.
  if (shared) {
    await shared.admin.unsafe(
      `delete from ${dbos}.workflow_status; delete from ${dbos}.workflow_input;
       delete from ${dbos}.workflow_schedules; delete from ${shared.schema}.orchestrator_processes`,
    );
  }
}, 60_000);

afterAll(async () => {
  for (const opened of runtimes) await opened.close().catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 120_000);

const log = {
  info: () => undefined,
  warn: (message: string, attributes?: Record<string, unknown>) => {
    if (process.env.OPENGENI_TEST_VERBOSE === "1") console.warn(message, attributes);
  },
};

type Calls = Array<{ name: string; args: unknown[]; attempt: number }>;

const settings = () => ({ databaseUrl: shared!.appUrl, dbSchema: shared!.schema });

async function runtime(
  activities: Record<string, unknown>,
  options: {
    role?: "control" | "turn";
    onWorkflowDone?: Parameters<typeof openPostgresJobsRuntime>[0]["onWorkflowDone"];
    pollMs?: number;
    liveness?: Parameters<typeof openPostgresJobsRuntime>[0]["liveness"];
  } = {},
) {
  const opened = await openPostgresJobsRuntime({
    workflows: ORCHESTRATOR_WORKFLOWS,
    settings: settings(),
    db: client!.db,
    role: options.role ?? "control",
    definitions: jobStepDefinition,
    log,
    pollMs: options.pollMs ?? 100,
    shutdownGraceMs: 2_000,
    ...(options.onWorkflowDone ? { onWorkflowDone: options.onWorkflowDone } : {}),
    ...(options.liveness ? { liveness: options.liveness } : {}),
  });
  runtimes.push(opened);
  await opened.runLanes(activities);
  return opened;
}

async function closeRuntime(opened: PostgresJobsRuntime) {
  runtimes.splice(runtimes.indexOf(opened), 1);
  await opened.close();
}

/** Starts from a process that runs no job (the API): a DBOS client, never launched. */
async function sender(): Promise<{
  jobs: OrchestratorJobs;
  dbos: OrchestratorJobStarts["client"];
}> {
  const opened = await openOrchestratorJobStarts({
    settings: settings(),
    db: client!.db,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
  clients.push(opened);
  return { jobs: opened.jobs, dbos: opened.client };
}

function recorder(
  calls: Calls,
  name: string,
  impl: (...args: unknown[]) => unknown = () => undefined,
) {
  return async (...args: unknown[]) => {
    calls.push({ name, args, attempt: Context.current().info.attempt });
    return await impl(...args);
  };
}

async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting; last value ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function runsOf(workflowId: string) {
  return await shared!.admin.unsafe<
    { id: string; status: string; executor: string | null; recoveries: number }[]
  >(
    `select workflow_uuid as id, status, executor_id as executor,
       recovery_attempts::int as recoveries
     from ${dbos}.workflow_status where attributes->>'workflowId' = $1 order by created_at`,
    [workflowId],
  );
}

/** Record `executor` as having dequeued the run and started its attempt, as DBOS's dequeue does. */
async function claimFor(workflowId: string, executor: string) {
  await shared!.admin.unsafe(
    `update ${dbos}.workflow_status set status = 'PENDING', executor_id = $2,
       recovery_attempts = recovery_attempts + 1, application_version = 'opengeni-jobs-1',
       started_at_epoch_ms = (extract(epoch from now()) * 1000)::bigint
     where attributes->>'workflowId' = $1`,
    [workflowId, executor],
  );
}

const skip = () => !shared;
let sequence = 0;
const unique = (prefix: string) => `${prefix}-${process.pid}-${Date.now()}-${(sequence += 1)}`;

describe("job model", () => {
  test("every non-session workflow type has an entry and step definitions", () => {
    const source = readFileSync(join(import.meta.dir, "../src/workflows.ts"), "utf8");
    const exported = [...new Set(source.match(/\b[a-z][A-Za-z]*Workflow(?:V2)?\b/g) ?? [])].filter(
      (name) => name !== "sessionWorkflow",
    );
    expect(exported.length).toBeGreaterThanOrEqual(29);
    expect([...JOB_WORKFLOW_TYPES].sort()).toEqual([...exported].sort());
    expect(Object.keys(ORCHESTRATOR_WORKFLOWS).sort()).toEqual([...exported].sort());
    for (const [type, entry] of Object.entries(ORCHESTRATOR_WORKFLOWS)) {
      const steps = JOB_WORKFLOW_DEFINITIONS[type]!;
      expect(steps[entry.firstStep]).toBeDefined();
      // A first step gets an extra attempt exactly when it handles exhaustion
      // itself and its attempts are limited.
      const handles =
        steps[entry.firstStep]!.onFailure !== undefined && entry.policy.maximumAttempts > 0;
      expect(`${type}:${entry.extraAttempts ?? 0}`).toBe(`${type}:${handles ? 1 : 0}`);
    }
  });

  test("retry delays follow Temporal's backoff (coefficient 2, capped)", () => {
    const policy = ORCHESTRATOR_STEP_POLICIES.deleteTransientObjects;
    expect([1, 2, 3, 7, 8].map((attempt) => orchestratorRetryDelayMs(policy, attempt))).toEqual([
      30_000, 60_000, 120_000, 1_920_000, 3_600_000,
    ]);
    expect(
      orchestratorRetryDelayMs(ORCHESTRATOR_STEP_POLICIES.dispatchSessionWorkflowWakes, 1),
    ).toBe(1_000);
  });

  test("internal cron schedules keep the Temporal Schedule ids and periods", () => {
    expect(
      POSTGRES_INTERNAL_JOB_SCHEDULES.map((schedule) => [schedule.scheduleId, schedule.periodMs]),
    ).toEqual([
      [FILE_UPLOAD_REAPER_SCHEDULE_ID, FILE_UPLOAD_REAPER_PERIOD_MS],
      [SESSION_STORAGE_MAINTENANCE_SCHEDULE_ID, SESSION_STORAGE_MAINTENANCE_PERIOD_MS],
    ]);
  });
});

describe("job engine on PostgreSQL", () => {
  test("starts a workflow, runs its activity in an activity Context and records the outcome", async () => {
    if (skip()) return;
    const calls: Calls = [];
    const done: string[] = [];
    const engine = await runtime(
      { indexDocument: recorder(calls, "indexDocument", () => ({ indexed: true })) },
      { onWorkflowDone: (data) => void done.push(data.workflowId) },
    );
    const workflowId = unique("document-index");
    await engine.workflow.start("documentIndexWorkflow", {
      workflowId,
      args: [{ documentId: "d1" }],
    });
    const status = await until(
      async () => (await engine.workflow.getHandle(workflowId).describe()).status.name,
      (name) => name !== "RUNNING",
    );
    expect(status).toBe("COMPLETED");
    expect(calls).toEqual([{ name: "indexDocument", args: [{ documentId: "d1" }], attempt: 1 }]);
    expect(done).toContain(workflowId);
    await expect(engine.workflow.getHandle(unique("absent")).describe()).rejects.toBeInstanceOf(
      WorkflowNotFoundError,
    );
  }, 60_000);

  test("retries a failed step with the activity's retry policy and attempt numbers", async () => {
    if (skip()) return;
    const calls: Calls = [];
    let failures = 2;
    const engine = await runtime({
      dispatchSessionWorkflowWakes: recorder(calls, "dispatch", () => {
        if (failures-- > 0) throw new Error("transient");
        return { delivered: 1 };
      }),
    });
    const workflowId = unique("wake-dispatch");
    await engine.workflow.start("sessionWorkflowWakeDispatcherWorkflow", { workflowId });
    await until(
      async () => (await engine.workflow.getHandle(workflowId).describe()).status.name,
      (name) => name === "COMPLETED",
      30_000,
    );
    expect(calls.map((call) => call.attempt)).toEqual([1, 2, 3]);
  }, 60_000);

  test("a step whose attempts are exhausted fails the workflow; a non-retryable failure is final at once", async () => {
    if (skip()) return;
    const calls: Calls = [];
    const engine = await runtime({
      indexKnowledge: recorder(calls, "indexKnowledge", () => {
        throw new Error("boom");
      }),
      advanceAccountDeletion: recorder(calls, "advance", () => {
        throw ApplicationFailure.nonRetryable("bad request", "invalid");
      }),
    });
    const knowledge = unique("knowledge");
    const deletion = unique("account-deletion");
    await engine.workflow.start("knowledgeIndexingWorkflow", { workflowId: knowledge });
    await engine.workflow.start("accountDeletionWorkflow", {
      workflowId: deletion,
      args: [{ requestId: "r" }],
    });
    for (const id of [knowledge, deletion]) {
      expect(
        await until(
          async () => (await engine.workflow.getHandle(id).describe()).status.name,
          (name) => name !== "RUNNING",
        ),
      ).toBe("FAILED");
    }
    expect(calls.filter((call) => call.name === "indexKnowledge")).toHaveLength(1);
    expect(calls.filter((call) => call.name === "advance")).toHaveLength(1);
  }, 60_000);

  test("workflow id reuse policies match Temporal's", async () => {
    if (skip()) return;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let failNext = true;
    const engine = await runtime({
      restoreArchivedSessions: async () => await gate,
      reconcileVideoGenerationOperation: async () => ({ action: "terminal" }),
      verifyRigVersion: async () => {
        if (failNext) {
          failNext = false;
          throw new Error("rig build failed");
        }
      },
    });
    // Running: every policy reports already started.
    const running = unique("restore");
    await engine.workflow.start("sessionArchiveRestoreWorkflow", {
      workflowId: running,
      args: [{}],
    });
    for (const policy of ["ALLOW_DUPLICATE", "ALLOW_DUPLICATE_FAILED_ONLY", "REJECT_DUPLICATE"]) {
      await expect(
        engine.workflow.start("sessionArchiveRestoreWorkflow", {
          workflowId: running,
          workflowIdReusePolicy: policy,
          args: [{}],
        }),
      ).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
    }
    release();
    await until(
      async () => (await engine.workflow.getHandle(running).describe()).status.name,
      (s) => s === "COMPLETED",
    );
    // Completed: ALLOW_DUPLICATE starts again, FAILED_ONLY and REJECT do not.
    await expect(
      engine.workflow.start("sessionArchiveRestoreWorkflow", {
        workflowId: running,
        workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
        args: [{}],
      }),
    ).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
    await engine.workflow.start("sessionArchiveRestoreWorkflow", {
      workflowId: running,
      args: [{}],
    });

    const video = unique("video-generation");
    await engine.workflow.start("videoGenerationWorkflow", {
      workflowId: video,
      workflowIdReusePolicy: "REJECT_DUPLICATE",
      args: [{ accountId: "a", workspaceId: "w", operationId: "o" }],
    });
    // Turn-lane work is not taken by a control runtime.
    await Bun.sleep(1_000);
    expect((await runsOf(video)).map((run) => run.status)).toEqual(["ENQUEUED"]);
    await expect(
      engine.workflow.start("videoGenerationWorkflow", {
        workflowId: video,
        workflowIdReusePolicy: "REJECT_DUPLICATE",
        args: [{}],
      }),
    ).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);

    // Failed: FAILED_ONLY starts again.
    const rig = unique("rig");
    await engine.workflow.start("rigVerificationWorkflow", {
      workflowId: rig,
      workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
      args: [{ workspaceId: "w", versionId: "v" }],
    });
    await until(
      async () => (await engine.workflow.getHandle(rig).describe()).status.name,
      (s) => s === "FAILED",
    );
    await engine.workflow.start("rigVerificationWorkflow", {
      workflowId: rig,
      workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
      args: [{ workspaceId: "w", versionId: "v" }],
    });
    await until(
      async () => (await engine.workflow.getHandle(rig).describe()).status.name,
      (s) => s === "COMPLETED",
    );

    // A turn worker takes the turn lane; a completed REJECT_DUPLICATE id stays taken.
    await closeRuntime(engine);
    const turn = await runtime(
      { reconcileVideoGenerationOperation: async () => ({ action: "terminal" }) },
      { role: "turn" },
    );
    await until(
      async () => (await turn.workflow.getHandle(video).describe()).status.name,
      (s) => s === "COMPLETED",
    );
    await expect(
      turn.workflow.start("videoGenerationWorkflow", {
        workflowId: video,
        workflowIdReusePolicy: "REJECT_DUPLICATE",
        args: [{}],
      }),
    ).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
  }, 90_000);

  test("startDelay and step delays become DBOS delays", async () => {
    if (skip()) return;
    const started: number[] = [];
    const engine = await runtime({
      deleteTransientObjects: async () => void started.push(Date.now()),
      reconcileSessionTitleOperation: async () => ({ action: "terminal" }),
    });
    const workflowId = unique("transient-object-deletion");
    const requested = Date.now();
    await engine.workflow.start("transientObjectDeletionWorkflow", {
      workflowId,
      startDelay: 2_500,
      args: [{ workspaceId: "w", objectKeys: ["k"] }],
    });
    await until(
      async () => started.length,
      (count) => count === 1,
    );
    expect(started[0]! - requested).toBeGreaterThanOrEqual(2_400);
  }, 60_000);

  test("starts from this process, a caller's transaction and the API are taken at the next queue poll", async () => {
    if (skip()) return;
    const ran = new Map<string, number>();
    // DBOS has no wake-up: every start waits for the next poll of its queue.
    const pollMs = 1_000;
    const engine = await runtime(
      {
        indexDocument: async (input: { documentId: string }) =>
          void ran.set(input.documentId, Date.now()),
      },
      { pollMs },
    );
    const api = await sender();
    const ranAfter = async (key: string, fromMs: number) => {
      await until(
        async () => ran.has(key),
        (done) => done,
      );
      return ran.get(key)! - fromMs;
    };
    const pickups: Record<string, number> = {};
    for (const round of [1, 2, 3]) {
      await Bun.sleep(1_700);
      const localAt = Date.now();
      await engine.workflow.start("documentIndexWorkflow", {
        workflowId: unique("document-index"),
        args: [{ documentId: `local-${round}` }],
      });
      pickups[`local-${round}`] = await ranAfter(`local-${round}`, localAt);
      await Bun.sleep(1_300);
      const txAt = Date.now();
      await client!.db.transaction(async (tx) => {
        await engine.jobs.startWorkflow(
          {
            workflowType: "documentIndexWorkflow",
            workflowId: unique("document-index"),
            input: { documentId: `transactional-${round}` },
          },
          tx,
        );
      });
      pickups[`transactional-${round}`] = await ranAfter(`transactional-${round}`, txAt);
      await Bun.sleep(1_100);
      const apiAt = Date.now();
      await createOrchestratorWorkflowFacade(api.jobs).start("documentIndexWorkflow", {
        workflowId: unique("document-index"),
        args: [{ documentId: `api-${round}` }],
      });
      pickups[`api-${round}`] = await ranAfter(`api-${round}`, apiAt);
    }
    console.info(`start to handler (ms): ${JSON.stringify(pickups)}`);
    for (const ms of Object.values(pickups)) expect(ms).toBeLessThan(pollMs + 1_000);
  }, 90_000);

  test("a multi-step workflow carries its state and run id across steps", async () => {
    if (skip()) return;
    const calls: Calls = [];
    const runIds = new Set<string>();
    const activities: Record<string, unknown> = {};
    for (const name of [
      "reapExpiredFileUploads",
      "maintainRetainedScreenshots",
      "maintainBrowserStateArtifacts",
      "recoverVideoGenerationWorkflows",
      "recoverSessionTitleWorkflows",
      "recoverRecordingWorkflows",
      "applyRecordingRetention",
      "reconcileRecentModelCallFacts",
      "recordRecentTurnTimingProfiles",
      "sweepUnusedNangoConnections",
    ]) {
      activities[name] = recorder(
        calls,
        name,
        () => void runIds.add(Context.current().info.workflowExecution.runId),
      );
    }
    const engine = await runtime(activities);
    const workflowId = unique("file-upload-reaper");
    await engine.workflow.start("fileUploadReaperWorkflow", { workflowId });
    await until(
      async () => (await engine.workflow.getHandle(workflowId).describe()).status.name,
      (s) => s === "COMPLETED",
    );
    expect(calls.map((call) => call.name)).toEqual(Object.keys(activities));
    expect(runIds.size).toBe(1);
    expect([...runIds][0]!.startsWith("pg:")).toBe(true);
  }, 60_000);

  test("a heartbeat timeout cancels the attempt with TIMED_OUT and retries it", async () => {
    if (skip()) return;
    const reasons: string[] = [];
    let attempts = 0;
    const engine = await runtime({
      drainSandboxLease: async () => {
        attempts += 1;
        if (attempts > 1) return;
        // Never heartbeats: the local watchdog cancels after the heartbeat timeout.
        try {
          await Context.current().cancelled;
        } catch (error) {
          reasons.push((error as { message?: string }).message ?? "");
          throw error;
        }
      },
    });
    const policy: OrchestratorStepPolicy = {
      startToCloseSeconds: 60,
      heartbeatSeconds: 1,
      maximumAttempts: 0,
      initialIntervalSeconds: 1,
      maximumIntervalSeconds: 1,
    };
    const workflowId = unique("sandbox-drain");
    await engine.jobs.startWorkflow({
      workflowType: "sandboxDrainWorkflow",
      workflowId,
      input: { target: {} },
      policy,
    });
    await until(
      async () => (await engine.workflow.getHandle(workflowId).describe()).status.name,
      (s) => s === "COMPLETED",
    );
    expect(attempts).toBe(2);
    expect(reasons).toEqual(["TIMED_OUT"]);
  }, 60_000);

  test("a lost last attempt still runs the step's failure handling (worker_stopped)", async () => {
    if (skip()) return;
    const settled: unknown[] = [];
    const policy: OrchestratorStepPolicy = {
      startToCloseSeconds: 60,
      heartbeatSeconds: 10,
      maximumAttempts: 1,
      initialIntervalSeconds: 1,
      maximumIntervalSeconds: 1,
    };
    const workflowId = unique("recording-transcript");
    const { jobs } = await sender();
    await jobs.startWorkflow({
      workflowType: "recordingTranscriptWorkflow",
      workflowId,
      input: {
        accountId: "a",
        workspaceId: "w",
        recordingId: "r",
        versionId: "v",
        ownerSubjectId: "s",
      },
      policy,
    });
    // An executor that is gone (no orchestrator_processes row) took the only
    // attempt, the way DBOS's dequeue records it, and died mid-attempt.
    await claimFor(workflowId, "gone-executor");
    const calls: Calls = [];
    const engine = await runtime(
      {
        transcribeRecordingVersion: recorder(calls, "transcribe"),
        failRecordingTranscript: recorder(calls, "settle", (input) => void settled.push(input)),
      },
      { liveness: { liveMs: 1_000, recoverEveryMs: 200 } },
    );
    await until(
      async () => (await engine.workflow.getHandle(workflowId).describe()).status.name,
      (s) => s === "COMPLETED",
      30_000,
    );
    expect(calls.map((call) => call.name)).toEqual(["settle"]);
    expect(settled[0]).toMatchObject({ errorCode: "worker_stopped", processingOwner: "v" });
  }, 60_000);

  // DBOS recovers only its own executor id at launch. A control worker
  // re-enqueues the runs of executors with no live orchestrator_processes
  // beat (DBOS.recoverWorkflows); an executor that still beats is left alone.
  test("a dead executor's runs are recovered; a live executor's runs are not", async () => {
    if (skip()) return;
    const { jobs } = await sender();
    // A step with retries left (summaries: 5 attempts): the lost attempt
    // counts as one, as a timed-out attempt does on Temporal.
    const dead = unique("summary");
    const alive = unique("summary");
    for (const [workflowId, documentId] of [
      [dead, "dead"],
      [alive, "alive"],
    ] as const) {
      await jobs.startWorkflow({
        workflowType: "recordingImportedSummaryWorkflow",
        workflowId,
        input: { documentId },
      });
    }
    await claimFor(dead, "dead-executor");
    await claimFor(alive, "live-executor");
    await shared!.admin.unsafe(
      `insert into ${shared!.schema}.orchestrator_processes
         (process_id, role, release, drain, engine_running, moves_seen, seen_at)
       values ('live-executor', 'control', 'test', 'auto', true, '{}'::text[], now()),
              ('dead-executor', 'control', 'test', 'auto', true, '{}'::text[], now() - interval '1 hour')`,
    );
    // The live executor keeps beating.
    const beat = setInterval(() => {
      void shared!.admin
        .unsafe(
          `update ${shared!.schema}.orchestrator_processes set seen_at = now()
           where process_id = 'live-executor'`,
        )
        .catch(() => undefined);
    }, 500);
    const calls: Calls = [];
    const engine = await runtime(
      { summarizeImportedRecording: recorder(calls, "summarize") },
      { liveness: { liveMs: 5_000, recoverEveryMs: 200 } },
    ).catch((error: unknown) => {
      clearInterval(beat);
      throw error;
    });
    await until(
      async () => (await engine.workflow.getHandle(dead).describe()).status.name,
      (s) => s === "COMPLETED",
      30_000,
    );
    // Its in-flight attempt is re-run: attempt 2 (the lost one counts).
    expect(calls).toEqual([{ name: "summarize", args: [{ documentId: "dead" }], attempt: 2 }]);
    await Bun.sleep(1_500);
    expect((await runsOf(alive)).map((run) => [run.status, run.executor])).toEqual([
      ["PENDING", "live-executor"],
    ]);
    // Once that executor stops beating, it is dead too.
    clearInterval(beat);
    await shared!.admin.unsafe(
      `update ${shared!.schema}.orchestrator_processes set seen_at = now() - interval '1 hour'
       where process_id = 'live-executor'`,
    );
    await until(
      async () => (await engine.workflow.getHandle(alive).describe()).status.name,
      (s) => s === "COMPLETED",
      30_000,
    );
  }, 60_000);

  test("an executor that cannot confirm its beat fences itself before a peer may recover it", async () => {
    if (skip()) return;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reasons: string[] = [];
    const engine = await runtime(
      {
        summarizeImportedRecording: async () => {
          try {
            await Promise.race([gate, Context.current().cancelled]);
          } catch (error) {
            reasons.push((error as { message?: string }).message ?? "");
            throw error;
          }
        },
      },
      { liveness: { liveMs: 6_000, beatMs: 200, fenceMs: 1_500, recoverEveryMs: 200 } },
    );
    const workflowId = unique("summary");
    await engine.workflow.start("recordingImportedSummaryWorkflow", {
      workflowId,
      args: [{}],
    });
    await until(
      async () => (await runsOf(workflowId)).map((run) => run.status).join(),
      (status) => status === "PENDING",
    );
    // The beat's table is unreachable for this process (its writes fail).
    await shared!.admin.unsafe(
      `revoke update on ${shared!.schema}.orchestrator_processes from opengeni_app`,
    );
    try {
      await until(
        async () => reasons.length,
        (count) => count === 1,
      );
      expect(reasons).toEqual(["WORKER_SHUTDOWN"]);
    } finally {
      await shared!.admin.unsafe(
        `grant update on ${shared!.schema}.orchestrator_processes to opengeni_app`,
      );
    }
    release();
    // Beating again, it relaunches and its own recovery re-runs the step.
    await until(
      async () => (await engine.workflow.getHandle(workflowId).describe()).status.name,
      (s) => s === "COMPLETED",
      30_000,
    );
  }, 60_000);

  test("signalWithStart coalesces requests into a run that has not started yet", async () => {
    if (skip()) return;
    const { jobs } = await sender();
    const workflowId = unique("wake-dispatcher");
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        jobs.signalWithStart({
          workflowType: "sessionWorkflowWakeDispatcherWorkflow",
          workflowId,
          input: null,
        }),
      ),
    );
    expect(results.filter((result) => result === "started")).toHaveLength(1);
    const [row] = await shared!.admin.unsafe(
      `select count(*)::int as queued from ${dbos}.workflow_status
       where attributes->>'workflowId' = $1 and status in ('ENQUEUED', 'DELAYED')`,
      [workflowId],
    );
    expect(row!.queued).toBe(1);
  }, 60_000);

  test("drain stops taking jobs while in-flight steps finish", async () => {
    if (skip()) return;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: Calls = [];
    const engine = await runtime({
      summarizeImportedRecording: recorder(calls, "summarize", async () => await gate),
    });
    const first = unique("summary");
    await engine.workflow.start("recordingImportedSummaryWorkflow", {
      workflowId: first,
      args: [{}],
    });
    await until(
      async () => calls.length,
      (count) => count === 1,
    );
    engine.drain();
    const second = unique("summary");
    await engine.workflow.start("recordingImportedSummaryWorkflow", {
      workflowId: second,
      args: [{}],
    });
    release();
    await until(
      async () => (await engine.workflow.getHandle(first).describe()).status.name,
      (s) => s === "COMPLETED",
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(calls).toHaveLength(1);
    expect((await engine.workflow.getHandle(second).describe()).status.name).toBe("RUNNING");
    await closeRuntime(engine);
    // Another runtime (the other engine replica) picks the queued job up.
    const next = await runtime({ summarizeImportedRecording: recorder(calls, "summarize") });
    await until(
      async () => (await next.workflow.getHandle(second).describe()).status.name,
      (s) => s === "COMPLETED",
    );
  }, 60_000);

  test("internal maintenance crons register and unregister idempotently", async () => {
    if (skip()) return;
    const engine = await runtime({});
    await engine.applyCrons(POSTGRES_INTERNAL_JOB_SCHEDULES);
    await engine.applyCrons(POSTGRES_INTERNAL_JOB_SCHEDULES);
    const rows = await shared!.admin.unsafe(
      `select schedule_name, schedule, cron_timezone, queue_name
       from ${dbos}.workflow_schedules order by schedule_name`,
    );
    expect(
      rows.map((row) => [row.schedule_name, row.schedule, row.cron_timezone, row.queue_name]),
    ).toEqual([
      [FILE_UPLOAD_REAPER_SCHEDULE_ID, "*/15 * * * *", "UTC", ORCHESTRATOR_JOB_QUEUES.control],
      [
        SESSION_STORAGE_MAINTENANCE_SCHEDULE_ID,
        "*/5 * * * *",
        "UTC",
        ORCHESTRATOR_JOB_QUEUES.control,
      ],
    ]);
    await engine.removeCrons(POSTGRES_INTERNAL_JOB_SCHEDULES.map((cron) => cron.scheduleId));
    expect(await shared!.admin.unsafe(`select 1 from ${dbos}.workflow_schedules`)).toHaveLength(0);
  }, 60_000);

  test("the worker entry opens nothing by default and runs lanes plus the schedule tick otherwise", async () => {
    if (skip()) return;
    const { openPostgresWorkerJobs } = await import("../src/orchestrator/jobs/worker-jobs");
    const { testSettings } = await import("@opengeni/testing/settings");
    const workerSettings = testSettings({ databaseUrl: shared!.appUrl, dbSchema: shared!.schema });
    const lines: string[] = [];
    const observability = {
      info: (message: string) => void lines.push(`info ${message}`),
      warn: (message: string) => void lines.push(`warn ${message}`),
      error: (message: string) => void lines.push(`error ${message}`),
    } as never;
    expect(
      await openPostgresWorkerJobs({
        settings: workerSettings,
        engines: {
          primary: "temporal",
          temporal: true,
          postgres: false,
          postgresDrainNeedsMarker: false,
        },
        db: client!.db,
        role: "control",
        observability,
      }),
    ).toBeUndefined();
    const opened = await openPostgresWorkerJobs({
      settings: workerSettings,
      engines: {
        primary: "temporal",
        temporal: true,
        postgres: true,
        postgresDrainNeedsMarker: false,
      },
      db: client!.db,
      role: "control",
      observability,
      runtime: { pollMs: 100, shutdownGraceMs: 1_000 },
    });
    expect(opened?.primary).toBe(false);
    // A Postgres-owned schedule that is due: the control worker's tick fires
    // it, on the database as the migrations leave it (no extra grant).
    const { bootstrapWorkspace, createScheduledTask } = await import("@opengeni/db");
    const { databaseClockMs, saveScheduledTaskOrchestration, withScheduledTaskScope } =
      await import("@opengeni/orchestrator/testing");
    const scope = (
      await bootstrapWorkspace(client!.db, {
        accountExternalSource: "test",
        accountExternalId: crypto.randomUUID(),
        accountName: "Worker entry tick",
        workspaceExternalSource: "test",
        workspaceExternalId: crypto.randomUUID(),
        workspaceName: "Worker entry tick",
        subjectId: crypto.randomUUID(),
      })
    ).workspaceGrants[0]!;
    const task = await createScheduledTask(client!.db, {
      ...scope,
      name: "Worker entry tick",
      status: "active",
      schedule: { type: "interval", everySeconds: 2 },
      temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
      metadata: {},
      createdBy: { kind: "subject", subjectId: scope.subjectId },
    });
    await withScheduledTaskScope(client!.db, task, async (tx) => {
      const nowMs = await databaseClockMs(tx);
      await saveScheduledTaskOrchestration(tx, {
        taskId: task.id,
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        backend: "postgres",
        temporalScheduleId: task.temporalScheduleId,
        appliedSchedule: task.schedule,
        overlapPolicy: "allow_all",
        paused: false,
        nextFireAtMs: nowMs - 1_000,
        processedThroughMs: nowMs - 5_000,
        specUpdatedAtMs: nowMs - 5_000,
        bufferedFireAtMs: null,
        runningFireKey: null,
        remainingActions: null,
        claimUntilMs: null,
        handover: null,
      });
    });
    await opened!.run({});
    await until(
      async () =>
        await shared!.admin.unsafe<{ n: number }[]>(
          `select count(*)::int as n from ${dbos}.workflow_status
           where attributes->>'workflowId' like $1`,
          [`${task.temporalScheduleId}-workflow-%`],
        ),
      (found) => (found[0]?.n ?? 0) >= 1,
    );
    expect(lines.some((line) => line.includes("Scheduled task tick failed"))).toBe(false);
    await opened!.close();
  }, 60_000);
});
