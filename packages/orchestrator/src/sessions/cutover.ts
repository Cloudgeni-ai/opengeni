import { Context } from "@temporalio/activity";
import {
  Client as TemporalClient,
  defaultPayloadConverter,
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
import type { OrchestratorObservability } from "../metrics";
import {
  forgetSettledOrchestratorWorkspaces,
  orchestratorWorkspaceWork,
  settleOrchestratorWorkspaceEngine,
} from "../sql/workspaces";
import type { OrchestratorWorkspaceRouting } from "./workspaces";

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
  input: { db: Database; taskQueue: string; fences?: (workspaceId: string) => boolean },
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
      (input.fences?.(peekInput.workspaceId) ?? true)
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
};

/** Paging and cycle state the sweep carries between passes. */
export type OrchestratorMigrationSweepCursor = {
  /** The last Postgres-owned session id (rollback paging). */
  afterSessionId?: string;
  /** The Temporal visibility page token (cutover paging). */
  temporalPageToken?: Uint8Array;
  /** Workspace of each listed Temporal run (its start input never changes). */
  workspaceOf?: Map<string, string>;
  /** The listing pass over every running Temporal session loop now under way. */
  cycle?: { startedAtMs: number; onTemporal: Set<string> };
  /** The last complete pass: when it started and the Postgres-bound workspaces it found on Temporal. */
  lastCycle?: { startedAtMs: number; onTemporal: Set<string> };
};

const WORKSPACE_OF_CACHE_LIMIT = 100_000;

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
 * rollback leaves those workspaces alone, and their running Temporal loops
 * are handed over to Postgres as with a Postgres primary. A workspace's move
 * is recorded as settled once nothing of it is left on the old engine.
 */
export async function runOrchestratorMigrationSweep(input: {
  db: Database;
  primary: OrchestratorBackend;
  temporal: TemporalClient;
  port: TemporalSessionSignalPort;
  taskQueue: string;
  limit: number;
  workspaces?: OrchestratorWorkspaceRouting;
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
    await handOverTemporalLoops(input, cursor, report, () => true);
    await flipClosedTemporalHandovers(input, report);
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
  const rows = await listPostgresOwnedOrchestratorSessions(db, {
    taskQueue: input.taskQueue,
    limit: input.limit,
    ...(cursor.afterSessionId ? { afterSessionId: cursor.afterSessionId } : {}),
    excludeWorkspaceIds: onPostgres,
  });
  const last = rows.length === input.limit ? rows.at(-1)?.sessionId : undefined;
  if (last) cursor.afterSessionId = last;
  else delete cursor.afterSessionId;
  for (const row of rows) {
    const target = identityOf(row);
    if (!target) continue;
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
      continue;
    }
    if (await flipOrchestratorSessionToTemporal(db, { sessionId: row.sessionId })) {
      report.flipped += 1;
      // Always start Temporal: a signal may have made the row due just
      // before the flip, and the Temporal run re-reads all durable work.
      await port.signalWithStart(target, { kind: "queueChanged" });
      await settleOrchestratorTemporalStart(db, { sessionId: row.sessionId });
      report.temporalStarts += 1;
    }
  }
  const workspaces = input.workspaces;
  if (!workspaces) return report;
  if (onPostgres.length > 0 || cursor.cycle) {
    const bound = new Set(onPostgres);
    await handOverTemporalLoops(input, cursor, report, (workspaceId) => bound.has(workspaceId));
    await flipClosedTemporalHandovers(input, report);
  }
  report.workspacesSettled = await settleWorkspaceMoves(db, workspaces, cursor);
  return report;
}

