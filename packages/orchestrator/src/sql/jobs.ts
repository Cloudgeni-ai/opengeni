import { createHash, randomUUID } from "node:crypto";
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import { sql } from "drizzle-orm";
import { fromDrizzle, PgBoss, type ConstructorOptions, type Db as PgBossDb } from "pg-boss";
import { rawRows, type Database } from "@opengeni/db";
import { sendOrchestratorHint } from "../wake/hints";
import { ORCHESTRATOR_JOB_CHANNEL } from "./sessions";

/**
 * The Postgres orchestrator's background jobs (docs/postgres-orchestrator.md
 * §2.3), on pg-boss 12.41.0 (schema version 48, created by migration 1896).
 *
 * Only the API and worker processes that run the Postgres engine import this
 * module (dynamically), so a default install never loads pg-boss.
 *
 * A workflow is a chain of step jobs on one queue. Every job of a workflow
 * carries the workflow id as its singleton key, and the queues use pg-boss's
 * exclusive policy (at most one created, retry or active job per key), so
 * "a job of this key is waiting or running" is exactly "this workflow id is
 * running". A step finishes by completing its job and sending the next step's
 * job in one transaction. Each step is one activity call with that activity's
 * Temporal policy: pg-boss retries, backoff, expiry and heartbeats stand in
 * for the activity's retry policy, start-to-close and heartbeat timeouts.
 */

export const ORCHESTRATOR_JOB_QUEUES = {
  control: "opengeni-control",
  lifecycle: "opengeni-lifecycle",
  browser: "opengeni-browser",
  turn: "opengeni-turn",
} as const;
export type OrchestratorJobLane = keyof typeof ORCHESTRATOR_JOB_QUEUES;
export const ORCHESTRATOR_JOB_QUEUE_NAMES = Object.values(ORCHESTRATOR_JOB_QUEUES);

/** pg-boss schema version migration 1896 creates. */
export const ORCHESTRATOR_JOBS_SCHEMA_VERSION = 48;

/** Same name migration 1896 gives the schema (per data schema). */
export function orchestratorJobsSchema(dbSchema: string): string {
  const schema = dbSchema.trim();
  return schema === "" || schema === "public" ? "opengeni_jobs" : `${schema}_jobs`;
}

/** A Temporal activity's options, in the units pg-boss stores. */
export type OrchestratorStepPolicy = {
  startToCloseSeconds: number;
  heartbeatSeconds?: number;
  /** Temporal maximumAttempts; 0 is unlimited. */
  maximumAttempts: number;
  initialIntervalSeconds: number;
  /** Temporal maximumInterval (its default is 100 x initialInterval). */
  maximumIntervalSeconds: number;
};

/** pg-boss stores retry_limit as an integer; Temporal's unlimited becomes this many retries. */
const UNLIMITED_JOB_RETRIES = 1_000_000;
/** pg-boss's own expiry trails the local start-to-close timer, which cancels first. */
const EXPIRY_GRACE_SECONDS = 30;

export function orchestratorStepJobOptions(policy: OrchestratorStepPolicy, extraAttempts = 0) {
  const initial = Math.max(1, Math.ceil(policy.initialIntervalSeconds));
  const maximum = Math.max(initial, Math.ceil(policy.maximumIntervalSeconds));
  return {
    retryLimit:
      policy.maximumAttempts === 0
        ? UNLIMITED_JOB_RETRIES
        : Math.max(0, policy.maximumAttempts - 1 + extraAttempts),
    retryDelay: initial,
    ...(maximum > initial
      ? { retryBackoff: true, retryDelayMax: maximum }
      : { retryBackoff: false }),
    expireInSeconds: Math.ceil(policy.startToCloseSeconds) + EXPIRY_GRACE_SECONDS,
    ...(policy.heartbeatSeconds !== undefined
      ? { heartbeatSeconds: Math.max(10, Math.ceil(policy.heartbeatSeconds)) }
      : {}),
  };
}

/** What every orchestrator job carries. */
export type OrchestratorJobData = {
  workflowType: string;
  workflowId: string;
  /** `pg:`-prefixed run id shared by the workflow's step jobs. */
  runId: string;
  step: string;
  input: unknown;
  state?: unknown;
  /** The step's activity policy when it is not the step's default (input-dependent timeouts). */
  policy?: OrchestratorStepPolicy;
  /** Attempts beyond the policy's maximum so a lost last attempt still runs failure handling. */
  extraAttempts?: number;
};

