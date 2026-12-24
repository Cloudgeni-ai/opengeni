import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import { ORCHESTRATOR_STEP_POLICIES, ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { createDb, type DbClient } from "@opengeni/db";
import {
  createOrchestratorNotificationSource,
  type OrchestratorNotificationSource,
} from "@opengeni/orchestrator";
import {
  createOrchestratorPgBoss,
  createOrchestratorWorkflowFacade,
  ORCHESTRATOR_JOB_QUEUES,
  OrchestratorJobs,
  orchestratorStepJobOptions,
  type OrchestratorStepPolicy,
} from "@opengeni/orchestrator/jobs";
import { orchestratorJobsSchema } from "@opengeni/orchestrator/testing";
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
import {
  POSTGRES_INTERNAL_JOB_SCHEDULES,
  registerPostgresInternalSchedules,
  unregisterPostgresInternalSchedules,
} from "../src/orchestrator/jobs/worker-jobs";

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

// The Postgres orchestrator's job engine on real PostgreSQL, on the restricted
// runtime role with FORCE RLS (docs/postgres-orchestrator.md §2.3).

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
const runtimes: PostgresJobsRuntime[] = [];

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-jobs", "og_jobs");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
}, 300_000);

// Every test's runtimes share the queues, so none may outlive its test.
afterEach(async () => {
  await Promise.allSettled(runtimes.splice(0).map((opened) => opened.close()));
  // Nor may their leftover retries reach the next test's runtime.
  if (shared) await shared.admin.unsafe(`delete from ${orchestratorJobsSchema(shared.schema)}.job`);
}, 60_000);

