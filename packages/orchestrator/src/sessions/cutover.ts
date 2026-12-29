import { Context } from "@temporalio/activity";
import {
  Client as TemporalClient,
  defaultPayloadConverter,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import {
  flipOrchestratorSessionToPostgres,
  flipOrchestratorSessionToTemporal,
  listOrchestratorHandovers,
  listOwedOrchestratorTemporalStarts,
  listPostgresOwnedOrchestratorSessions,
  describeOrchestratorError,
  orchestratorDatabaseNowMs,
  orchestratorSessionHasUnprocessedDispatch,
  orchestratorTemporalPeekFence,
  readOrchestratorSessionByWorkflowId,
  requestOrchestratorSessionHandover,
  settleOrchestratorTemporalStart,
  type OrchestratorBackend,
  type OrchestratorSessionIdentity,
  type OrchestratorSessionRow,
} from "../sql/sessions";
import { temporalSignalArgs, type TemporalSessionSignalPort } from "./routing";
import type { Database } from "@opengeni/db";
import { isPostgresOrchestratorRunId } from "../activity-context";
import { orchestratorLogMessage, type OrchestratorObservability } from "../metrics";
import type { OrchestratorWorkflowCatalogue, OrchestratorWorkflowEntry } from "../sql/jobs";
import {
  asOrchestratorMigrationSweeper,
  forgetSettledOrchestratorWorkspaces,
  handOverDelayedOrchestratorWorkflowStarts,
  listOrchestratorWorkspaceLoopCandidates,
  type OrchestratorDelayedWorkflowStart,
  type OrchestratorWorkspaceLoopCandidate,
  orchestratorWorkspaceWork,
  settleOrchestratorWorkspaceEngine,
} from "../sql/workspaces";
import { ORCHESTRATOR_WORKSPACE_REFRESH_MS, type OrchestratorWorkspaceRouting } from "./workspaces";

/**
 * Cutover between the Temporal engine and the Postgres engine
 * (docs/postgres-orchestrator.md §3). Everything here runs only when one
 * process runs both engines.
 */

/** The router's way into Temporal: signal-with-start, or signal an open run. */
export function createTemporalSessionSignalPort(client: TemporalClient): TemporalSessionSignalPort {
  return {
    signalWithStart: async (target, signal) => {
      await client.workflow.signalWithStart("sessionWorkflow", {
        taskQueue: target.taskQueue,
        workflowId: target.workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [
          {
            accountId: target.accountId,
            workspaceId: target.workspaceId,
            sessionId: target.sessionId,
          },
        ],
        signal: signal.kind,
        signalArgs: temporalSignalArgs(signal),
      });
    },
    signal: async (target, signal) => {
      try {
        await client.workflow
          .getHandle(target.workflowId)
          .signal(signal.kind, ...temporalSignalArgs(signal));
        return "delivered";
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return "not_found";
        throw error;
      }
    },
  };
}

/**
 * The Temporal side of the ownership fence: a Temporal `sessionWorkflow` run
 * whose session is owned by Postgres, or was asked to hand over, peeks
 * `{ kind: "deleted" }` and ends through its existing close path. Each
 * allowed peek records that a Temporal run is live, which makes a concurrent
 * flip to Postgres fail. With `fences`, only sessions of workspaces it
 * names go through the fence; the rest peek without a database read (a
 * workspace that is not listed cannot move, §3.1).
 */
export function fenceTemporalSessionActivities<T extends object>(
  activities: T,
  input: {
    db: Database;
    taskQueue: string;
    fences?: (workspaceId: string) => boolean | Promise<boolean>;
  },
): T {
  const record = activities as Record<string, unknown>;
  const peek = record.peekSessionWork;
  if (typeof peek !== "function") return activities;
  const fencedPeek = async (
    peekInput: {
      sessionId: string;
      workspaceId: string;
      observerAccountId?: string;
      includeDeletion?: boolean;
    },
    ...rest: unknown[]
  ) => {
    const execution = Context.current().info.workflowExecution;
    if (
      execution &&
      !isPostgresOrchestratorRunId(execution.runId) &&
      (input.fences ? await input.fences(peekInput.workspaceId) : true)
    ) {
      const allowed = await orchestratorTemporalPeekFence(input.db, {
        sessionId: peekInput.sessionId,
        workspaceId: peekInput.workspaceId,
        workflowId: execution.workflowId,
        taskQueue: input.taskQueue,
        ...(peekInput.observerAccountId ? { accountId: peekInput.observerAccountId } : {}),
      });
      if (!allowed) {
        // Histories from before session-close-deleted-v1 close on unavailable.
        return peekInput.includeDeletion ? { kind: "deleted" } : { kind: "unavailable" };
      }
    }
    return await (peek as (...args: unknown[]) => Promise<unknown>).call(
      activities,
      peekInput,
      ...rest,
    );
  };
  return { ...activities, peekSessionWork: fencedPeek } as T;
}

/**
 * The fence for a process that started Temporal-only: the original peek,
 * unchanged and without a database read, until `fenced()` returns the fenced
 * activities (the cutover marker appeared and the Postgres engine started in
 * place); from then on every Temporal peek goes through the fence.
 */
export function lazilyFencedTemporalSessionActivities<T extends object>(
  activities: T,
  fenced: () => T | undefined,
): T {
  type Peek = (...args: unknown[]) => Promise<unknown>;
  const peek = (activities as Record<string, unknown>).peekSessionWork;
  if (typeof peek !== "function") return activities;
  const peekSessionWork = (...args: unknown[]) => {
    const current = fenced() as Record<string, unknown> | undefined;
    if (!current) return (peek as Peek).apply(activities, args);
    return (current.peekSessionWork as Peek)(...args);
  };
  return { ...activities, peekSessionWork } as T;
}

type SessionWorkflowInput = { accountId: string; workspaceId: string; sessionId: string };

/** The input a Temporal session run started with (its first history event). */
async function temporalSessionInput(
  client: TemporalClient,
  execution: { workflowId: string; runId: string },
): Promise<SessionWorkflowInput | null> {
  const history = await client.workflowService.getWorkflowExecutionHistory({
    namespace: client.options.namespace,
    execution,
    maximumPageSize: 1,
  });
  const payload =
    history.history?.events?.[0]?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0];
  if (!payload) return null;
  const value = defaultPayloadConverter.fromPayload<Partial<SessionWorkflowInput>>(payload);
  return typeof value?.accountId === "string" &&
    typeof value.workspaceId === "string" &&
    typeof value.sessionId === "string"
    ? { accountId: value.accountId, workspaceId: value.workspaceId, sessionId: value.sessionId }
    : null;
}

