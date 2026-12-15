import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import { sql } from "drizzle-orm";
import { nestedPostgresSqlState, orchestratorJobsSchema, type Database } from "@opengeni/db";
import type { OrchestratorBackend } from "../sql/sessions";
import { orchestratorLatestRun } from "../sql/jobs";

/** The `client.workflow` part a routed start uses: Temporal's, or the job engine's facade. */
export type OrchestratorRoutedStarter = {
  start(
    workflowType: string,
    options: { workflowId: string; args?: unknown[]; workflowIdReusePolicy?: string },
  ): Promise<unknown>;
  getHandle(workflowId: string): { describe(): Promise<{ status: { name: string } }> };
  /**
   * Runs `fn` with this deadline (milliseconds since the epoch) on its
   * requests: Temporal's client has it (BaseClient.withDeadline); the job
   * engine's starter, whose statements end with their transaction, does not.
   */
  withDeadline?<R>(deadline: number, fn: () => Promise<R>): Promise<R>;
};

/**
 * The workspace a non-session workflow belongs to, from its start input: its
 * `workspaceId`, or its `target.workspaceId` (a background-command credential
 * renewal). The job queue counts a workspace's jobs by the same rule
 * (orchestratorWorkspaceLiveJobs). Null for work tied to no workspace.
 */
export function orchestratorStartWorkspaceId(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const { workspaceId, target } = input as { workspaceId?: unknown; target?: unknown };
  if (typeof workspaceId === "string") return workspaceId;
  const nested =
    target && typeof target === "object"
      ? (target as { workspaceId?: unknown }).workspaceId
      : undefined;
  return typeof nested === "string" ? nested : null;
}

/**
 * Serializes the routed starts of one workflow id while its workspace's
 * route can change (the workspace is listed in orchestrator_workspace_engines,
 * any engine or state). Without it, a start routed by the old view can be
 * waiting on its other-engine lookup while a start routed by the new view
 * looks up the old engine, finds nothing and starts: both engines would then
 * accept the same id.
 */
export type OrchestratorStartFence = {
  /** Whether the workspace is listed, so its route can change. */
  listed(workspaceId: string): boolean;
  /**
   * Runs `start` holding the workflow id's start lock, with the job engine's
   * starter bound to the lock's transaction: a fenced start uses exactly one
   * pool connection.
   */
  hold<T>(
    workflowId: string,
    start: (postgres: OrchestratorRoutedStarter) => Promise<T>,
  ): Promise<T>;
};

/** A start waiting longer than this on another start of its id fails (and is retried by its caller). */
export const ORCHESTRATOR_START_LOCK_TIMEOUT_MS = 10_000;
/** A start holding the lock this long without a statement is cut off, releasing the lock. */
export const ORCHESTRATOR_START_LOCK_IDLE_MS = 60_000;
/**
 * How long a routed or tracked start has, from its route decision, to reach
 * the engine: its Temporal requests run with this deadline (a Temporal
 * request has none of its own and can hang), and a start not sent by then
 * fails, retryably (OrchestratorStartDeadlineError). Well below
 * ORCHESTRATOR_START_LOCK_IDLE_MS, so a fenced start can no longer land once
 * its lock could be cut; a move's acknowledgement waits for a tracked start
 * at most this long (OrchestratorStartsInFlight).
 */
export const ORCHESTRATOR_START_DEADLINE_MS = 30_000;
/** Fenced starts in flight per process, each holding one pool connection. */
export const ORCHESTRATOR_START_FENCE_CONCURRENCY = 4;
/** A fenced start waiting longer than this for a slot or a pool connection fails, retryably. */
export const ORCHESTRATOR_START_FENCE_WAIT_MS = 10_000;

/** A start that did not reach its engine by its deadline (ORCHESTRATOR_START_DEADLINE_MS); its caller retries it. */
export class OrchestratorStartDeadlineError extends Error {
  constructor(workflowId: string) {
    super(`Workflow start ${workflowId} passed its deadline before it was sent; retry it`);
    this.name = "OrchestratorStartDeadlineError";
  }
}

/**
 * `call` (a request of `engine`'s) with the start's deadline: refused once
 * it has passed, and cut off at it where the engine's client takes one.
 */