/** The output a workflow's last job completes with. */
export type OrchestratorWorkflowOutcome = {
  workflowStatus: "completed" | "failed";
  result?: unknown;
  error?: string;
};

export type WorkflowIdReusePolicy =
  | "ALLOW_DUPLICATE"
  | "ALLOW_DUPLICATE_FAILED_ONLY"
  | "REJECT_DUPLICATE";

/** Where a workflow type runs and its first step. Shared by every starter (API and worker). */
export type OrchestratorWorkflowEntry = {
  lane: OrchestratorJobLane;
  firstStep: string;
  policy: OrchestratorStepPolicy;
  /** Extra attempt so a lost last attempt still runs the step's failure handling. */
  extraAttempts?: number;
};

const minutes = (value: number) => value * 60;
const unlimited = (
  startToCloseSeconds: number,
  initialIntervalSeconds = 1,
  maximumIntervalSeconds = 100 * initialIntervalSeconds,
  heartbeatSeconds?: number,
): OrchestratorStepPolicy => ({
  startToCloseSeconds,
  maximumAttempts: 0,
  initialIntervalSeconds,
  maximumIntervalSeconds,
  ...(heartbeatSeconds !== undefined ? { heartbeatSeconds } : {}),
});
const limited = (
  maximumAttempts: number,
  startToCloseSeconds: number,
  initialIntervalSeconds = 1,
  maximumIntervalSeconds = 100 * initialIntervalSeconds,
  heartbeatSeconds?: number,
): OrchestratorStepPolicy => ({
  startToCloseSeconds,
  maximumAttempts,
  initialIntervalSeconds,
  maximumIntervalSeconds,
  ...(heartbeatSeconds !== undefined ? { heartbeatSeconds } : {}),
});

/**
 * Every Temporal activity option the ported workflows use, by step name, so
 * the worker's step definitions and every starter agree. Values are the
 * proxyActivities options in apps/worker/src/workflows.
 */
export const ORCHESTRATOR_STEP_POLICIES = {
  // document-index.ts / activities.ts documentActivity
  indexDocument: limited(1, minutes(30)),
  // knowledge-indexing.ts
  indexKnowledge: limited(1, minutes(5), 1, 100, 60),
  // account-deletion.ts
  advanceAccountDeletion: unlimited(90, 10, minutes(5)),
  // site-auth-maintenance.ts
  maintainSiteAuth: limited(1, minutes(5), 1, 100, 60),
  // session-storage.ts
  maintainSessionStorage: limited(1, minutes(15), 1, 100, 60),
  archiveIdleSessions: limited(1, minutes(60), 1, 100, 60),
  // session-title.ts (turn queue)
  reconcileSessionTitle: limited(3, 60, 1, 10),
  // transient-object-deletion.ts
  deleteTransientObjects: limited(50, minutes(2), 30, minutes(60)),
  // rig-verification.ts
  verifyRig: limited(1, minutes(15), 1, 100, 10),
  // video-generation.ts (turn queue)
  reconcileVideoGeneration: limited(3, minutes(20), 1, 30),
  // file-upload-reaper.ts: each sweep is one attempt of at most five minutes
  fileUploadSweep: limited(1, minutes(5)),
  // browser-deadline-checkpoint.ts
  listDueBrowserCheckpoints: unlimited(minutes(5), 1, 100, 20),
  checkpointBrowserBeforeDeadline: unlimited(minutes(25), 1, 30, 20),
  // workflow-wake.ts
  dispatchSessionWorkflowWakes: unlimited(minutes(5), 1, 30, 15),
  maintainSessionWorkflowWakes: unlimited(minutes(5), 1, 30, 60),
  // scheduled-tasks.ts
  reserveScheduledTaskStartSlot: limited(2, 10),
  dispatchScheduledTaskRun: limited(5, minutes(2), 1, 30),
  recordScheduledTaskDispatchFailure: unlimited(minutes(2)),
  // session-archive-request.ts
  stopArchivedSessionWork: unlimited(minutes(2), 5, minutes(2)),
  storeArchivedSession: limited(30, minutes(30), 15, minutes(5)),
  restoreArchivedSessions: limited(20, minutes(30), 15, minutes(5)),
  // org-agent-publish-move.ts
  orgAgentPublishMove: limited(10, minutes(10), 5, minutes(2)),
  // recordings.ts
  transcribeRecordingVersion: limited(6, minutes(12 * 60), 30, minutes(15), minutes(3)),
  failRecordingTranscript: unlimited(60, 5, minutes(5)),
  recordingMedia: limited(50, minutes(10), 30, minutes(60), minutes(2)),
  summarizeImportedRecording: limited(5, minutes(5), 10, minutes(5), minutes(2)),
  scanRecordingSpeakers: limited(3, minutes(20), 30, minutes(5), minutes(2)),
  browserRecordingVideo: limited(6, minutes(30), 10, minutes(5), minutes(10)),
  failBrowserRecording: unlimited(60, 5, minutes(5)),
  // sandbox-reaper.ts
  prepareSandboxLeaseSweep: unlimited(minutes(5), 1, 30, 20),
  drainSandboxLeaseFast: unlimited(minutes(5), 1, 30, 20),
  drainSandboxLeaseExtended: unlimited(minutes(65), 1, 30, 20),
  maintainSandboxLeaseSweep: limited(1, minutes(5), 1, 100, 20),
  listIdleSandboxCheckpoints: limited(3, minutes(5), 1, 30, 20),
  checkpointIdleSandboxLeaseFast: limited(3, minutes(5), 1, 30, 20),
  checkpointIdleSandboxLeaseExtended: limited(3, minutes(65), 1, 30, 20),
  reapSandboxLeases: limited(1, minutes(65)),
  // Orchestration bookkeeping steps that call no activity.
  orchestrate: unlimited(60, 1, 30),
} satisfies Record<string, OrchestratorStepPolicy>;
export type OrchestratorStepPolicyName = keyof typeof ORCHESTRATOR_STEP_POLICIES;