function identityOf(row: OrchestratorSessionRow): OrchestratorSessionIdentity | null {
  if (!row.accountId) return null;
  return {
    sessionId: row.sessionId,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    workflowId: row.workflowId,
    taskQueue: row.taskQueue,
  };
}

export type OrchestratorMigrationSweepReport = {
  handoversRequested: number;
  flipped: number;
  temporalStarts: number;
  /** Workspace moves recorded as settled (§3.1). */
  workspacesSettled?: number;
  /** Delayed workflow starts of workspaces moving back, handed to Temporal (§3.1). */
  delayedStartsToTemporal?: number;
  /** What failed for one job or workspace; the rest of the pass went on. */
  failures?: string[];
};

/** Where a workspace moving back to Temporal hands its delayed job starts (§3.1). */
export type OrchestratorDelayedStartTarget = {
  workflows: OrchestratorWorkflowCatalogue;
  /** The Temporal task queue that runs a workflow lane. */
  taskQueue: (lane: OrchestratorWorkflowEntry["lane"]) => string;
};

/** Paging state the sweep carries between passes. */
export type OrchestratorMigrationSweepCursor = {
  /** The last Postgres-owned session id (rollback paging). */
  afterSessionId?: string;
  /** The Temporal visibility page token (full cutover paging). */
  temporalPageToken?: Uint8Array;
  /** Per workspace moving to Postgres: the scan of its sessions (§3.1). */
  workspaceScans?: Map<string, WorkspaceScan>;
  /** The last session asked to hand over whose Temporal run was checked. */
  afterHandoverSessionId?: string;
  /** When each session still on Temporal was last signalled to hand over. */
  handoverSignals?: Map<string, number>;
};