afterAll(async () => {
  await Promise.allSettled(runtimes.map((opened) => opened.close()));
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

async function runtime(
  activities: Record<string, unknown>,
  options: {
    role?: "control" | "turn";
    onWorkflowDone?: Parameters<typeof openPostgresJobsRuntime>[0]["onWorkflowDone"];
    idlePollMs?: number;
    idlePollStartMs?: number;
    notifications?: OrchestratorNotificationSource;
    definitions?: Parameters<typeof openPostgresJobsRuntime>[0]["definitions"];
    unknownStepRetryMs?: number;
    unknownStepGiveUpMs?: number;
    log?: typeof log;
    db?: DbClient["db"];
  } = {},
) {
  const opened = await openPostgresJobsRuntime({
    workflows: ORCHESTRATOR_WORKFLOWS,
    settings: { dbSchema: shared!.schema },
    db: options.db ?? client!.db,
    role: options.role ?? "control",
    definitions: options.definitions ?? jobStepDefinition,
    log: options.log ?? log,
    idlePollMs: options.idlePollMs ?? 100,
    ...(options.idlePollStartMs ? { idlePollStartMs: options.idlePollStartMs } : {}),
    ...(options.unknownStepRetryMs ? { unknownStepRetryMs: options.unknownStepRetryMs } : {}),
    ...(options.unknownStepGiveUpMs ? { unknownStepGiveUpMs: options.unknownStepGiveUpMs } : {}),
    shutdownGraceMs: 2_000,
    ...(options.onWorkflowDone ? { onWorkflowDone: options.onWorkflowDone } : {}),
    ...(options.notifications ? { notifications: options.notifications } : {}),
  });
  opened.runLanes(activities);
  runtimes.push(opened);
  return opened;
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

  test("step policies map to pg-boss retry options", () => {
    expect(orchestratorStepJobOptions(ORCHESTRATOR_STEP_POLICIES.deleteTransientObjects)).toEqual({
      retryLimit: 49,
      retryDelay: 30,
      retryBackoff: true,
      retryDelayMax: 3_600,
      expireInSeconds: 150,
    });
    expect(
      orchestratorStepJobOptions(ORCHESTRATOR_STEP_POLICIES.transcribeRecordingVersion, 1),
    ).toMatchObject({
      retryLimit: 6,
      heartbeatSeconds: 180,
    });
    expect(
      orchestratorStepJobOptions(ORCHESTRATOR_STEP_POLICIES.dispatchSessionWorkflowWakes)
        .retryLimit,
    ).toBe(1_000_000);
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

  test("a finished step whose result write loses its connection is not run again", async () => {
    if (skip()) return;
    const jobs = orchestratorJobsSchema(shared!.schema);
    await shared!.admin.unsafe(`create sequence public.job_result_drop;
      create function public.drop_job_result() returns trigger
        language plpgsql security definer as $drop$ begin
          if new.state = 'completed' and old.state = 'active'
            and nextval('public.job_result_drop') = 1 then
            perform pg_terminate_backend(pg_backend_pid());
            perform pg_sleep(1);
          end if;
          return new;
        end $drop$;
      create trigger drop_job_result before update on ${jobs}.job
        for each row execute function public.drop_job_result()`);
    try {
      const calls: Calls = [];
      const done: string[] = [];
      const engine = await runtime(
        { indexDocument: recorder(calls, "indexDocument") },
        { onWorkflowDone: (data) => void done.push(data.workflowId) },
      );
      const workflowId = unique("document-index");
      await engine.workflow.start("documentIndexWorkflow", {
        workflowId,
        args: [{ documentId: "d1" }],
      });
      await until(
        async () => (await engine.workflow.getHandle(workflowId).describe()).status.name,
        (name) => name === "COMPLETED",
      );
      await until(
        async () => done,
        (ids) => ids.length > 0,
      );
      const [drops] = await shared!.admin<{ used: boolean }[]>`
        select is_called as used from public.job_result_drop`;
      expect(drops!.used).toBe(true);
      expect(calls.map((call) => call.attempt)).toEqual([1]);
      expect(done).toEqual([workflowId]);
    } finally {
      await shared!.admin.unsafe(`drop trigger drop_job_result on ${jobs}.job;
        drop function public.drop_job_result();
        drop sequence public.job_result_drop`);
    }
  }, 60_000);

  test("a finished workflow still reports it when only the reply to its result write is lost", async () => {
    if (skip()) return;
    const db = client!.db;
    const jobs = orchestratorJobsSchema(shared!.schema);
    const workflowId = unique("document-index");
    let drops = 0;
    const execute = async (statement: Parameters<typeof db.execute>[0]) => {
      const result = await db.execute(statement);
      if (drops > 0) return result;
      const [settled] = await shared!.admin.unsafe(
        `select 1 from ${jobs}.job where singleton_key = $1 and state = 'completed'`,
        [workflowId],
      );
      // Other lanes share this database, so one of them may have dropped meanwhile.
      if (!settled || drops > 0) return result;
      drops += 1;
      throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    };
    const calls: Calls = [];
    const done: string[] = [];
    const engine = await runtime(
      { indexDocument: recorder(calls, "indexDocument") },
      {
        onWorkflowDone: (data) => void done.push(data.workflowId),
        db: new Proxy(db, {
          get: (target, key) => (key === "execute" ? execute : Reflect.get(target, key, target)),
        }),
      },
    );
    await engine.workflow.start("documentIndexWorkflow", {
      workflowId,
      args: [{ documentId: "d1" }],
    });
    await until(
      async () => done,
      (ids) => ids.length > 0,
    );
    expect(drops).toBe(1);
    expect(done).toEqual([workflowId]);
    expect(calls.map((call) => call.attempt)).toEqual([1]);
  }, 60_000);

  test("a worker without a job's step puts it back, attempts intact, for a worker that has it", async () => {
    if (skip()) return;
    const calls: Calls = [];
    const warnings: string[] = [];
    // An older release in a rolling deploy: it has no step for this workflow.
    const older = await runtime(
      {},
      {
        definitions: (data) =>
          data.workflowType === "documentIndexWorkflow" ? undefined : jobStepDefinition(data),
        unknownStepRetryMs: 300,
        log: { info: () => undefined, warn: (message) => void warnings.push(message) },
      },
    );
    const workflowId = unique("document-index");
    await older.workflow.start("documentIndexWorkflow", {
      workflowId,
      args: [{ documentId: "d1" }],
    });
    await until(
      async () => warnings.filter((message) => message.includes("no step definition")).length,
      (count) => count >= 2,
      15_000,
    );
    expect((await older.workflow.getHandle(workflowId).describe()).status.name).toBe("RUNNING");
    await older.close();
    const newer = await runtime({
      indexDocument: recorder(calls, "indexDocument", () => ({ indexed: true })),
    });
    const status = await until(
      async () => (await newer.workflow.getHandle(workflowId).describe()).status.name,
      (name) => name !== "RUNNING",
      15_000,
    );
    expect(status).toBe("COMPLETED");
    expect(calls).toEqual([{ name: "indexDocument", args: [{ documentId: "d1" }], attempt: 1 }]);
  }, 60_000);

  test("a worker that puts a job back leaves it to a newer worker beside it, after one put-back", async () => {
    if (skip()) return;
    const calls: Calls = [];
    const warnings: string[] = [];
    const putBacks = () => warnings.filter((message) => message.includes("no step definition"));
    // An older release without the step, whose own polls are far apart: only
    // a wake of its own lane would make it fetch the job again.
    const older = await runtime(
      {},
      {
        definitions: (data) =>
          data.workflowType === "documentIndexWorkflow" ? undefined : jobStepDefinition(data),
        unknownStepRetryMs: 300,
        idlePollMs: 30_000,
        idlePollStartMs: 30_000,
        log: { info: () => undefined, warn: (message) => void warnings.push(message) },
      },
    );
    const workflowId = unique("document-index");
    await older.workflow.start("documentIndexWorkflow", {
      workflowId,
      args: [{ documentId: "d2" }],
    });
    await until(
      async () => putBacks().length,
      (count) => count >= 1,
      15_000,
    );
    // A newer release beside it, polling every 2 s like production lanes.
    const newer = await runtime(
      { indexDocument: recorder(calls, "indexDocument", () => ({ indexed: true })) },
      { idlePollMs: 2_000, idlePollStartMs: 2_000 },
    );
    const status = await until(
      async () => (await newer.workflow.getHandle(workflowId).describe()).status.name,
      (name) => name !== "RUNNING",
      15_000,
    );
    expect(status).toBe("COMPLETED");
    expect(calls).toEqual([{ name: "indexDocument", args: [{ documentId: "d2" }], attempt: 1 }]);
    expect(putBacks()).toHaveLength(1);
  }, 60_000);

  test("a job no running worker has a step for is failed with a clear error after the give-up time", async () => {
    if (skip()) return;
    const warnings: string[] = [];
    const older = await runtime(
      {},
      {
        definitions: (data) =>
          data.workflowType === "documentIndexWorkflow" ? undefined : jobStepDefinition(data),
        unknownStepRetryMs: 200,
        unknownStepGiveUpMs: 1_000,
        log: { info: () => undefined, warn: (message) => void warnings.push(message) },
      },
    );
    const workflowId = unique("document-index");
    await older.workflow.start("documentIndexWorkflow", {
      workflowId,
      args: [{ documentId: "d3" }],
    });
    const status = await until(
      async () => (await older.workflow.getHandle(workflowId).describe()).status.name,
      (name) => name !== "RUNNING",
      15_000,
    );
    expect(status).toBe("FAILED");
    const [row] = await shared!.admin.unsafe(
      `select output from ${orchestratorJobsSchema(shared!.schema)}.job
        where singleton_key = $1 order by created_on desc limit 1`,
      [workflowId],
    );
    const output = row!.output as { workflowStatus?: string; error?: string };
    expect(output.workflowStatus).toBe("failed");
    expect(output.error).toContain(
      "No running worker has step index of workflow type documentIndexWorkflow; put back since",
    );
    expect(warnings.some((message) => message.includes("no step definition; failed"))).toBe(true);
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
    const turn = await runtime(
      { reconcileVideoGenerationOperation: async () => ({ action: "terminal" }) },
      { role: "turn" },
    );
    await until(
      async () => (await turn.workflow.getHandle(video).describe()).status.name,
      (s) => s === "COMPLETED",
    );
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
  }, 90_000);

  test("startDelay and step delays become startAfter", async () => {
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
      startDelay: 1_500,
      args: [{ workspaceId: "w", objectKeys: ["k"] }],
    });
    await until(
      async () => started.length,
      (count) => count === 1,
    );
    expect(started[0]! - requested).toBeGreaterThanOrEqual(1_400);
  }, 60_000);

  test("a local start wakes its lane at once, a delayed one at its start time, a transactional one on nudge", async () => {
    if (skip()) return;
    const ran = new Map<string, number>();
    // Idle polling far slower than every expectation below, from the first
    // idle poll on (no 1 s, 2 s, 4 s backoff): only wakes can meet them.
    const engine = await runtime(
      {
        indexDocument: async (input: { documentId: string }) =>
          void ran.set(input.documentId, Date.now()),
        deleteTransientObjects: async (input: { workspaceId: string }) =>
          void ran.set(input.workspaceId, Date.now()),
      },
      { idlePollMs: 30_000, idlePollStartMs: 30_000 },
    );
    // The lane settles into its 30 s idle poll after its last fetch.
    const idle = () => Bun.sleep(500);
    const ranAfter = async (key: string, fromMs: number) => {
      await until(
        async () => ran.has(key),
        (done) => done,
      );
      return ran.get(key)! - fromMs;
    };

    await idle();
    const delayedAt = Date.now();
    await engine.workflow.start("transientObjectDeletionWorkflow", {
      workflowId: unique("transient-object-deletion"),
      startDelay: 1_500,
      args: [{ workspaceId: "delayed", objectKeys: ["k"] }],
    });
    const delayed = await ranAfter("delayed", delayedAt);
    expect(delayed).toBeGreaterThanOrEqual(1_400);
    expect(delayed).toBeLessThan(2_300);

    await idle();
    const immediateAt = Date.now();
    await engine.workflow.start("documentIndexWorkflow", {
      workflowId: unique("document-index"),
      args: [{ documentId: "immediate" }],
    });
    expect(await ranAfter("immediate", immediateAt)).toBeLessThan(700);

    await idle();
    // A start in the caller's transaction is not visible before the commit,
    // so it does not wake the lane itself; the caller nudges after committing.
    await client!.db.transaction(async (tx) => {
      await engine.jobs.startWorkflow(
        {
          workflowType: "documentIndexWorkflow",
          workflowId: unique("document-index"),
          input: { documentId: "transactional" },
        },
        tx,
      );
    });
    const nudgedAt = Date.now();
    engine.jobs.nudgeWorkflow("documentIndexWorkflow");
    expect(await ranAfter("transactional", nudgedAt)).toBeLessThan(700);
  }, 60_000);

  test("a start from a process without the lane (the API) wakes the lane's worker through NOTIFY", async () => {
    if (skip()) return;
    const ran = new Map<string, number>();
    const notifications = createOrchestratorNotificationSource(shared!.appUrl, {
      searchPath: shared!.schema,
      reconnectDelayMs: 100,
    });
    const api = createDb(shared!.appUrl, { max: 2, searchPath: shared!.schema });
    const boss = createOrchestratorPgBoss({ db: api.db, dbSchema: shared!.schema, role: "api" });
    try {
      await new Promise<void>((resolve) => {
        const unsubscribe = notifications.subscribe((event) => {
          if (event.type !== "connected") return;
          unsubscribe();
          resolve();
        });
      });
      // Idle polling far slower than the expectation from the first idle
      // poll on: only the hint can meet it.
      await runtime(
        {
          indexDocument: async (input: { documentId: string }) =>
            void ran.set(input.documentId, Date.now()),
        },
        { idlePollMs: 30_000, idlePollStartMs: 30_000, notifications },
      );
      await boss.start();
      const workflow = createOrchestratorWorkflowFacade(
        new OrchestratorJobs(boss, api.db, {
          dbSchema: shared!.schema,
          workflows: ORCHESTRATOR_WORKFLOWS,
        }),
      );
      for (const documentId of ["api-1", "api-2", "api-3"]) {
        await Bun.sleep(500);
        const startedAt = Date.now();
        await workflow.start("documentIndexWorkflow", {
          workflowId: unique("document-index"),
          args: [{ documentId }],
        });
        await until(
          async () => ran.has(documentId),
          (done) => done,
        );
        const pickupMs = ran.get(documentId)! - startedAt;
        console.info(`API-started job: start to handler ${pickupMs} ms`);
        expect(pickupMs).toBeLessThan(700);
      }
    } finally {
      await boss
        .stop({ graceful: false, close: false, wait: true } as never)
        .catch(() => undefined);
      await api.close();
      await notifications.close();
    }
  }, 60_000);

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
      "settleEndedRigVerifications",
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
    // A separate send-only boss claims the first attempt and loses it the way
    // pg-boss's supervisor records a lost heartbeat.
    const thief = createOrchestratorPgBoss({
      db: client!.db,
      dbSchema: shared!.schema,
      role: "api",
    });
    await thief.start();
    const jobs = new OrchestratorJobs(thief, client!.db, {
      dbSchema: shared!.schema,
      workflows: ORCHESTRATOR_WORKFLOWS,
    });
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
    const [claimed] = (await thief.fetch(ORCHESTRATOR_JOB_QUEUES.control, {
      batchSize: 1,
      includeMetadata: true,
    })) as unknown as Array<{
      id: string;
      retryCount: number;
    }>;
    expect(claimed).toBeDefined();
    await thief.fail(ORCHESTRATOR_JOB_QUEUES.control, claimed as never, {
      message: "job heartbeat timeout",
    });
    await thief.stop({ graceful: false, close: false } as never);
    const calls: Calls = [];
    const engine = await runtime({
      transcribeRecordingVersion: recorder(calls, "transcribe"),
      failRecordingTranscript: recorder(calls, "settle", (input) => void settled.push(input)),
    });
    await until(
      async () => (await engine.workflow.getHandle(workflowId).describe()).status.name,
      (s) => s === "COMPLETED",
      30_000,
    );
    expect(calls.map((call) => call.name)).toEqual(["settle"]);
    expect(settled[0]).toMatchObject({ errorCode: "worker_stopped", processingOwner: "v" });
  }, 60_000);

  // Regression (fault injection seed 104): pg-boss 12 expires jobs only in a
  // supervise pass that also claims the queue's monitor interval. With a
  // 600 s monitor interval, a step held by a SIGKILLed control worker stayed
  // active up to ten minutes past its expiry, so its workflow (a scheduled
  // task's dispatch) looked stuck.
  test("the next supervise pass retries a step whose worker died past its expiry", async () => {
    if (skip()) return;
    // orchestratorPgBossOptions: superviseIntervalSeconds = monitorIntervalSeconds = 30.
    const monitorIntervalSeconds = 30;
    const schema = orchestratorJobsSchema(shared!.schema);
    const workflowId = unique("recording-transcript");
    const dead = createOrchestratorPgBoss({
      db: client!.db,
      dbSchema: shared!.schema,
      role: "api",
    });
    await dead.start();
    await new OrchestratorJobs(dead, client!.db, {
      dbSchema: shared!.schema,
      workflows: ORCHESTRATOR_WORKFLOWS,
    }).startWorkflow({
      workflowType: "recordingTranscriptWorkflow",
      workflowId,
      input: {
        accountId: "a",
        workspaceId: "w",
        recordingId: "r",
        versionId: "v",
        ownerSubjectId: "s",
      },
    });
    const [claimed] = (await dead.fetch(ORCHESTRATOR_JOB_QUEUES.control, {
      batchSize: 1,
    })) as unknown as Array<{ id: string }>;
    expect(claimed).toBeDefined();
    // The claiming process dies without settling its job.
    await dead.stop({ graceful: false, close: false } as never);
    // Its expiry passed, and the last monitor claim is older than one
    // supervise interval but well inside the old 600 s monitor interval.
    await shared!.admin.unsafe(
      `update ${schema}.job set started_on = now() - make_interval(secs => expire_seconds + 60) where id = $1`,
      [claimed!.id],
    );
    await shared!.admin.unsafe(
      `update ${schema}.queue set monitor_claim_on = now() - make_interval(secs => $2), monitor_on = now() - make_interval(secs => $2) where name = $1`,
      [ORCHESTRATOR_JOB_QUEUES.control, monitorIntervalSeconds + 15],
    );
    const supervisor = createOrchestratorPgBoss({
      db: client!.db,
      dbSchema: shared!.schema,
      role: "control",
    });
    await supervisor.start();
    try {
      await supervisor.supervise();
      const [row] = await shared!.admin.unsafe(
        `select state::text as state from ${schema}.job where id = $1`,
        [claimed!.id],
      );
      expect(row!.state).not.toBe("active");
    } finally {
      await supervisor.stop({ graceful: false, close: false } as never);
    }
  }, 60_000);

  test("signalWithStart coalesces requests into a run that has not started yet", async () => {
    if (skip()) return;
    const sender = createOrchestratorPgBoss({
      db: client!.db,
      dbSchema: shared!.schema,
      role: "api",
    });
    await sender.start();
    const jobs = new OrchestratorJobs(sender, client!.db, {
      dbSchema: shared!.schema,
      workflows: ORCHESTRATOR_WORKFLOWS,
    });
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
    const schema = orchestratorJobsSchema(shared!.schema);
    const [row] = await shared!.admin.unsafe(
      `select count(*)::int as queued from ${schema}.job_common where data->>'workflowId' = $1 and state < 'active'`,
      [workflowId],
    );
    expect(row!.queued).toBe(1);
    await sender.stop({ graceful: false, close: false } as never);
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
    await engine.close();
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
    await registerPostgresInternalSchedules(engine.boss);
    await registerPostgresInternalSchedules(engine.boss);
    const schema = orchestratorJobsSchema(shared!.schema);
    const rows = await shared!.admin.unsafe(
      `select name, key, cron, timezone from ${schema}.schedule order by key`,
    );
    expect(rows.map((row) => [row.name, row.key, row.cron, row.timezone])).toEqual([
      [ORCHESTRATOR_JOB_QUEUES.control, FILE_UPLOAD_REAPER_SCHEDULE_ID, "*/15 * * * *", "UTC"],
      [
        ORCHESTRATOR_JOB_QUEUES.control,
        SESSION_STORAGE_MAINTENANCE_SCHEDULE_ID,
        "*/5 * * * *",
        "UTC",
      ],
    ]);
    await unregisterPostgresInternalSchedules(engine.boss);
    expect(await shared!.admin.unsafe(`select 1 from ${schema}.schedule`)).toHaveLength(0);
  }, 60_000);

  test("the worker entry opens nothing by default and runs lanes plus the schedule tick otherwise", async () => {
    if (skip()) return;
    const { openPostgresWorkerJobs } = await import("../src/orchestrator/jobs/worker-jobs");
    const { testSettings } = await import("@opengeni/testing/settings");
    const settings = testSettings({ dbSchema: shared!.schema });
    const lines: string[] = [];
    const observability = {
      info: (message: string) => void lines.push(`info ${message}`),
      warn: (message: string) => void lines.push(`warn ${message}`),
      error: (message: string) => void lines.push(`error ${message}`),
    } as never;
    expect(
      await openPostgresWorkerJobs({
        settings,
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
      settings,
      engines: {
        primary: "temporal",
        temporal: true,
        postgres: true,
        postgresDrainNeedsMarker: false,
      },
      db: client!.db,
      role: "control",
      observability,
      runtime: { idlePollMs: 100, shutdownGraceMs: 1_000 },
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
        appliedClockRevision: 0,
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
          `select count(*)::int as n from ${orchestratorJobsSchema(shared!.schema)}.job
           where singleton_key like $1`,
          [`${task.temporalScheduleId}-workflow-%`],
        ),
      (found) => (found[0]?.n ?? 0) >= 1,
    );
    expect(lines.some((line) => line.includes("Scheduled task tick failed"))).toBe(false);
    await opened!.close();
  }, 60_000);
});