/** Exact policies are checked against the workflow sources by the worker's job tests. */
const entry = (
  lane: OrchestratorJobLane,
  firstStep: string,
  policy: OrchestratorStepPolicyName,
  extraAttempts = 0,
): OrchestratorWorkflowEntry => ({
  lane,
  firstStep,
  policy: ORCHESTRATOR_STEP_POLICIES[policy],
  ...(extraAttempts ? { extraAttempts } : {}),
});

export const ORCHESTRATOR_WORKFLOW_ENTRIES: Record<string, OrchestratorWorkflowEntry> = {
  accountDeletionWorkflow: entry("control", "advance", "advanceAccountDeletion"),
  browserDeadlineCheckpointSweepWorkflow: entry("browser", "list", "listDueBrowserCheckpoints"),
  browserDeadlineCheckpointWorkflow: entry(
    "browser",
    "checkpoint",
    "checkpointBrowserBeforeDeadline",
  ),
  documentIndexWorkflow: entry("control", "index", "indexDocument"),
  fileUploadReaperWorkflow: entry("control", "sweep", "fileUploadSweep"),
  knowledgeIndexingWorkflow: entry("control", "index", "indexKnowledge"),
  orgAgentPublishMoveWorkflow: entry("control", "begin", "orgAgentPublishMove"),
  recordingTranscriptWorkflow: entry("control", "transcribe", "transcribeRecordingVersion", 1),
  recordingDeletionWorkflow: entry("control", "archive", "recordingMedia"),
  recordingSpeakerScanWorkflow: entry("control", "scan", "scanRecordingSpeakers", 1),
  recordingImportedSummaryWorkflow: entry("control", "summarize", "summarizeImportedRecording"),
  browserRecordingVideoWorkflow: entry("control", "create", "browserRecordingVideo"),
  rigVerificationWorkflow: entry("control", "verify", "verifyRig"),
  sandboxReaperWorkflowV2: entry("lifecycle", "prepare", "prepareSandboxLeaseSweep"),
  sandboxDrainWorkflow: entry("lifecycle", "drain", "drainSandboxLeaseFast"),
  sandboxReaperMaintenanceWorkflow: entry("lifecycle", "maintain", "maintainSandboxLeaseSweep", 1),
  sandboxIdleCheckpointSweepWorkflow: entry("lifecycle", "list", "listIdleSandboxCheckpoints"),
  sandboxIdleCheckpointWorkflow: entry(
    "lifecycle",
    "checkpoint",
    "checkpointIdleSandboxLeaseFast",
    1,
  ),
  sandboxReaperWorkflow: entry("lifecycle", "reap", "reapSandboxLeases"),
  scheduledTaskFireWorkflow: entry("control", "reserve", "reserveScheduledTaskStartSlot", 1),
  sessionArchiveRequestWorkflow: entry("control", "stop", "stopArchivedSessionWork"),
  sessionArchiveRestoreWorkflow: entry("control", "restore", "restoreArchivedSessions"),
  sessionStorageMaintenanceWorkflow: entry("control", "maintain", "maintainSessionStorage"),
  sessionTitleWorkflow: entry("turn", "reconcile", "reconcileSessionTitle"),
  siteAuthMaintenanceWorkflow: entry("control", "maintain", "maintainSiteAuth"),
  transientObjectDeletionWorkflow: entry("control", "delete", "deleteTransientObjects"),
  videoGenerationWorkflow: entry("turn", "reconcile", "reconcileVideoGeneration"),
  sessionWorkflowWakeDispatcherWorkflow: entry(
    "control",
    "dispatch",
    "dispatchSessionWorkflowWakes",
  ),
  sessionWorkflowWakeMaintenanceWorkflow: entry(
    "control",
    "maintain",
    "maintainSessionWorkflowWakes",
  ),
};