async function beforeDeadline<T>(
  engine: Pick<OrchestratorRoutedStarter, "withDeadline">,
  deadlineAtMs: number,
  workflowId: string,
  call: () => Promise<T>,
): Promise<T> {
  if (Date.now() >= deadlineAtMs) throw new OrchestratorStartDeadlineError(workflowId);
  return engine.withDeadline ? await engine.withDeadline(deadlineAtMs, call) : await call();
}

/** A fenced start that found no slot or pool connection in time; its caller retries it. */
export class OrchestratorStartFenceBusyError extends Error {
  constructor(workflowId: string, what: string, waitedMs: number) {
    super(
      `Workflow start ${workflowId} waited ${waitedMs} ms for ${what} of the start fence; retry it`,
    );
    this.name = "OrchestratorStartFenceBusyError";
  }
}

/**
 * The start fence on the database: a transaction-level advisory lock on the
 * workflow id, held across the route decision, the other-engine lookup and
 * the start. The job engine's lookup and start run in the lock's transaction
 * (`postgres(tx)`), so a Postgres start commits as the lock is released and
 * the next start's lookup sees it, and a fenced start needs one connection.
 * Starts of unlisted workspaces take no lock and use no connection here; a
 * move takes no lock either, so a hung start never holds a move.
 */
