import { randomUUID } from "node:crypto";
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import { DBOSClient, type DBOSSerializer, type DLogger } from "@dbos-inc/dbos-sdk";
import { sql, type SQL } from "drizzle-orm";
import { createRequire } from "node:module";
import { rawRows, rotatingDatabasePasswordFor, type Database } from "@opengeni/db";

/**
 * The Postgres orchestrator's background jobs (docs/postgres-orchestrator.md
 * §2.3), as DBOS Transact workflows (@dbos-inc/dbos-sdk 5.7.0, schema version
 * 136, created by migration 1896).
 *
 * Only the API and worker processes that run the Postgres engine import this
 * module (dynamically), so a default install never loads DBOS.
 *
 * A job workflow is one DBOS workflow run (workflow `opengeniJob`) on the
 * lane's DBOS queue: each step attempt is one checkpointed DBOS step, so a
 * run recovered on another worker resumes at the step that was in flight.
 * A step or retry that waits (a delay, a long backoff) ends the run and
 * enqueues a continuation run with a DBOS delay, so nothing sleeps in
 * memory or holds a queue slot. Every run of a workflow id carries the id in
 * its DBOS attributes and holds one of a few deduplication slots while it is
 * waiting or running, so "a run of this workflow id is waiting or running"
 * is one indexed read; starts take a per-id advisory lock and apply
 * Temporal's id reuse policy before they enqueue, in the caller's
 * transaction when there is one.
 */

export const ORCHESTRATOR_JOB_QUEUES = {
  control: "opengeni-control",
  lifecycle: "opengeni-lifecycle",
  browser: "opengeni-browser",
  turn: "opengeni-turn",
} as const;
export type OrchestratorJobLane = keyof typeof ORCHESTRATOR_JOB_QUEUES;
export const ORCHESTRATOR_JOB_QUEUE_NAMES = Object.values(ORCHESTRATOR_JOB_QUEUES);

/** DBOS system schema version migration 1896 creates (its dbos_migrations row). */
export const ORCHESTRATOR_DBOS_SCHEMA_VERSION = 136;
/** DBOS application name of every process (DBOS scopes queues and delayed runs by it). */
export const ORCHESTRATOR_DBOS_APPLICATION = "opengeni";
/**
 * One application version for every release: DBOS dequeues and recovers only
 * runs of the latest version, and moving runs between versions is an
 * enterprise feature, so the version never changes. Workflow code changes
 * keep old journals replayable instead (a run's steps are its data's steps).
 */
export const ORCHESTRATOR_DBOS_APP_VERSION = "opengeni-jobs-1";
/** The registered DBOS workflow every job run executes. */
export const ORCHESTRATOR_JOB_WORKFLOW = "opengeniJob";
/** Deduplication slots per workflow id: a running run, its queued follow-up and their continuations. */
const JOB_SLOTS = 4;

/** Same name migration 1896 gives the schema (per data schema). */
export function orchestratorDbosSchema(dbSchema: string): string {
  const schema = dbSchema.trim();
  return schema === "" || schema === "public" ? "opengeni_dbos" : `${schema}_dbos`;
}

/** A Temporal activity's options. */
export type OrchestratorStepPolicy = {
  startToCloseSeconds: number;
  heartbeatSeconds?: number;
  /** Temporal maximumAttempts; 0 is unlimited. */
  maximumAttempts: number;
  initialIntervalSeconds: number;
  /** Temporal maximumInterval (its default is 100 x initialInterval). */
  maximumIntervalSeconds: number;
};

/** Temporal's retry delay before `attempt` + 1 (attempt counts from 1). */
export function orchestratorRetryDelayMs(policy: OrchestratorStepPolicy, attempt: number): number {
  const initial = Math.max(0.001, policy.initialIntervalSeconds);
  const maximum = Math.max(initial, policy.maximumIntervalSeconds);
  return Math.round(Math.min(maximum, initial * 2 ** Math.max(0, attempt - 1)) * 1_000);
}