class UnknownOrchestratorWorkflowError extends Error {
  constructor(readonly workflowType: string) {
    super(`The Postgres orchestrator has no job for workflow type ${workflowType}`);
    this.name = "UnknownOrchestratorWorkflowError";
  }
}

export function orchestratorWorkflowEntry(workflowType: string): OrchestratorWorkflowEntry {
  const found = ORCHESTRATOR_WORKFLOW_ENTRIES[workflowType];
  if (!found) throw new UnknownOrchestratorWorkflowError(workflowType);
  return found;
}

const JOB_ID_NAMESPACE = "6f7b1c0e-3d0a-5a8e-9c55-0e1f6a2b9d41";

/** RFC 4122 version 5 UUID of `name`: the deterministic first-job id of a workflow id. */
function deterministicJobId(name: string): string {
  const namespace = Buffer.from(JOB_ID_NAMESPACE.replaceAll("-", ""), "hex");
  const hash = createHash("sha1").update(namespace).update(name, "utf8").digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function newOrchestratorRunId(): string {
  return `pg:${randomUUID()}`;
}

type PostgresJsClient = {
  unsafe(
    text: string,
    values?: unknown[],
  ): PromiseLike<unknown> & { simple(): PromiseLike<unknown> };
  reserve(): Promise<{
    unsafe(
      text: string,
      values?: unknown[],
    ): PromiseLike<unknown> & { simple(): PromiseLike<unknown> };
    release(): void;
  }>;
};
type NodePostgresPool = {
  connect(): Promise<{ query(text: string): Promise<unknown>; release(): void }>;
};

const MULTI_STATEMENT_SCRIPT = /^\s*BEGIN\b/i;

/**
 * pg-boss's database port over the process's own pool, so the engine opens
 * no connections of its own. Parameterised statements go through the Drizzle
 * handle (pg-boss's drizzle adapter: array parameters become ARRAY[...] of
 * bind parameters, which works with and without prepared statements). The
 * supervisor's parameterless BEGIN ... COMMIT scripts run as one simple-query
 * message on one reserved connection.
 */
function orchestratorJobsDatabase(db: Database): PgBossDb {
  const parameterised = fromDrizzle(db as never, sql as never);
  const client = (db as unknown as { $client?: unknown }).$client;
  return {
    async executeSql(text: string, values?: unknown[]) {
      if ((values?.length ?? 0) > 0 || !MULTI_STATEMENT_SCRIPT.test(text)) {
        return await parameterised.executeSql(text, values?.map(jsonParameter));
      }
      if (client && typeof (client as PostgresJsClient).reserve === "function") {
        const reserved = await (client as PostgresJsClient).reserve();
        try {
          const result = await reserved.unsafe(text).simple();
          return { rows: flattenRows(result) };
        } finally {
          reserved.release();
        }
      }
      if (client && typeof (client as NodePostgresPool).connect === "function") {
        const connection = await (client as NodePostgresPool).connect();
        try {
          const result = await connection.query(text);
          return { rows: flattenRows(result) };
        } finally {
          connection.release();
        }
      }
      throw new Error("The Postgres orchestrator needs a postgres.js or node-postgres pool");
    },
  };
}

/** pg-boss leaves a few json parameters (schedule data/options) to node-postgres's object encoding. */
function jsonParameter(value: unknown): unknown {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof Date ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  return JSON.stringify(value);
}

function flattenRows(result: unknown): unknown[] {
  if (!Array.isArray(result)) {
    const rows = (result as { rows?: unknown[] } | null)?.rows;
    return Array.isArray(rows) ? rows : [];
  }
  if (result.every((item) => Array.isArray((item as { rows?: unknown })?.rows))) {
    return result.flatMap((item) => (item as { rows: unknown[] }).rows);
  }
  return result.some(Array.isArray) ? result.flat() : result;
}

/** pg-boss on a transaction handle, for sends that commit with other writes. */
function orchestratorJobsTransaction(tx: Database): PgBossDb {
  const parameterised = fromDrizzle(tx as never, sql as never);
  return {
    executeSql: async (text: string, values?: unknown[]) =>
      await parameterised.executeSql(text, values?.map(jsonParameter)),
  };
}

export type OrchestratorJobsRole = "api" | "control" | "turn";

/**
 * Low-load pg-boss settings. Only control workers supervise (expire timed-out
 * and heartbeat-lost jobs, delete old ones) and run cron; every queue's
 * statistics, warnings, index rebuilds, vacuum checks, instance registry and
 * LISTEN/NOTIFY are off.
 *
 * pg-boss fails timed-out and heartbeat-lost jobs only in its per-queue
 * monitor pass, so `monitorIntervalSeconds` bounds how long a step whose
 * worker died or went silent waits for its retry after the timeout. The pass
 * is claimed per queue in the database, so one control worker runs it per
 * interval for the whole deployment; the supervise timer that checks the
 * claim already runs every 30 s on each control worker.
 */
export function orchestratorPgBossOptions(input: {
  db: Database;
  dbSchema: string;
  role: OrchestratorJobsRole;
}): ConstructorOptions {
  const control = input.role === "control";
  return {
    db: orchestratorJobsDatabase(input.db),
    schema: orchestratorJobsSchema(input.dbSchema),
    migrate: false,
    createSchema: false,
    supervise: control,
    schedule: control,
    superviseIntervalSeconds: 30,
    maintenanceIntervalSeconds: 300,
    monitorIntervalSeconds: 30,
    queueCacheIntervalSeconds: 60,
    clockMonitorIntervalSeconds: 600,
    cronMonitorIntervalSeconds: 30,
    // Job dependencies (flows) are unused; their resolver only runs where supervise is on.
    flowIntervalSeconds: 60,
    persistQueueStats: false,
    persistWarnings: false,
    reindex: false,
    monitorVacuum: false,
    registerInstance: false,
    useListenNotify: false,
    // No pg-boss spans or metrics: they would cost CPU on every send, fetch and
    // completion (a span each once an OpenTelemetry SDK is registered), and
    // the workflow steps report through the worker's own observability.
    openTelemetry: { enabled: false },
  } as ConstructorOptions;
}

export type OrchestratorWorkflowStart = {
  workflowType: string;
  workflowId: string;
  input: unknown;
  idReusePolicy?: WorkflowIdReusePolicy;
  startAfter?: Date;
  /** The first step's policy when it depends on the input (a sandbox drain's timeout class). */
  policy?: OrchestratorStepPolicy;
  /** Only for tests and restarts: the run id. */
  runId?: string;
};

export type OrchestratorWorkflowStatus = "RUNNING" | "COMPLETED" | "FAILED";

/**
 * Starts and inspects orchestrator workflows. Works on any pg-boss instance
 * (the API's send-only one or a worker's) and on a transaction handle.
 */
export class OrchestratorJobs {
  readonly schema: string;
  private readonly onStarted?: (lane: OrchestratorJobLane, startAfter?: Date) => boolean;

  constructor(
    readonly boss: PgBoss,
    readonly db: Database,
    options: {
      dbSchema: string;
      /**
       * A job became available on `lane` (at `startAfter` when it is delayed).
       * Called after the job is committed; a worker process wakes its own lane
       * and returns true. Otherwise a due job sends a hint on
       * ORCHESTRATOR_JOB_CHANNEL, which wakes that lane in the processes that
       * run it (an API start, or a turn worker starting a control job).
       */
      onStarted?: (lane: OrchestratorJobLane, startAfter?: Date) => boolean;
    },
  ) {
    this.schema = orchestratorJobsSchema(options.dbSchema);
    if (options.onStarted) this.onStarted = options.onStarted;
  }

  private started(lane: OrchestratorJobLane, startAfter?: Date): void {
    if (this.onStarted?.(lane, startAfter)) return;
    // A delayed job waits for the other processes' polls.
    if (startAfter && startAfter.getTime() > Date.now()) return;
    sendOrchestratorHint(this.db, ORCHESTRATOR_JOB_CHANNEL, {
      taskQueue: ORCHESTRATOR_JOB_QUEUES[lane],
    });
  }

  /**
   * Tell the lane that a job of `workflowType` is available. For
   * a start made in the caller's transaction (startWorkflow with `tx`), which
   * does not wake the lane itself: call it after that transaction commits.
   */
  nudgeWorkflow(workflowType: string, startAfter?: Date): void {
    this.started(orchestratorWorkflowEntry(workflowType).lane, startAfter);
  }

  /**
   * Start a workflow's first step. Id reuse matches Temporal's: a workflow id
   * with a waiting or running job is "already started" for every policy;
   * REJECT_DUPLICATE also rejects an id whose first job is still retained
   * (deterministic job id); FAILED_ONLY rejects an id whose latest run
   * completed successfully. A start in the caller's `tx` does not wake the
   * local lane (the job is not visible before the commit); the caller calls
   * nudgeWorkflow after committing.
   */
  async startWorkflow(
    request: OrchestratorWorkflowStart,
    tx?: Database,
  ): Promise<"started" | "already_started"> {
    const found = orchestratorWorkflowEntry(request.workflowType);
    const policy = request.idReusePolicy ?? "ALLOW_DUPLICATE";
    const send = async (handle: Database) => {
      if (policy === "ALLOW_DUPLICATE_FAILED_ONLY") {
        const latest = await this.latestRun(request.workflowId, handle);
        if (latest && latest !== "FAILED") return null;
      }
      return await this.boss.send(
        ORCHESTRATOR_JOB_QUEUES[found.lane],
        {
          workflowType: request.workflowType,
          workflowId: request.workflowId,
          runId: request.runId ?? newOrchestratorRunId(),
          step: found.firstStep,
          input: request.input ?? null,
          policy: request.policy ?? found.policy,
          ...(found.extraAttempts ? { extraAttempts: found.extraAttempts } : {}),
        } satisfies OrchestratorJobData,
        {
          ...orchestratorStepJobOptions(request.policy ?? found.policy, found.extraAttempts ?? 0),
          singletonKey: request.workflowId,
          ...(policy === "REJECT_DUPLICATE" ? { id: deterministicJobId(request.workflowId) } : {}),
          ...(request.startAfter ? { startAfter: request.startAfter } : {}),
          db: orchestratorJobsTransaction(handle),
        },
      );
    };
    const id =
      tx !== undefined
        ? await send(tx)
        : policy === "ALLOW_DUPLICATE_FAILED_ONLY"
          ? await this.db.transaction(async (scoped) => await send(scoped))
          : await send(this.db);
    if (id === null) return "already_started";
    if (tx === undefined) this.started(found.lane, request.startAfter);
    return "started";
  }

  /**
   * Temporal's signalWithStart for the one signalled job workflow (the session
   * wake dispatcher): a request must be followed by a run that begins after
   * it. A run that has not started yet already satisfies that, so requests
   * coalesce into it; otherwise another run is queued, even while one is
   * active (dispatch is safe to run concurrently). An advisory lock keeps at
   * most one queued run per workflow id.
   */
  async signalWithStart(
    request: Omit<OrchestratorWorkflowStart, "idReusePolicy">,
  ): Promise<"started" | "coalesced"> {
    const found = orchestratorWorkflowEntry(request.workflowType);
    const queue = ORCHESTRATOR_JOB_QUEUES[found.lane];
    const started = await this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`opengeni-job:${request.workflowId}`}, 0))`,
      );
      const queued = await rawRows<{ found: number }>(
        tx,
        sql`
          select 1 as found
          from ${sql.identifier(this.schema)}.job_common
          where name = ${queue}
            and state < 'active'
            and data->>'workflowId' = ${request.workflowId}
          limit 1
        `,
      );
      if (queued.length > 0) return false;
      const data: OrchestratorJobData = {
        workflowType: request.workflowType,
        workflowId: request.workflowId,
        runId: request.runId ?? newOrchestratorRunId(),
        step: found.firstStep,
        input: request.input ?? null,
        policy: found.policy,
      };
      const options = {
        ...orchestratorStepJobOptions(found.policy, found.extraAttempts ?? 0),
        ...(request.startAfter ? { startAfter: request.startAfter } : {}),
        db: orchestratorJobsTransaction(tx),
      };
      const first = await this.boss.send(queue, data, {
        ...options,
        singletonKey: request.workflowId,
      });
      if (first !== null) return true;
      // The workflow id's run is active: queue the follow-up under its own key.
      await this.boss.send(queue, data, {
        ...options,
        singletonKey: `${request.workflowId}:${randomUUID()}`,
      });
      return true;
    });
    if (started) this.started(found.lane, request.startAfter);
    return started ? "started" : "coalesced";
  }

  /**
   * Settle a step job and, in the same transaction, queue the workflow's next
   * step. Fenced to the fetched attempt: a job pg-boss already expired (or
   * another worker settled) is left alone and this returns false.
   */
  async advance(
    job: {
      id: string;
      retryCount: number;
      singletonKey?: string | null;
      data: OrchestratorJobData;
    },
    lane: OrchestratorJobLane,
    outcome:
      | {
          kind: "next";
          step: string;
          input?: unknown;
          state?: unknown;
          policy: OrchestratorStepPolicy;
          extraAttempts?: number;
          startAfter?: Date;
        }
      | { kind: "done"; outcome: OrchestratorWorkflowOutcome },
  ): Promise<boolean> {
    const queue = ORCHESTRATOR_JOB_QUEUES[lane];
    if (outcome.kind === "done") {
      // A last step only settles its job: one statement, no transaction.
      const settled = await this.boss.complete(
        queue,
        { id: job.id, retryCount: job.retryCount } as never,
        outcome.outcome,
      );
      return (settled as { affected?: number }).affected === 1;
    }
    const advanced = await this.db.transaction(async (tx) => {
      const handle = orchestratorJobsTransaction(tx);
      const settled = await this.boss.complete(
        queue,
        { id: job.id, retryCount: job.retryCount } as never,
        { step: job.data.step },
        { db: handle },
      );
      if ((settled as { affected?: number }).affected !== 1) return false;
      const data: OrchestratorJobData = {
        workflowType: job.data.workflowType,
        workflowId: job.data.workflowId,
        runId: job.data.runId,
        step: outcome.step,
        input: outcome.input === undefined ? job.data.input : outcome.input,
        ...(outcome.state !== undefined ? { state: outcome.state } : {}),
        policy: outcome.policy,
        ...(outcome.extraAttempts ? { extraAttempts: outcome.extraAttempts } : {}),
      };
      const sent = await this.boss.send(queue, data, {
        ...orchestratorStepJobOptions(outcome.policy, outcome.extraAttempts ?? 0),
        singletonKey: job.singletonKey ?? job.data.workflowId,
        ...(outcome.startAfter ? { startAfter: outcome.startAfter } : {}),
        db: handle,
      });
      if (sent === null) {
        throw new Error(
          `Workflow ${job.data.workflowId} could not queue its next step ${outcome.step}`,
        );
      }
      return true;
    });
    if (advanced) this.started(lane, outcome.startAfter);
    return advanced;
  }

  /** Readiness: the job schema is reachable and at the version this release expects. */
  async check(): Promise<void> {
    const rows = await rawRows<{ version: number }>(
      this.db,
      sql`select version from ${sql.identifier(this.schema)}.version limit 1`,
    );
    const version = Number(rows[0]?.version);
    if (version !== ORCHESTRATOR_JOBS_SCHEMA_VERSION) {
      throw new Error(
        `The Postgres orchestrator's job schema ${this.schema} is at version ${rows[0]?.version ?? "none"}, expected ${ORCHESTRATOR_JOBS_SCHEMA_VERSION} (migration 1896)`,
      );
    }
  }

  /** The status of the latest run of `workflowId`, or null when none is retained. */
  async latestRun(
    workflowId: string,
    handle: Database = this.db,
  ): Promise<OrchestratorWorkflowStatus | null> {
    const [latest] = await rawRows<{ state: string; output: OrchestratorWorkflowOutcome | null }>(
      handle,
      sql`
      select state::text as state, output
      from ${sql.identifier(this.schema)}.job_common
      where name = any(${sql.raw(`array[${ORCHESTRATOR_JOB_QUEUE_NAMES.map((name) => `'${name}'`).join(",")}]`)})
        and singleton_key = ${workflowId}
      order by created_on desc
      limit 1
    `,
    );
    if (!latest) return null;
    if (latest.state === "created" || latest.state === "retry" || latest.state === "active") {
      return "RUNNING";
    }
    if (latest.state === "completed" && latest.output?.workflowStatus !== "failed")
      return "COMPLETED";
    return "FAILED";
  }
}