/**
 * One page of running Temporal session loops: ask those of sessions bound
 * for Postgres to hand over. Tracks complete listing passes, so a move can
 * tell when none of its workspace's loops is left on Temporal.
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
  toPostgres: (workspaceId: string) => boolean,
): Promise<void> {
  const { db, temporal, port } = input;
  if (!cursor.temporalPageToken) {
    cursor.cycle = { startedAtMs: await orchestratorDatabaseNowMs(db), onTemporal: new Set() };
  }
  const query = `WorkflowType = 'sessionWorkflow' AND ExecutionStatus = 'Running' AND TaskQueue = '${input.taskQueue.replaceAll("'", "")}'`;
  const page = await temporal.workflowService.listWorkflowExecutions({
    namespace: temporal.options.namespace,
    query,
    pageSize: input.limit,
    ...(cursor.temporalPageToken ? { nextPageToken: cursor.temporalPageToken } : {}),
  });
  const workspaceOf = (cursor.workspaceOf ??= new Map());
  for (const raw of page.executions ?? []) {
    const workflowId = raw.execution?.workflowId;
    const runId = raw.execution?.runId;
    if (!workflowId || !runId) continue;
    const row = await readOrchestratorSessionByWorkflowId(db, workflowId);
    if (row?.backend === "postgres") continue;
    if (row?.handoverRequested) {
      cursor.cycle?.onTemporal.add(row.workspaceId);
      continue;
    }
    let workspaceId = row?.workspaceId ?? workspaceOf.get(workflowId);
    let start: Awaited<ReturnType<typeof temporalSessionInput>> | undefined;
    if (!workspaceId) {
      start = await temporalSessionInput(temporal, { workflowId, runId });
      if (!start) continue;
      workspaceId = start.workspaceId;
      if (workspaceOf.size >= WORKSPACE_OF_CACHE_LIMIT) workspaceOf.clear();
      workspaceOf.set(workflowId, workspaceId);
    }
    if (!toPostgres(workspaceId)) continue;
    cursor.cycle?.onTemporal.add(workspaceId);
    start ??= await temporalSessionInput(temporal, { workflowId, runId });
    if (!start) continue;
    const target = { ...start, workflowId, taskQueue: input.taskQueue };
    if (await requestOrchestratorSessionHandover(db, { ...target, backend: "temporal" })) {
      report.handoversRequested += 1;
      await port.signal(target, { kind: "sessionControl" });
    }
  }
  // Start over from the first page once the listing ran out.
  if (page.nextPageToken && page.nextPageToken.length > 0) {
    cursor.temporalPageToken = page.nextPageToken;
  } else {
    delete cursor.temporalPageToken;
    if (cursor.cycle) cursor.lastCycle = cursor.cycle;
    delete cursor.cycle;
  }
}

/** Flip sessions whose Temporal run closed after being asked to hand over. */
async function flipClosedTemporalHandovers(
  input: { db: Database; temporal: TemporalClient; taskQueue: string; limit: number },
  report: OrchestratorMigrationSweepReport,
): Promise<void> {
  const { db, temporal } = input;
  for (const row of await listOrchestratorHandovers(db, {
    backend: "temporal",
    taskQueue: input.taskQueue,
    limit: input.limit,
  })) {
    const target = identityOf(row);
    if (!target) continue;
    const checkedAtMs = await orchestratorDatabaseNowMs(db);
    let open = false;
    try {
      const description = await temporal.workflow.getHandle(row.workflowId).describe();
      open = description.status.name === "RUNNING";
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) throw error;
    }
    if (open) continue;
    if (
      await flipOrchestratorSessionToPostgres(db, { ...target, temporalCheckedAtMs: checkedAtMs })
    ) {
      report.flipped += 1;
    }
  }
}

/**
 * Record workspace moves (§3.1) whose old engine has nothing of the
 * workspace left, and forget settled moves back to Temporal after their
 * grace period. A move to Postgres also needs a complete listing pass, begun
 * after the move took effect, that found none of the workspace's loops on
 * Temporal; in-flight Temporal jobs of the workspace finish on Temporal.
 */
async function settleWorkspaceMoves(
  db: Database,
  workspaces: OrchestratorWorkspaceRouting,
  cursor: OrchestratorMigrationSweepCursor,
): Promise<number> {
  let settled = 0;
  const onPostgres = new Set(workspaces.postgresWorkspaces());
  for (const row of workspaces.rows()) {
    if (row.state !== "moving") continue;
    if (row.engine === "postgres") {
      const pass = cursor.lastCycle;
      if (!onPostgres.has(row.workspaceId) || !pass) continue;
      if (pass.startedAtMs < row.effectiveAtMs || pass.onTemporal.has(row.workspaceId)) continue;
      const work = await orchestratorWorkspaceWork(db, row.workspaceId);
      if (work.temporalHandovers > 0 || work.temporalSchedules > 0) continue;
    } else {
      const work = await orchestratorWorkspaceWork(db, row.workspaceId);
      if (work.postgresSessions + work.dispatches + work.postgresSchedules + work.jobs > 0)
        continue;
    }
    if (await settleOrchestratorWorkspaceEngine(db, row)) settled += 1;
  }
  await forgetSettledOrchestratorWorkspaces(db);
  if (settled > 0) await workspaces.refresh();
  return settled;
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
  observability?: OrchestratorObservability;
}): { close(): Promise<void>; runOnce(): Promise<OrchestratorMigrationSweepReport> } {
  const cursor: OrchestratorMigrationSweepCursor = {};
  let running: Promise<OrchestratorMigrationSweepReport> | null = null;
  const runOnce = () => {
    running ??= runOrchestratorMigrationSweep({
      db: input.db,
      primary: input.primary,
      temporal: input.temporal,
      port: input.port,
      taskQueue: input.taskQueue,
      limit: input.limit ?? 50,
      ...(input.workspaces ? { workspaces: input.workspaces } : {}),
      cursor,
    }).finally(() => {
      running = null;
    });
    return running;
  };
  const timer = setInterval(() => {
    void runOnce().then(
      (report) => {
        if (
          report.handoversRequested +
            report.flipped +
            report.temporalStarts +
            (report.workspacesSettled ?? 0) >
          0
        ) {
          input.observability?.info?.("Postgres orchestrator migration sweep moved sessions", {
            surface: "postgres_orchestrator",
            primary: input.primary,
            ...report,
          });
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