type WorkspaceScan = {
  /** The move the scan belongs to (a new move starts over). */
  requestedAtMs: number;
  /** The pass under way: when it started, where it is, whether it found a loop on Temporal. */
  pass?: {
    startedAtMs: number;
    before?: { createdAt: string; sessionId: string };
    onTemporal: boolean;
  };
  /** The last complete pass. */
  last?: { startedAtMs: number; onTemporal: boolean };
  /**
   * Sessions whose Temporal run a pass found closed, by their activity then:
   * skipped until it changes (after the settle threshold no new Temporal run
   * of the workspace starts, and a run that does start peeks first).
   */
  closed?: Map<string, string>;
};

/**
 * Each sweep beat pages through Postgres-owned sessions (rollback) and
 * moving workspaces for at most this long in all.
 */
const WORKSPACE_SCAN_BUDGET_MS = 10_000;
/**
 * A run asked to hand over that is still open is signalled again after this
 * long: the first signal may never have reached it.
 */
const HANDOVER_SIGNAL_REPEAT_MS = 5 * 60_000;
/** Sessions handled at once while paging (database and Temporal calls in flight). */
const WORKSPACE_SCAN_CONCURRENCY = 8;

/** Run `visit` over `items`, at most WORKSPACE_SCAN_CONCURRENCY at a time. */
async function visitBounded<T>(items: readonly T[], visit: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(WORKSPACE_SCAN_CONCURRENCY, queue.length) }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) await visit(next);
    }),
  );
}

/**
 * A pass that settles a move to Postgres starts this long after the move took
 * effect: every process re-reads the list within a refresh, so no Temporal
 * loop of the workspace starts after the pass began.
 */
const SETTLE_AFTER_EFFECTIVE_MS = 2 * ORCHESTRATOR_WORKSPACE_REFRESH_MS;

/**
 * Moves idle-but-waiting loops from the non-primary engine to the primary
 * one. Wakes move active sessions on their own (the router); this sweep
 * covers sessions that only wait on a timer.
 *
 * Postgres primary: each running Temporal `sessionWorkflow` is asked to hand
 * over (recorded, then a `sessionControl` signal makes it peek, and the fence
 * ends it). Once Temporal reports the run closed, the session flips to
 * Postgres, whose loop re-derives every wait from the database.
 *
 * Temporal primary (rollback): each Postgres-owned session is asked to hand
 * over (its loop re-peeks and closes); once no lease, proof or unprocessed
 * turn remains it flips to Temporal and a Temporal run is started.
 *
 * Temporal primary with workspaces on Postgres (§3.1, `workspaces`): the
 * rollback leaves those workspaces alone. For a workspace moving to Postgres
 * its sessions are read from the database and any whose Temporal run is
 * still open is asked to hand over, as with a Postgres primary. A
 * workspace's move is recorded as settled once nothing of it is left on the
 * old engine, and its sessions are no longer scanned.
 */