/** Construct (not start) a pg-boss instance for one process role. */
export function createOrchestratorPgBoss(input: {
  db: Database;
  dbSchema: string;
  role: OrchestratorJobsRole;
}): PgBoss {
  return new PgBoss(orchestratorPgBossOptions(input));
}

export { PgBoss };

/** The subset of Temporal's `client.workflow` options the job starters use. */
export type OrchestratorFacadeStartOptions = {
  workflowId: string;
  workflowIdReusePolicy?: WorkflowIdReusePolicy | string;
  args?: readonly unknown[];
  /** Milliseconds, as every start site passes it. */
  startDelay?: number;
  taskQueue?: string;
  signal?: unknown;
  signalArgs?: readonly unknown[];
};

/**
 * A Temporal-shaped `client.workflow` over pg-boss, so the existing start
 * sites run unchanged against the Postgres engine, with Temporal's
 * WorkflowExecutionAlreadyStartedError and WorkflowNotFoundError.
 */
export type OrchestratorWorkflowFacade = {
  start(
    workflowType: string,
    options: OrchestratorFacadeStartOptions,
  ): Promise<{ workflowId: string; firstExecutionRunId: string }>;
  signalWithStart(
    workflowType: string,
    options: OrchestratorFacadeStartOptions,
  ): Promise<{ workflowId: string; signaledRunId: string }>;
  getHandle(workflowId: string): {
    workflowId: string;
    describe(): Promise<{ workflowId: string; status: { name: OrchestratorWorkflowStatus } }>;
  };
};