/** What every orchestrator job run carries (its DBOS workflow input). */
export type OrchestratorJobData = {
  workflowType: string;
  workflowId: string;
  /** `pg:`-prefixed run id shared by the workflow's steps and continuation runs. */
  runId: string;
  step: string;
  input: unknown;
  state?: unknown;
  /** The step's activity policy when it is not the step's default (input-dependent timeouts). */
  policy?: OrchestratorStepPolicy;
  /** Attempts beyond the policy's maximum so a lost last attempt still runs failure handling. */
  extraAttempts?: number;
  /** The attempt of `step` this run starts with (a retry continued after its backoff). */
  attempt?: number;
  /** A continuation run: the first run's DBOS id and this run's place in the chain. */
  chain?: { root: string; seq: number };
  /**
   * A delayed start's Temporal task queue and id reuse policy as its starter
   * named them, for a hand-over to Temporal (docs/postgres-orchestrator.md §3.1).
   */
  temporalStart?: { taskQueue?: string; reusePolicy: WorkflowIdReusePolicy };
};

/** What a workflow's last run ends with. */
export type OrchestratorWorkflowOutcome = {
  workflowStatus: "completed" | "failed" | "continued";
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

/**
 * Every workflow type the engine can run as jobs, by name. The application
 * defines it (@opengeni/core ORCHESTRATOR_WORKFLOWS) and passes the same one
 * to every starter and worker.
 */
export type OrchestratorWorkflowCatalogue = Readonly<Record<string, OrchestratorWorkflowEntry>>;

class UnknownOrchestratorWorkflowError extends Error {
  constructor(readonly workflowType: string) {
    super(`The Postgres orchestrator has no job for workflow type ${workflowType}`);
    this.name = "UnknownOrchestratorWorkflowError";
  }
}

export function orchestratorWorkflowEntry(
  workflows: OrchestratorWorkflowCatalogue,
  workflowType: string,
): OrchestratorWorkflowEntry {
  const found = workflows[workflowType];
  if (!found) throw new UnknownOrchestratorWorkflowError(workflowType);
  return found;
}

function newOrchestratorRunId(): string {
  return `pg:${randomUUID()}`;
}

export type OrchestratorDbosSettings = {
  databaseUrl: string;
  dbSchema: string;
  databasePasswordFile?: string | undefined;
  databasePreviousPasswordFile?: string | undefined;
};

/**
 * The node-postgres pool DBOS runs its own statements on (dequeue, step
 * checkpoints, recovery). Small and idle-closing; the password files are
 * re-read on every login, as the application pools do.
 */
export function createOrchestratorDbosPool(
  settings: OrchestratorDbosSettings,
  max: number,
): OrchestratorDbosPool {
  const credential = rotatingDatabasePasswordFor(
    settings.databaseUrl,
    settings.databasePasswordFile || settings.databasePreviousPasswordFile
      ? {
          ...(settings.databasePasswordFile
            ? { currentPasswordFile: settings.databasePasswordFile }
            : {}),
          ...(settings.databasePreviousPasswordFile
            ? { previousPasswordFile: settings.databasePreviousPasswordFile }
            : {}),
        }
      : undefined,
    undefined,
  );
  const pool = new (dbosPg().Pool)({
    connectionString: settings.databaseUrl,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...(credential ? { password: () => credential.password() } : {}),
  });
  // An idle client's error (a reset connection) must not crash the process.
  pool.on("error", () => undefined);
  return pool;
}

/**
 * Plain JSON for job inputs, step outputs and results (DBOS's default is
 * SuperJSON): job data is JSON already, and plain JSON keeps it readable in
 * SQL (cutover's delayed-start hand-over reads `workflow_input.inputs`).
 */
export const ORCHESTRATOR_DBOS_SERIALIZER: DBOSSerializer = {
  name: () => "opengeni_json",
  stringify: (value: unknown) => JSON.stringify(value ?? null),
  parse: (text: string | null | undefined) =>
    text === null || text === undefined ? null : (JSON.parse(text) as unknown),
};

/** A node-postgres pool (DBOS's system database driver), as far as this package uses it. */
export type OrchestratorDbosPool = {
  end(): Promise<void>;
  on(event: "error", listener: (error: unknown) => void): unknown;
};

/**
 * node-postgres as DBOS itself resolves it (a dependency of the SDK, not
 * an SDK internal), so the pool is the driver DBOS was built against and
 * this package does not add a second `pg` (which would also split
 * drizzle-orm's peer-resolved copy).
 */
function dbosPg(): {
  Pool: new (config: Record<string, unknown>) => OrchestratorDbosPool;
} {
  return createRequire(import.meta.resolve("@dbos-inc/dbos-sdk"))("pg");
}

/** DBOS's logger interface over the process's own logging. */
export function orchestratorDbosLogger(log: {
  info(message: string, attributes?: Record<string, unknown>): void;
  warn(message: string, attributes?: Record<string, unknown>): void;
}): DLogger {
  const text = (value: unknown) =>
    value instanceof Error ? value.message : typeof value === "string" ? value : String(value);
  return {
    info: () => undefined,
    debug: () => undefined,
    warn: (message: unknown) => log.warn(`DBOS: ${text(message)}`),
    error: (message: unknown) => log.warn(`DBOS: ${text(message)}`),
  } as unknown as DLogger;
}

/** A DBOS client for starting and managing job runs (no launch: it runs nothing). */
export async function createOrchestratorDbosClient(input: {
  settings: OrchestratorDbosSettings;
  log?: Parameters<typeof orchestratorDbosLogger>[0];
  pool?: OrchestratorDbosPool;
}): Promise<DBOSClient> {
  return await DBOSClient.create({
    systemDatabaseUrl: input.settings.databaseUrl,
    systemDatabasePool: (input.pool ?? createOrchestratorDbosPool(input.settings, 2)) as never,
    systemDatabaseSchemaName: orchestratorDbosSchema(input.settings.dbSchema),
    applicationName: ORCHESTRATOR_DBOS_APPLICATION,
    serializer: ORCHESTRATOR_DBOS_SERIALIZER,
    ...(input.log ? { logger: orchestratorDbosLogger(input.log) } : {}),
  });
}

/**
 * A node-postgres client shape over a Drizzle transaction, for DBOS's
 * enqueueInTransaction: its statements are parameterised (`$n`), so each
 * becomes one Drizzle statement with the same bind parameters.
 */
function transactionClient(tx: Database) {
  return {
    query: async (text: string, values: unknown[] = []) => {
      const parts = text.split(/\$(\d+)/);
      const chunks: SQL[] = [];
      for (let index = 0; index < parts.length; index += 1) {
        if (index % 2 === 0) chunks.push(sql.raw(parts[index]!));
        else chunks.push(sql`${values[Number(parts[index]) - 1] ?? null}`);
      }
      const rows = await rawRows<Record<string, unknown>>(tx, sql.join(chunks, sql``));
      return { rows, rowCount: rows.length };
    },
  };
}

export type OrchestratorWorkflowStart = {
  workflowType: string;
  workflowId: string;
  input: unknown;
  idReusePolicy?: WorkflowIdReusePolicy;
  startAfter?: Date;
  /** The Temporal task queue the starter named (kept on a delayed start). */
  taskQueue?: string;
  /** The first step's policy when it depends on the input (a sandbox drain's timeout class). */
  policy?: OrchestratorStepPolicy;
  /** Only for tests and restarts: the run id. */
  runId?: string;
};

export type OrchestratorWorkflowStatus = "RUNNING" | "COMPLETED" | "FAILED";

/** DBOS attributes of a job run, for the reads in this file, the stuck checker and cutover. */
export type OrchestratorJobAttributes = {
  workflowId: string;
  workflowType: string;
  workspaceId?: string;
  /** The workflow's first run (not a continuation), for delayed-start hand-over. */
  start?: true;
  temporalStart?: OrchestratorJobData["temporalStart"];
};

function slotIds(workflowId: string): string[] {
  return Array.from({ length: JOB_SLOTS }, (_, slot) => `${workflowId}#${slot}`);
}

/**
 * Starts and inspects orchestrator workflows, from the API or a worker, on
 * the process's pool or in a caller's transaction.
 */
export class OrchestratorJobs {
  readonly schema: string;
  readonly workflows: OrchestratorWorkflowCatalogue;

  constructor(
    readonly client: DBOSClient,
    readonly db: Database,
    options: { dbSchema: string; workflows: OrchestratorWorkflowCatalogue },
  ) {
    this.schema = orchestratorDbosSchema(options.dbSchema);
    this.workflows = options.workflows;
  }

  private table(): SQL {
    return sql.raw(`"${this.schema.replaceAll('"', '""')}".workflow_status`);
  }

  /** Waiting or running runs of `workflowId` (its occupied slots), under the caller's lock. */
  private async activeRuns(
    handle: Database,
    queue: string,
    workflowId: string,
  ): Promise<{ slot: string; status: string }[]> {
    return await rawRows<{ slot: string; status: string }>(
      handle,
      sql`select deduplication_id as slot, status from ${this.table()}
        where queue_name = ${queue}
          and deduplication_id in (${sql.join(
            slotIds(workflowId).map((slot) => sql`${slot}`),
            sql`, `,
          )})`,
    );
  }

  private async lock(handle: Database, workflowId: string): Promise<void> {
    await handle.execute(
      sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`opengeni-job:${workflowId}`}, 0))`,
    );
  }

  /** Enqueue one run of `data` in a free slot. False when every slot is taken or the id exists. */
  private async enqueue(
    handle: Database,
    input: {
      lane: OrchestratorJobLane;
      dbosId: string;
      data: OrchestratorJobData;
      taken: readonly string[];
      delayMs?: number;
      start?: boolean;
    },
  ): Promise<boolean> {
    const slot = slotIds(input.data.workflowId).find((id) => !input.taken.includes(id));
    if (!slot) return false;
    const [existing] = await rawRows<{ found: number }>(
      handle,
      sql`select 1 as found from ${this.table()} where workflow_uuid = ${input.dbosId}`,
    );
    if (existing) return false;
    const fire = input.data.input as { workspaceId?: unknown } | null;
    const attributes: OrchestratorJobAttributes = {
      workflowId: input.data.workflowId,
      workflowType: input.data.workflowType,
      ...(typeof fire?.workspaceId === "string" ? { workspaceId: fire.workspaceId } : {}),
      ...(input.start ? { start: true as const } : {}),
      ...(input.data.temporalStart ? { temporalStart: input.data.temporalStart } : {}),
    };
    await this.client.enqueueInTransaction(
      transactionClient(handle) as never,
      {
        queueName: ORCHESTRATOR_JOB_QUEUES[input.lane],
        workflowName: ORCHESTRATOR_JOB_WORKFLOW,
        workflowID: input.dbosId,
        workflowIDReusePolicy: "reject",
        appVersion: ORCHESTRATOR_DBOS_APP_VERSION,
        deduplicationID: slot,
        attributes,
        ...(input.delayMs !== undefined && input.delayMs > 0
          ? { delaySeconds: input.delayMs / 1_000 }
          : {}),
      },
      input.data,
    );
    return true;
  }

  /**
   * Start a workflow's first step. Id reuse matches Temporal's: a workflow id
   * with a waiting or running run is "already started" for every policy;
   * REJECT_DUPLICATE also rejects an id whose first run is still retained;
   * FAILED_ONLY rejects an id whose latest run completed successfully. A
   * start in the caller's `tx` commits with it.
   */
  async startWorkflow(
    request: OrchestratorWorkflowStart,
    tx?: Database,
  ): Promise<"started" | "already_started"> {
    const found = orchestratorWorkflowEntry(this.workflows, request.workflowType);
    const policy = request.idReusePolicy ?? "ALLOW_DUPLICATE";
    const queue = ORCHESTRATOR_JOB_QUEUES[found.lane];
    const run = async (handle: Database) => {
      await this.lock(handle, request.workflowId);
      const active = await this.activeRuns(handle, queue, request.workflowId);
      if (active.length > 0) return "already_started" as const;
      if (policy === "ALLOW_DUPLICATE_FAILED_ONLY") {
        const latest = await this.latestRun(request.workflowId, handle);
        if (latest === "COMPLETED") return "already_started" as const;
      }
      const runId = request.runId ?? newOrchestratorRunId();
      const data: OrchestratorJobData = {
        workflowType: request.workflowType,
        workflowId: request.workflowId,
        runId,
        step: found.firstStep,
        input: request.input ?? null,
        policy: request.policy ?? found.policy,
        ...(found.extraAttempts ? { extraAttempts: found.extraAttempts } : {}),
        ...(request.startAfter
          ? {
              temporalStart: {
                reusePolicy: policy,
                ...(request.taskQueue ? { taskQueue: request.taskQueue } : {}),
              },
            }
          : {}),
      };
      const started = await this.enqueue(handle, {
        lane: found.lane,
        dbosId: policy === "REJECT_DUPLICATE" ? `job:${request.workflowId}` : runId,
        data,
        taken: [],
        start: true,
        ...(request.startAfter ? { delayMs: request.startAfter.getTime() - Date.now() } : {}),
      });
      return started ? ("started" as const) : ("already_started" as const);
    };
    return tx !== undefined ? await run(tx) : await this.db.transaction(run);
  }

  /**
   * Temporal's signalWithStart for the one signalled job workflow (the session
   * wake dispatcher): a request must be followed by a run that begins after
   * it. A run that has not started yet already satisfies that, so requests
   * coalesce into it; otherwise another run is queued, even while one is
   * active (dispatch is safe to run concurrently).
   */
  async signalWithStart(
    request: Omit<OrchestratorWorkflowStart, "idReusePolicy">,
  ): Promise<"started" | "coalesced"> {
    const found = orchestratorWorkflowEntry(this.workflows, request.workflowType);
    const queue = ORCHESTRATOR_JOB_QUEUES[found.lane];
    return await this.db.transaction(async (tx) => {
      await this.lock(tx, request.workflowId);
      const active = await this.activeRuns(tx, queue, request.workflowId);
      if (active.some((run) => run.status === "ENQUEUED" || run.status === "DELAYED")) {
        return "coalesced" as const;
      }
      const runId = request.runId ?? newOrchestratorRunId();
      const started = await this.enqueue(tx, {
        lane: found.lane,
        dbosId: runId,
        data: {
          workflowType: request.workflowType,
          workflowId: request.workflowId,
          runId,
          step: found.firstStep,
          input: request.input ?? null,
          policy: found.policy,
        },
        taken: active.map((run) => run.slot),
        start: true,
        ...(request.startAfter ? { delayMs: request.startAfter.getTime() - Date.now() } : {}),
      });
      if (!started) {
        throw new Error(`Workflow ${request.workflowId} has no free run slot`);
      }
      return "started" as const;
    });
  }

  /**
   * Continue a running workflow in a new run after `delayMs` (a delayed next
   * step or a long retry backoff). Idempotent: the continuation's id is
   * fixed by the chain, so a re-run of the calling step finds it.
   */
  async continueWorkflow(input: {
    lane: OrchestratorJobLane;
    dbosId: string;
    data: OrchestratorJobData;
    delayMs: number;
  }): Promise<string> {
    const root = input.data.chain?.root ?? input.dbosId;
    const seq = (input.data.chain?.seq ?? 0) + 1;
    const dbosId = `${root}~${seq}`;
    const queue = ORCHESTRATOR_JOB_QUEUES[input.lane];
    await this.db.transaction(async (tx) => {
      await this.lock(tx, input.data.workflowId);
      const active = await this.activeRuns(tx, queue, input.data.workflowId);
      const enqueued = await this.enqueue(tx, {
        lane: input.lane,
        dbosId,
        data: { ...input.data, chain: { root, seq } },
        taken: active.map((run) => run.slot),
        delayMs: input.delayMs,
      });
      if (!enqueued) {
        const [existing] = await rawRows<{ found: number }>(
          tx,
          sql`select 1 as found from ${this.table()} where workflow_uuid = ${dbosId}`,
        );
        if (!existing) {
          throw new Error(`Workflow ${input.data.workflowId} has no free run slot to continue`);
        }
      }
    });
    return dbosId;
  }

  /** Readiness: the DBOS schema is reachable and at the version this release expects. */
  async check(): Promise<void> {
    const rows = await rawRows<{ version: number }>(
      this.db,
      sql`select version from ${sql.raw(`"${this.schema.replaceAll('"', '""')}"`)}.dbos_migrations
        order by version desc limit 1`,
    );
    const version = Number(rows[0]?.version);
    if (version !== ORCHESTRATOR_DBOS_SCHEMA_VERSION) {
      throw new Error(
        `The Postgres orchestrator's job schema ${this.schema} is at version ${rows[0]?.version ?? "none"}, expected ${ORCHESTRATOR_DBOS_SCHEMA_VERSION} (migration 1896)`,
      );
    }
  }

  /** The status of the latest run of `workflowId`, or null when none is retained. */
  async latestRun(
    workflowId: string,
    handle: Database = this.db,
  ): Promise<OrchestratorWorkflowStatus | null> {
    const found = Object.values(ORCHESTRATOR_JOB_QUEUES);
    const [active] = await rawRows<{ found: number }>(
      handle,
      sql`select 1 as found from ${this.table()}
        where queue_name in (${sql.join(
          found.map((queue) => sql`${queue}`),
          sql`, `,
        )})
          and deduplication_id in (${sql.join(
            slotIds(workflowId).map((slot) => sql`${slot}`),
            sql`, `,
          )})
        limit 1`,
    );
    if (active) return "RUNNING";
    const [latest] = await rawRows<{ status: string }>(
      handle,
      sql`select status from ${this.table()}
        where attributes @> ${JSON.stringify({ workflowId })}::jsonb
        order by created_at desc limit 1`,
    );
    if (!latest) return null;
    if (latest.status === "SUCCESS") return "COMPLETED";
    if (["ENQUEUED", "DELAYED", "PENDING"].includes(latest.status)) return "RUNNING";
    return "FAILED";
  }
}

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
 * A Temporal-shaped `client.workflow` over the job runs, so the existing
 * start sites run unchanged against the Postgres engine, with Temporal's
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
        ...(options.taskQueue ? { taskQueue: options.taskQueue } : {}),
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

/**
 * Job starts for a process that runs no job (the API, tools, tests): a DBOS
 * client that never launches, so it polls nothing, on a small idle-closing
 * pool. Starts in a caller's transaction use the caller's connection.
 */
export async function openOrchestratorJobStarts(input: {
  settings: OrchestratorDbosSettings;
  db: Database;
  workflows: OrchestratorWorkflowCatalogue;
  log?: Parameters<typeof orchestratorDbosLogger>[0];
}): Promise<{ jobs: OrchestratorJobs; client: DBOSClient; close: () => Promise<void> }> {
  const pool = createOrchestratorDbosPool(input.settings, 2);
  const client = await createOrchestratorDbosClient({
    settings: input.settings,
    pool,
    ...(input.log ? { log: input.log } : {}),
  });
  return {
    client,
    jobs: new OrchestratorJobs(client, input.db, {
      dbSchema: input.settings.dbSchema,
      workflows: input.workflows,
    }),
    close: async () => {
      await client.destroy().catch(() => undefined);
      await pool.end().catch(() => undefined);
    },
  };
}

export type OrchestratorJobStarts = Awaited<ReturnType<typeof openOrchestratorJobStarts>>;