export async function runOrchestratorMigrationSweep(input: {
  db: Database;
  primary: OrchestratorBackend;
  temporal: TemporalClient;
  port: TemporalSessionSignalPort;
  taskQueue: string;
  limit: number;
  workspaces?: OrchestratorWorkspaceRouting;
  /** With it, a workspace moving back hands its delayed job starts to Temporal. */
  delayedStarts?: OrchestratorDelayedStartTarget;
  /** Carried between passes, so every pass moves on to sessions the previous one did not reach. */
  cursor?: OrchestratorMigrationSweepCursor;
}): Promise<OrchestratorMigrationSweepReport> {
  const report: OrchestratorMigrationSweepReport = {
    handoversRequested: 0,
    flipped: 0,
    temporalStarts: 0,
  };
  const { db, port } = input;
  const cursor = input.cursor ?? {};
  if (input.primary === "postgres") {
    await handOverTemporalLoops(input, cursor, report);
    await flipClosedTemporalHandovers(
      input,
      cursor,
      report,
      performance.now() + WORKSPACE_SCAN_BUDGET_MS,
    );
    return report;
  }
  // Temporal primary: repair owed Temporal starts first, then move Postgres loops.
  for (const row of await listOwedOrchestratorTemporalStarts(db, {
    taskQueue: input.taskQueue,
    limit: input.limit,
    olderThanMs: 30_000,
  })) {
    const target = identityOf(row);
    if (!target) continue;
    await port.signalWithStart(target, { kind: "queueChanged" });
    await settleOrchestratorTemporalStart(db, { sessionId: row.sessionId });
    report.temporalStarts += 1;
  }
  const onPostgres = input.workspaces?.postgresWorkspaces() ?? [];
  const budgetEndsAt = performance.now() + WORKSPACE_SCAN_BUDGET_MS;
  await handOverPostgresLoops(input, cursor, onPostgres, report, budgetEndsAt);
  const workspaces = input.workspaces;
  if (!workspaces) return report;
  const scans = (cursor.workspaceScans ??= new Map());
  const moving = new Set<string>();
  for (const row of workspaces.rows()) {
    if (row.engine !== "postgres" || row.state !== "moving") continue;
    if (!onPostgres.includes(row.workspaceId)) continue;
    moving.add(row.workspaceId);
    let scan = scans.get(row.workspaceId);
    if (scan?.requestedAtMs !== row.requestedAtMs) {
      scans.set(row.workspaceId, (scan = { requestedAtMs: row.requestedAtMs }));
    }
    await handOverWorkspaceLoops(input, row, scan, cursor, report, budgetEndsAt);
  }
  for (const workspaceId of scans.keys()) if (!moving.has(workspaceId)) scans.delete(workspaceId);
  if (moving.size > 0) await flipClosedTemporalHandovers(input, cursor, report, budgetEndsAt);
  report.workspacesSettled = await settleWorkspaceMoves(input, workspaces, scans, report);
  return report;
}

/**
 * Rollback: Postgres-owned sessions outside workspaces on Postgres, in id
 * order, page after page until the end of the pass or the beat's budget
 * (the cursor carries the place to the next beat). An idle one flips to
 * Temporal and a Temporal run is started; a busy one is asked to hand over
 * and flips on a later pass. Every flip is a compare-and-set, so sessions
 * handled at once cannot conflict.
 */
async function handOverPostgresLoops(
  input: { db: Database; port: TemporalSessionSignalPort; taskQueue: string; limit: number },
  cursor: OrchestratorMigrationSweepCursor,
  onPostgres: readonly string[],
  report: OrchestratorMigrationSweepReport,
  budgetEndsAt: number,
): Promise<void> {
  const { db, port } = input;
  const visit = async (row: OrchestratorSessionRow) => {
    const target = identityOf(row);
    if (!target) return;
    // A recorded post-turn hold still running is busy too: the Temporal run
    // would not know it, so the flip waits until the hold ended.
    const busy =
      row.leaseLive ||
      (row.holdUntilMs !== null && row.holdUntilMs > row.nowMs) ||
      row.pendingQuiescenceProofs.length > 0 ||
      (await orchestratorSessionHasUnprocessedDispatch(db, row.sessionId));
    if (busy) {
      if (
        !row.handoverRequested &&
        (await requestOrchestratorSessionHandover(db, { ...target, backend: "postgres" }))
      ) {
        report.handoversRequested += 1;
      }
      return;
    }
    if (await flipOrchestratorSessionToTemporal(db, { sessionId: row.sessionId })) {
      report.flipped += 1;
      // Always start Temporal: a signal may have made the row due just
      // before the flip, and the Temporal run re-reads all durable work.
      await port.signalWithStart(target, { kind: "queueChanged" });
      await settleOrchestratorTemporalStart(db, { sessionId: row.sessionId });
      report.temporalStarts += 1;
    }
  };
  do {
    const rows = await listPostgresOwnedOrchestratorSessions(db, {
      taskQueue: input.taskQueue,
      limit: input.limit,
      ...(cursor.afterSessionId ? { afterSessionId: cursor.afterSessionId } : {}),
      excludeWorkspaceIds: onPostgres,
    });
    await visitBounded(rows, visit);
    const last = rows.length === input.limit ? rows.at(-1)?.sessionId : undefined;
    if (!last) {
      // End of the pass: the next beat starts over (busy sessions wait for it).
      delete cursor.afterSessionId;
      return;
    }
    cursor.afterSessionId = last;
  } while (performance.now() < budgetEndsAt);
}