export function createOrchestratorWorkflowFacade(
  jobs: OrchestratorJobs,
): OrchestratorWorkflowFacade {
  const reusePolicy = (value: string | undefined): WorkflowIdReusePolicy => {
    if (
      value === undefined ||
      value === "ALLOW_DUPLICATE" ||
      value === "WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE"
    ) {
      return "ALLOW_DUPLICATE";
    }
    if (
      value === "ALLOW_DUPLICATE_FAILED_ONLY" ||
      value === "WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE_FAILED_ONLY"
    ) {
      return "ALLOW_DUPLICATE_FAILED_ONLY";
    }
    if (value === "REJECT_DUPLICATE" || value === "WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE") {
      return "REJECT_DUPLICATE";
    }
    throw new Error(`The Postgres orchestrator does not support workflow id reuse policy ${value}`);
  };
  return {
    start: async (workflowType, options) => {
      const runId = newOrchestratorRunId();
      const result = await jobs.startWorkflow({
        workflowType,
        workflowId: options.workflowId,
        input: options.args?.[0] ?? null,
        idReusePolicy: reusePolicy(options.workflowIdReusePolicy),
        runId,
        ...(options.startDelay !== undefined && options.startDelay > 0
          ? { startAfter: new Date(Date.now() + options.startDelay) }
          : {}),
      });
      if (result === "already_started") {
        throw new WorkflowExecutionAlreadyStartedError(
          "Workflow execution already started",
          options.workflowId,
          workflowType,
        );
      }
      return { workflowId: options.workflowId, firstExecutionRunId: runId };
    },
    signalWithStart: async (workflowType, options) => {
      const runId = newOrchestratorRunId();
      await jobs.signalWithStart({
        workflowType,
        workflowId: options.workflowId,
        input: options.args?.[0] ?? null,
        runId,
      });
      return { workflowId: options.workflowId, signaledRunId: runId };
    },
    getHandle: (workflowId) => ({
      workflowId,
      describe: async () => {
        const status = await jobs.latestRun(workflowId);
        if (status === null) {
          throw new WorkflowNotFoundError(
            `Workflow ${workflowId} not found`,
            workflowId,
            undefined,
          );
        }
        return { workflowId, status: { name: status } };
      },
    }),
  };
}