export function orchestratorStartFence(input: {
  db: Database;
  listed(workspaceId: string): boolean;
  /** The job engine's starter in `tx`, and the lane wake to run after its commit. */
  postgres(tx: Database): { workflow: OrchestratorRoutedStarter; afterCommit(): void };
  concurrency?: number;
  waitMs?: number;
}): OrchestratorStartFence {
  const limit = input.concurrency ?? ORCHESTRATOR_START_FENCE_CONCURRENCY;
  const waitMs = input.waitMs ?? ORCHESTRATOR_START_FENCE_WAIT_MS;
  let running = 0;
  const waiting: Array<{ grant(): void }> = [];
  // A finished start hands its slot straight to the next waiting one.
  const slot = async (workflowId: string) => {
    if (running < limit) {
      running += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        grant: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(entry), 1);
        reject(new OrchestratorStartFenceBusyError(workflowId, "a slot", waitMs));
      }, waitMs);
      waiting.push(entry);
    });
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next.grant();
    else running -= 1;
  };
  // The transaction, given up (and rolled back once it gets a connection)
  // if the pool has none for it in time.
  const locked = async <T>(
    workflowId: string,
    start: (postgres: OrchestratorRoutedStarter) => Promise<T>,
  ): Promise<T> => {
    let acquired = false;
    let abandoned = false;
    let afterCommit: (() => void) | undefined;
    const transaction = input.db.transaction(async (tx) => {
      if (abandoned)
        throw new OrchestratorStartFenceBusyError(workflowId, "a pool connection", waitMs);
      acquired = true;
      await tx.execute(
        sql`select pg_catalog.set_config('lock_timeout', ${`${ORCHESTRATOR_START_LOCK_TIMEOUT_MS}ms`}, true),
          pg_catalog.set_config('idle_in_transaction_session_timeout', ${`${ORCHESTRATOR_START_LOCK_IDLE_MS}ms`}, true)`,
      );
      await tx.execute(
        sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`opengeni-start:${workflowId}`}, 0))`,
      );
      const postgres = input.postgres(tx);
      afterCommit = postgres.afterCommit;
      return await start(postgres.workflow);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (acquired) return;
        abandoned = true;
        reject(new OrchestratorStartFenceBusyError(workflowId, "a pool connection", waitMs));
      }, waitMs);
    });
    try {
      const result = await Promise.race([transaction, gaveUp]);
      afterCommit?.();
      return result;
    } finally {
      clearTimeout(timer);
      // A given-up transaction rolls back by itself once it gets a connection.
      transaction.catch(() => undefined);
    }
  };
  return {
    listed: input.listed,
    hold: async (workflowId, start) => {
      await slot(workflowId);
      try {
        return await locked(workflowId, start);
      } finally {
        release();
      }
    },
  };
}

/**
 * A process's routed starts that took no fence (their workspace was not
 * listed in its view), and its plain Temporal starts before its engine runs.
 * Before the process acknowledges a move, its routing waits for those in
 * flight then (createOrchestratorWorkspaceRouting): a start that passed the
 * unlisted check before the move would otherwise land after the switch,
 * beside a start routed to the new engine. Each start has a deadline
 * (ORCHESTRATOR_START_DEADLINE_MS from when it is tracked), which its
 * requests carry: past it, the start can no longer land, so the wait ends
 * there even if the call has not returned. A move switches
 * ORCHESTRATOR_MOVE_SWITCH_DELAY_MS after its acknowledgement, which covers
 * a request the server was still finishing as its deadline passed.
 */
export type OrchestratorStartsInFlight = {
  /** Runs `start` with its deadline (milliseconds since the epoch), counted until it ends. */
  track<T>(start: (deadlineAtMs: number) => Promise<T>): Promise<T>;
  /**
   * True once every start in flight now has ended or passed its deadline;
   * false if one is still going after `timeoutMs`.
   */
  settled(timeoutMs: number): Promise<boolean>;
  /** How many are in flight. */
  count(): number;
};

export function createOrchestratorStartsInFlight(
  deadlineMs: number = ORCHESTRATOR_START_DEADLINE_MS,
): OrchestratorStartsInFlight {
  const inFlight = new Set<{ ended: Promise<void>; deadlineAtMs: number }>();
  return {
    track: (start) => {
      const deadlineAtMs = Date.now() + deadlineMs;
      const running = start(deadlineAtMs);
      const entry = {
        ended: running.then(
          () => undefined,
          () => undefined,
        ),
        deadlineAtMs,
      };
      inFlight.add(entry);
      void entry.ended.then(() => inFlight.delete(entry));
      return running;
    },
    settled: async (timeoutMs) => {
      const nowMs = Date.now();
      const going = [...inFlight].filter((entry) => entry.deadlineAtMs > nowMs);
      if (going.length === 0) return true;
      const timers: Array<ReturnType<typeof setTimeout>> = [];
      const over = (entry: (typeof going)[number]) =>
        Promise.race([
          entry.ended,
          new Promise<void>((resolve) => {
            timers.push(setTimeout(resolve, entry.deadlineAtMs - nowMs));
          }),
        ]);
      const late = new Promise<boolean>((resolve) => {
        timers.push(setTimeout(() => resolve(false), timeoutMs));
      });
      try {
        return await Promise.race([Promise.all(going.map(over)).then(() => true), late]);
      } finally {
        for (const timer of timers) clearTimeout(timer);
      }
    },
    count: () => inFlight.size,
  };
}

/** This process's unfenced starts (one per process, shared by its routers and its routing). */
export const orchestratorStartsInFlight = createOrchestratorStartsInFlight();

/**
 * A start of a workspace listed to run on the Postgres orchestrator while
 * this process's starts are not routed by workspace yet (its engine is not
 * running, or is still opening in place). It must not go to Temporal
 * unrouted, where it would skip the other-engine check. Retry it.
 */
export class OrchestratorWorkspaceStartsNotReadyError extends Error {
  constructor(what: string, workspaceId: string) {
    super(
      `${what} for workspace ${workspaceId} waits: the workspace is listed to run on the Postgres orchestrator, and this process does not route its starts yet; retry it`,
    );
    this.name = "OrchestratorWorkspaceStartsNotReadyError";
  }
}

/**
 * `workflow` with its `start` counted in `inFlight` (this process's by
 * default): the plain Temporal starter a process uses before its engine runs.
 * A start whose workspace (orchestratorStartWorkspaceId of its first
 * argument) `held` names is refused with OrchestratorWorkspaceStartsNotReadyError.
 *
 * With `retained`, a start whose id reuse policy refuses a run on record
 * (REJECT_DUPLICATE, ALLOW_DUPLICATE_FAILED_ONLY) first looks its id up in
 * the Postgres engine's retained history, as a routed start does, and is
 * refused as a duplicate (WorkflowExecutionAlreadyStartedError) when that
 * policy would refuse the run there: a workspace that moved back to Temporal
 * and settled is not listed any more, and a deployment rolled back from a
 * Postgres primary has cleared its marker, so Temporal alone would start that
 * id again (a once-a-day rig image refresh a second time that day, a retried
 * agent publish move, which names no workspace, or a background-command
 * credential renewal, which is never held, while it still runs there).
 */
export function trackedOrchestratorStarter<W extends { start(...args: never[]): Promise<unknown> }>(
  workflow: W,
  inFlight: OrchestratorStartsInFlight = orchestratorStartsInFlight,
  held?: (workspaceId: string) => boolean,
  retained?: OrchestratorRetainedRuns,
): W {
  return new Proxy(workflow, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      if (property === "start") {
        return (...args: never[]) => {
          const [type, options] = args as unknown as [
            string,
            { args?: unknown[]; workflowId?: string; workflowIdReusePolicy?: string } | undefined,
          ];
          const workspaceId = orchestratorStartWorkspaceId(options?.args?.[0]);
          if (workspaceId && held?.(workspaceId)) {
            return Promise.reject(new OrchestratorWorkspaceStartsNotReadyError(type, workspaceId));
          }
          const workflowId = options?.workflowId;
          const checked =
            retained && workflowId && refusesRunOnRecord(options?.workflowIdReusePolicy);
          return inFlight.track(async (deadlineAtMs) => {
            if (checked) {
              const status = await retained(workflowId);
              if (status !== null && refusedBy(options?.workflowIdReusePolicy, status)) {
                throw new WorkflowExecutionAlreadyStartedError(
                  `Workflow execution already started on the Postgres engine (${status})`,
                  workflowId,
                  type,
                );
              }
            }
            return await beforeDeadline(
              target as Pick<OrchestratorRoutedStarter, "withDeadline">,
              deadlineAtMs,
              workflowId ?? type,
              () => (value as (...a: never[]) => Promise<unknown>).apply(target, args),
            );
          });
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
}

/** The status of the Postgres engine's latest retained run of a workflow id, or null. */
export type OrchestratorRetainedRuns = (workflowId: string) => Promise<string | null>;

/**
 * The plain Temporal starter of a worker or API whose Postgres engine is not
 * running (yet, or any more): trackedOrchestratorStarter with the engine's
 * retained runs (orchestratorRetainedRuns) looked up for REJECT_DUPLICATE and
 * ALLOW_DUPLICATE_FAILED_ONLY ids, so an id that ran on Postgres before a
 * move back settled is refused here as the routed starts refuse it. `held` as
 * for trackedOrchestratorStarter.
 */
export function orchestratorTemporalFallbackStarter<
  W extends { start(...args: never[]): Promise<unknown> },
>(
  workflow: W,
  input: {
    db: Database;
    dbSchema: string;
    held?: (workspaceId: string) => boolean;
    inFlight?: OrchestratorStartsInFlight;
  },
): W {
  return trackedOrchestratorStarter(
    workflow,
    input.inFlight,
    input.held,
    orchestratorRetainedRuns(input.db, input.dbSchema),
  );
}

/**
 * The Postgres engine's retained runs, read without its engine (one indexed
 * statement). A database without the job schema (42P01) or a role not
 * granted it yet (42501) has no runs there.
 */
export function orchestratorRetainedRuns(db: Database, dbSchema: string): OrchestratorRetainedRuns {
  const schema = orchestratorJobsSchema(dbSchema);
  return async (workflowId) => {
    try {
      return await orchestratorLatestRun(db, schema, workflowId);
    } catch (error) {
      const code = nestedPostgresSqlState(error);
      if (code === "42P01" || code === "42501") return null;
      throw error;
    }
  };
}

function reusePolicyName(policy: string | undefined): string | undefined {
  return policy?.replace(/^WORKFLOW_ID_REUSE_POLICY_/, "");
}

/**
 * Whether this policy refuses a start next to a finished run, so a start
 * that is not routed looks the id up on the Postgres engine. Under
 * ALLOW_DUPLICATE only an open run there would refuse it, and a workspace
 * whose Postgres work may still run is held.
 */
function refusesRunOnRecord(policy: string | undefined): boolean {
  const name = reusePolicyName(policy);
  return name === "REJECT_DUPLICATE" || name === "ALLOW_DUPLICATE_FAILED_ONLY";
}

/**
 * Starts a non-session workflow on the engine its workspace runs on (the
 * first argument's workspace, orchestratorStartWorkspaceId; work tied to no
 * workspace goes to the primary), with a Temporal primary and workspaces listed to run on Postgres
 * (docs/postgres-orchestrator.md §3.1). One workflow id runs on one engine at
 * a time, and its id reuse policy holds across engines as within one: a
 * start first looks the id up on the other engine and is refused as a
 * duplicate (WorkflowExecutionAlreadyStartedError, which the start sites
 * already treat as "already running") when the policy would refuse that run
 * on one engine: an open run always, a completed one under
 * ALLOW_DUPLICATE_FAILED_ONLY, any run still on record under
 * REJECT_DUPLICATE. A run that outlives a move (a recording deletion that the
 * recovery sweep starts again, for one) so never gets a second run next to it
 * on the engine the workspace moved to, and a once-a-day start (a rig image
 * refresh) does not run again after a move on the same day.
 *
 * With `fence`, starts of a listed workspace's workflow id run one at a time
 * and pick their engine under the lock, so a start never straddles the
 * switch: whichever comes second finds the first one's run. Every other
 * start is counted in `inFlight` (this process's by default) until it ends,
 * so the process acknowledges a move only after the starts that passed the
 * unlisted check before it.
 */
export function workspaceRoutedWorkflowStart(input: {
  primaryFor(workspaceId: string | null): OrchestratorBackend;
  temporal: OrchestratorRoutedStarter;
  postgres: OrchestratorRoutedStarter;
  fence?: OrchestratorStartFence;
  inFlight?: OrchestratorStartsInFlight;
  /** A fenced start's deadline (ORCHESTRATOR_START_DEADLINE_MS; tests). */
  startDeadlineMs?: number;
}): OrchestratorRoutedStarter["start"] {
  const inFlight = input.inFlight ?? orchestratorStartsInFlight;
  const startDeadlineMs = input.startDeadlineMs ?? ORCHESTRATOR_START_DEADLINE_MS;
  return async (workflowType, options) => {
    const workspaceId = orchestratorStartWorkspaceId(options.args?.[0]);
    // Its deadline runs from the route decision (for a fenced start, once it
    // holds the lock).
    const routed = async (postgres: OrchestratorRoutedStarter, deadlineAtMs: number) => {
      const onPostgres = input.primaryFor(workspaceId) === "postgres";
      const [engine, other] = onPostgres ? [postgres, input.temporal] : [input.temporal, postgres];
      const status = await beforeDeadline(other, deadlineAtMs, options.workflowId, () =>
        statusOn(other, options.workflowId),
      );
      if (status !== null && refusedBy(options.workflowIdReusePolicy, status)) {
        throw new WorkflowExecutionAlreadyStartedError(
          `Workflow execution already started on the ${onPostgres ? "Temporal" : "Postgres"} engine (${status})`,
          options.workflowId,
          workflowType,
        );
      }
      return await beforeDeadline(engine, deadlineAtMs, options.workflowId, () =>
        engine.start(workflowType, options),
      );
    };
    const fence = input.fence;
    return workspaceId !== null && fence?.listed(workspaceId)
      ? await fence.hold(options.workflowId, (postgres) =>
          routed(postgres, Date.now() + startDeadlineMs),
        )
      : await inFlight.track((deadlineAtMs) => routed(input.postgres, deadlineAtMs));
  };
}

/** Whether a start with this id reuse policy is refused next to a run in `status`. */
function refusedBy(policy: string | undefined, status: string): boolean {
  if (status === "RUNNING") return true;
  const name = reusePolicyName(policy);
  if (name === "REJECT_DUPLICATE") return true;
  if (name === "ALLOW_DUPLICATE_FAILED_ONLY") return status === "COMPLETED";
  return false;
}

async function statusOn(
  engine: OrchestratorRoutedStarter,
  workflowId: string,
): Promise<string | null> {
  try {
    return (await engine.getHandle(workflowId).describe()).status.name;
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}