/**
 * A workspace's sessions, newest first, from the database, page after page
 * until the beat's budget is spent: ask those whose Temporal run is still
 * open to hand over. A pass starts only once the move can settle (two
 * routing refreshes after it took effect), so one complete pass that found
 * none on Temporal lets the move settle.
 */
async function handOverWorkspaceLoops(
  input: {
    db: Database;
    temporal: TemporalClient;
    port: TemporalSessionSignalPort;
    taskQueue: string;
    limit: number;
  },
  workspace: { workspaceId: string; effectiveAtMs: number },
  scan: WorkspaceScan,
  cursor: OrchestratorMigrationSweepCursor,
  report: OrchestratorMigrationSweepReport,
  budgetEndsAt: number,
): Promise<void> {
  const { db, temporal, port } = input;
  const { workspaceId } = workspace;
  if (!scan.pass) {
    const nowMs = await orchestratorDatabaseNowMs(db);
    if (nowMs < workspace.effectiveAtMs + SETTLE_AFTER_EFFECTIVE_MS) return;
    scan.pass = { startedAtMs: nowMs, onTemporal: false };
  }
  const pass = scan.pass;
  const closed = (scan.closed ??= new Map());
  const visit = async (candidate: OrchestratorWorkspaceLoopCandidate) => {
    if (candidate.handoverRequested) {
      pass.onTemporal = true;
      return;
    }
    if (closed.get(candidate.sessionId) === candidate.activity) return;
    let open = false;
    try {
      const description = await temporal.workflow.getHandle(candidate.workflowId).describe();
      open = description.status.name === "RUNNING";
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) throw error;
    }
    // A closed run moves to Postgres at the session's next wake (the router).
    if (!open) {
      closed.set(candidate.sessionId, candidate.activity);
      return;
    }
    closed.delete(candidate.sessionId);
    pass.onTemporal = true;
    const target = {
      sessionId: candidate.sessionId,
      accountId: candidate.accountId,
      workspaceId,
      workflowId: candidate.workflowId,
      taskQueue: input.taskQueue,
    };
    if (await requestOrchestratorSessionHandover(db, { ...target, backend: "temporal" })) {
      report.handoversRequested += 1;
      await port.signal(target, { kind: "sessionControl" });
      (cursor.handoverSignals ??= new Map()).set(target.sessionId, performance.now());
    }
  };
  do {
    const page = await listOrchestratorWorkspaceLoopCandidates(db, {
      workspaceId,
      limit: input.limit,
      ...(pass.before ? { before: pass.before } : {}),
    });
    await visitBounded(page, visit);
    const last = page.at(-1);
    if (page.length < input.limit || !last) {
      scan.last = { startedAtMs: pass.startedAtMs, onTemporal: pass.onTemporal };
      delete scan.pass;
      return;
    }
    pass.before = { createdAt: last.createdAt, sessionId: last.sessionId };
  } while (performance.now() < budgetEndsAt);
}

/**
 * Full cutover to a Postgres primary: one page of every running Temporal
 * session loop of the task queue, each asked to hand over.
 */
