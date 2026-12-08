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
 * flip to Postgres fail.
 */
export function fenceTemporalSessionActivities<T extends object>(
  activities: T,
  input: { db: Database; taskQueue: string },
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
    if (execution && !isPostgresOrchestratorRunId(execution.runId)) {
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
};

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
 */
export async function runOrchestratorMigrationSweep(input: {
  db: Database;
  primary: OrchestratorBackend;
  temporal: TemporalClient;
  port: TemporalSessionSignalPort;
  taskQueue: string;
  limit: number;
  /**
   * Paging cursors carried between passes: the Temporal visibility page
   * token (cutover) and the last session id (rollback), so every pass moves
   * on to sessions the previous one did not reach.
   */
  cursor?: { afterSessionId?: string; temporalPageToken?: Uint8Array };
}): Promise<OrchestratorMigrationSweepReport> {
  const report: OrchestratorMigrationSweepReport = {
    handoversRequested: 0,
    flipped: 0,
    temporalStarts: 0,
  };
  const { db, temporal, port } = input;
  if (input.primary === "postgres") {
    const query = `WorkflowType = 'sessionWorkflow' AND ExecutionStatus = 'Running' AND TaskQueue = '${input.taskQueue.replaceAll("'", "")}'`;
    const pageCursor = input.cursor ?? {};
    const page = await temporal.workflowService.listWorkflowExecutions({
      namespace: temporal.options.namespace,
      query,
      pageSize: input.limit,
      ...(pageCursor.temporalPageToken ? { nextPageToken: pageCursor.temporalPageToken } : {}),
    });
    // Start over from the first page once the listing ran out.
    if (page.nextPageToken && page.nextPageToken.length > 0) {
      pageCursor.temporalPageToken = page.nextPageToken;
    } else {
      delete pageCursor.temporalPageToken;
    }
    for (const raw of page.executions ?? []) {
      const workflowId = raw.execution?.workflowId;
      const runId = raw.execution?.runId;
      if (!workflowId || !runId) continue;
      const execution = { workflowId, runId };
      const row = await readOrchestratorSessionByWorkflowId(db, execution.workflowId);
      if (row && (row.handoverRequested || row.backend === "postgres")) continue;
      const start = await temporalSessionInput(temporal, {
        workflowId: execution.workflowId,
        runId: execution.runId,
      });
      if (!start) continue;
      const target = { ...start, workflowId: execution.workflowId, taskQueue: input.taskQueue };
      if (await requestOrchestratorSessionHandover(db, { ...target, backend: "temporal" })) {
        report.handoversRequested += 1;
        await port.signal(target, { kind: "sessionControl" });
      }
    }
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
  const cursor = input.cursor ?? {};
  const rows = await listPostgresOwnedOrchestratorSessions(db, {
    taskQueue: input.taskQueue,
    limit: input.limit,
    ...(cursor.afterSessionId ? { afterSessionId: cursor.afterSessionId } : {}),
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
  return report;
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
  observability?: OrchestratorObservability;
}): { close(): Promise<void>; runOnce(): Promise<OrchestratorMigrationSweepReport> } {
  const cursor: { afterSessionId?: string; temporalPageToken?: Uint8Array } = {};
  let running: Promise<OrchestratorMigrationSweepReport> | null = null;
  const runOnce = () => {
    running ??= runOrchestratorMigrationSweep({
      db: input.db,
      primary: input.primary,
      temporal: input.temporal,
      port: input.port,
      taskQueue: input.taskQueue,
      limit: input.limit ?? 50,
      cursor,
    }).finally(() => {
      running = null;
    });
    return running;
  };
  const timer = setInterval(() => {
    void runOnce().then(
      (report) => {
        if (report.handoversRequested + report.flipped + report.temporalStarts > 0) {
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