async function handOverTemporalLoops(
  input: {
    db: Database;
    temporal: TemporalClient;
    port: TemporalSessionSignalPort;
    taskQueue: string;
    limit: number;
  },
  cursor: OrchestratorMigrationSweepCursor,
  report: OrchestratorMigrationSweepReport,
): Promise<void> {
  const { db, temporal, port } = input;
  const query = `WorkflowType = 'sessionWorkflow' AND ExecutionStatus = 'Running' AND TaskQueue = '${input.taskQueue.replaceAll("'", "")}'`;
  const page = await temporal.workflowService.listWorkflowExecutions({
    namespace: temporal.options.namespace,
    query,
    pageSize: input.limit,
    ...(cursor.temporalPageToken ? { nextPageToken: cursor.temporalPageToken } : {}),
  });
  for (const raw of page.executions ?? []) {
    const workflowId = raw.execution?.workflowId;
    const runId = raw.execution?.runId;
    if (!workflowId || !runId) continue;
    const row = await readOrchestratorSessionByWorkflowId(db, workflowId);
    if (row?.backend === "postgres" || row?.handoverRequested) continue;
    const start = await temporalSessionInput(temporal, { workflowId, runId });
    if (!start) continue;
    const target = { ...start, workflowId, taskQueue: input.taskQueue };
    if (await requestOrchestratorSessionHandover(db, { ...target, backend: "temporal" })) {
      report.handoversRequested += 1;
      await port.signal(target, { kind: "sessionControl" });
      (cursor.handoverSignals ??= new Map()).set(target.sessionId, performance.now());
    }
  }
  // Start over from the first page once the listing ran out.
  if (page.nextPageToken && page.nextPageToken.length > 0) {
    cursor.temporalPageToken = page.nextPageToken;
  } else {
    delete cursor.temporalPageToken;
  }
}

/**
 * Sessions asked to hand over, in id order, page after page until the end of
 * the pass or the beat's budget (the cursor carries the place to the next
 * beat): flip those whose Temporal run closed, and signal again a run that is
 * still open. One session that fails is reported and leaves the others alone.
 */
async function flipClosedTemporalHandovers(
  input: {
    db: Database;
    temporal: TemporalClient;
    port: TemporalSessionSignalPort;
    taskQueue: string;
    limit: number;
  },
  cursor: OrchestratorMigrationSweepCursor,
  report: OrchestratorMigrationSweepReport,
  budgetEndsAt: number,
): Promise<void> {
  const { db, temporal, port } = input;
  const signals = (cursor.handoverSignals ??= new Map());
  const visit = async (row: OrchestratorSessionRow) => {
    const target = identityOf(row);
    if (!target) return;
    const checkedAtMs = await orchestratorDatabaseNowMs(db);
    let open = false;
    try {
      const description = await temporal.workflow.getHandle(row.workflowId).describe();
      open = description.status.name === "RUNNING";
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) throw error;
    }
    if (open) {
      const signalledAtMs = signals.get(row.sessionId);
      if (
        signalledAtMs === undefined ||
        performance.now() - signalledAtMs >= HANDOVER_SIGNAL_REPEAT_MS
      ) {
        await port.signal(target, { kind: "sessionControl" });
        signals.set(row.sessionId, performance.now());
      }
      return;
    }
    signals.delete(row.sessionId);
    if (
      await flipOrchestratorSessionToPostgres(db, { ...target, temporalCheckedAtMs: checkedAtMs })
    ) {
      report.flipped += 1;
    }
  };
  do {
    const rows = await listOrchestratorHandovers(db, {
      backend: "temporal",
      taskQueue: input.taskQueue,
      limit: input.limit,
      ...(cursor.afterHandoverSessionId ? { afterSessionId: cursor.afterHandoverSessionId } : {}),
    });
    await visitBounded(rows, async (row) => {
      try {
        await visit(row);
      } catch (error) {
        (report.failures ??= []).push(
          `handing over session ${row.sessionId}: ${describeOrchestratorError(error)}`,
        );
      }
    });
    const last = rows.length === input.limit ? rows.at(-1)?.sessionId : undefined;
    if (!last) {
      // End of the pass: the next beat starts over. A session whose signal is
      // long due again left the list another way (deleted, or no longer asked).
      delete cursor.afterHandoverSessionId;
      const forgetBeforeMs = performance.now() - 2 * HANDOVER_SIGNAL_REPEAT_MS;
      for (const [sessionId, signalledAtMs] of signals) {
        if (signalledAtMs < forgetBeforeMs) signals.delete(sessionId);
      }
      return;
    }
    cursor.afterHandoverSessionId = last;
  } while (performance.now() < budgetEndsAt);
}

/**
 * Record workspace moves (§3.1) whose old engine has nothing of the
 * workspace left, and forget settled moves back to Temporal after their
 * grace period. A move to Postgres also needs a complete pass over the
 * workspace's sessions, begun after every process routes it to Postgres,
 * that found none of its loops on Temporal; in-flight Temporal jobs of the
 * workspace finish on Temporal.
 */
async function settleWorkspaceMoves(
  input: Parameters<typeof runOrchestratorMigrationSweep>[0],
  workspaces: OrchestratorWorkspaceRouting,
  scans: ReadonlyMap<string, WorkspaceScan>,
  report: OrchestratorMigrationSweepReport,
): Promise<number> {
  const { db, delayedStarts } = input;
  const failed = (what: string, error: unknown) =>
    (report.failures ??= []).push(`${what}: ${describeOrchestratorError(error)}`);
  let settled = 0;
  for (const row of workspaces.rows()) {
    if (row.state !== "moving") continue;
    // A move back to Temporal not in effect yet: its work still starts on Postgres.
    if (row.engine === "temporal" && workspaces.primaryFor(row.workspaceId) === "postgres")
      continue;
    try {
      if (delayedStarts) {
        // Moving to Postgres, it only re-drives starts already handed over.
        const { moved } = await handOverDelayedOrchestratorWorkflowStarts(db, {
          workspaceId: row.workspaceId,
          workflows: delayedStarts.workflows,
          newStarts: row.engine === "temporal",
          start: async (job) => {
            // A re-drive first looks for the run an earlier attempt started.
            if (job.redrive && (await delayedStartOnTemporal(input.temporal, job))) return;
            try {
              await input.temporal.workflow.start(job.workflowType, {
                taskQueue: job.taskQueue ?? delayedStarts.taskQueue(job.lane),
                workflowId: job.workflowId,
                args: job.input === null ? [] : [job.input],
                startDelay: job.delayMs,
                // The starter's own policy (Temporal's default for jobs from before it was kept).
                workflowIdReusePolicy: job.reusePolicy ?? "ALLOW_DUPLICATE",
                memo: { [DELAYED_JOB_MEMO]: job.jobId },
              });
            } catch (error) {
              // That policy refused a second run of the id: Temporal's own
              // dedupe, as the starter would have met it on Temporal.
              if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
            }
          },
          failed: (job, error) =>
            failed(`handing ${job.workflowType} ${job.workflowId} to Temporal`, error),
        });
        report.delayedStartsToTemporal = (report.delayedStartsToTemporal ?? 0) + moved;
      }
      if (row.engine === "postgres") {
        const pass = scans.get(row.workspaceId)?.last;
        if (!pass || pass.onTemporal) continue;
        if (pass.startedAtMs < row.effectiveAtMs + SETTLE_AFTER_EFFECTIVE_MS) continue;
        const work = await orchestratorWorkspaceWork(db, row.workspaceId);
        // A delayed job handed to Temporal before this move keeps it open
        // until a re-drive starts it there (it never runs on Postgres).
        if (work.temporalHandovers > 0 || work.temporalSchedules > 0 || work.handedJobs > 0)
          continue;
      } else {
        const work = await orchestratorWorkspaceWork(db, row.workspaceId);
        if (work.postgresSessions + work.dispatches + work.postgresSchedules + work.jobs > 0)
          continue;
      }
      if (await settleOrchestratorWorkspaceEngine(db, row)) settled += 1;
    } catch (error) {
      failed(`settling workspace ${row.workspaceId}`, error);
    }
  }
  await forgetSettledOrchestratorWorkspaces(db);
  if (settled > 0) await workspaces.refresh();
  return settled;
}

/** The memo a handed-over delayed job's Temporal run carries: the job's id. */
const DELAYED_JOB_MEMO = "opengeniOrchestratorJob";

/**
 * Whether an earlier hand-over attempt already started this job on
 * Temporal: the workflow id's latest run carries the job's memo, or started
 * after the job was handed over.
 */
async function delayedStartOnTemporal(
  temporal: TemporalClient,
  job: OrchestratorDelayedWorkflowStart,
): Promise<boolean> {
  try {
    const run = await temporal.workflow.getHandle(job.workflowId).describe();
    return (
      run.memo?.[DELAYED_JOB_MEMO] === job.jobId ||
      (job.handedAtMs !== undefined && run.startTime.getTime() >= job.handedAtMs)
    );
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return false;
    throw error;
  }
}

/** Run the migration sweep on a cadence until closed. */
export function startOrchestratorMigrationSweep(input: {
  db: Database;
  primary: OrchestratorBackend;
  temporal: TemporalClient;
  port: TemporalSessionSignalPort;
  taskQueue: string;
  everyMs?: number;
  limit?: number;
  workspaces?: OrchestratorWorkspaceRouting;
  delayedStarts?: OrchestratorDelayedStartTarget;
  /**
   * Whether this process sweeps (the registry leader, orchestratorProcessLeads):
   * one control worker makes the Temporal calls instead of each in turn. A
   * failed check sweeps (the advisory lock still keeps it to one at a time).
   */
  leads?: () => Promise<boolean>;
  observability?: OrchestratorObservability;
}): { close(): Promise<void>; runOnce(): Promise<OrchestratorMigrationSweepReport> } {
  const cursor: OrchestratorMigrationSweepCursor = {};
  let running: Promise<OrchestratorMigrationSweepReport> | null = null;
  const idle: OrchestratorMigrationSweepReport = {
    handoversRequested: 0,
    flipped: 0,
    temporalStarts: 0,
  };
  // One process sweeps at a time; the others skip the beat.
  const leads = async () => (input.leads ? await input.leads().catch(() => true) : true);
  const runOnce = () => {
    running ??= leads()
      .then((leader) =>
        leader
          ? asOrchestratorMigrationSweeper(input.db, input.taskQueue, () =>
              runOrchestratorMigrationSweep({
                db: input.db,
                primary: input.primary,
                temporal: input.temporal,
                port: input.port,
                taskQueue: input.taskQueue,
                limit: input.limit ?? 50,
                ...(input.workspaces ? { workspaces: input.workspaces } : {}),
                ...(input.delayedStarts ? { delayedStarts: input.delayedStarts } : {}),
                cursor,
              }),
            )
          : null,
      )
      .then((report) => report ?? idle)
      .finally(() => {
        running = null;
      });
    return running;
  };
  const timer = setInterval(() => {
    void runOnce().then(
      ({ failures, ...report }) => {
        for (const failure of failures ?? []) {
          input.observability?.warn?.(
            `Postgres orchestrator migration sweep: ${failure} (retried next pass)`,
            { surface: "postgres_orchestrator" },
          );
        }
        if (
          report.handoversRequested +
            report.flipped +
            report.temporalStarts +
            (report.workspacesSettled ?? 0) >
          0
        ) {
          input.observability?.info?.(
            orchestratorLogMessage("Postgres orchestrator migration sweep moved sessions", {
              primary: input.primary,
              ...report,
            }),
            { surface: "postgres_orchestrator" },
          );
        }
      },
      (error: unknown) =>
        input.observability?.warn?.(
          `Postgres orchestrator migration sweep failed: ${describeOrchestratorError(error)}`,
          { surface: "postgres_orchestrator" },
        ),
    );
  }, input.everyMs ?? 30_000);
  timer.unref?.();
  return {
    runOnce,
    close: async () => {
      clearInterval(timer);
      await running?.catch(() => undefined);
    },
  };
}
