import type { Database } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { sql } from "drizzle-orm";
import type { OrchestratorBackend } from "./channels";

/** The signals a session loop receives, as the Temporal workflow names them. */
export type OrchestratorSessionSignalKind =
  | "userMessage"
  | "queueChanged"
  | "approvalDecision"
  | "sessionControl"
  | "codexCapacityChanged"
  | "sessionAttemptQuiesced";

export type OrchestratorSessionCounters = {
  wake: number;
  interruption: number;
  approval: number;
  capacity: number;
  proof: number;
};

export type OrchestratorQuiescenceProof = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  workflowId: string;
  workflowRunId: string;
  activityId: string;
};

export type OrchestratorSessionRow = {
  sessionId: string;
  /** Null only on a Temporal-owned row recorded by its peek fence. */
  accountId: string | null;
  workspaceId: string;
  workflowId: string;
  taskQueue: string;
  backend: OrchestratorBackend;
  epoch: number;
  runId: string | null;
  leaseOwner: string | null;
  leaseLive: boolean;
  counters: OrchestratorSessionCounters;
  pendingQuiescenceProofs: OrchestratorQuiescenceProof[];
  nextWakeAtMs: number | null;
  holdUntilMs: number | null;
  handoverRequested: boolean;
  temporalSeenAtMs: number | null;
  lastSignalAtMs: number | null;
  /** Bumped whenever one of the session's turns settles. */
  dispatchSettledSeq: number;
  /** Last change of the row (retention compares it). */
  updatedAtMs: number;
  /** Database clock when the statement ran. */
  nowMs: number;
};

export type SessionSqlRow = {
  session_id: string;
  account_id: string | null;
  workspace_id: string;
  workflow_id: string;
  task_queue: string;
  backend: OrchestratorBackend;
  epoch: number;
  run_id: string | null;
  lease_owner: string | null;
  lease_live: boolean;
  wake_seq: number;
  interruption_seq: number;
  approval_seq: number;
  capacity_seq: number;
  proof_seq: number;
  pending_quiescence_proofs: unknown;
  next_wake_at_ms: number | null;
  hold_until_ms: number | null;
  handover_requested: boolean;
  temporal_seen_at_ms: number | null;
  last_signal_at_ms: number | null;
  dispatch_settled_seq: number;
  updated_at_ms: number;
  now_ms: number;
};

export const ms = (column: string) =>
  sql.raw(`(extract(epoch from ${column}) * 1000)::float8 as ${column.split(".").pop()}_ms`);

export const nullableNumber = (value: number | null | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);

/** Column list shared by every statement that returns a session row. */
export const SESSION_COLUMNS = sql.join(
  [
    sql.raw(`s.session_id, s.account_id, s.workspace_id, s.workflow_id, s.task_queue, s.backend,
      s.epoch::float8 as epoch, s.run_id, s.lease_owner,
      (s.lease_owner is not null and s.lease_expires_at > now()) as lease_live,
      s.wake_seq::float8 as wake_seq, s.interruption_seq::float8 as interruption_seq,
      s.approval_seq::float8 as approval_seq, s.capacity_seq::float8 as capacity_seq,
      s.proof_seq::float8 as proof_seq, s.pending_quiescence_proofs,
      (s.handover_requested_at is not null) as handover_requested,
      s.dispatch_settled_seq::float8 as dispatch_settled_seq,
      (extract(epoch from now()) * 1000)::float8 as now_ms`),
    ms("s.next_wake_at"),
    ms("s.hold_until"),
    ms("s.temporal_seen_at"),
    ms("s.last_signal_at"),
    ms("s.updated_at"),
  ],
  sql`, `,
);

export function sessionRow(row: SessionSqlRow): OrchestratorSessionRow {
  const proofs = Array.isArray(row.pending_quiescence_proofs)
    ? (row.pending_quiescence_proofs as Array<OrchestratorQuiescenceProof & { key?: string }>)
    : [];
  return {
    sessionId: row.session_id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    workflowId: row.workflow_id,
    taskQueue: row.task_queue,
    backend: row.backend,
    epoch: Number(row.epoch),
    runId: row.run_id,
    leaseOwner: row.lease_owner,
    leaseLive: row.lease_live === true,
    counters: {
      wake: Number(row.wake_seq),
      interruption: Number(row.interruption_seq),
      approval: Number(row.approval_seq),
      capacity: Number(row.capacity_seq),
      proof: Number(row.proof_seq),
    },
    pendingQuiescenceProofs: proofs.map(({ key: _key, ...proof }) => proof),
    nextWakeAtMs: nullableNumber(row.next_wake_at_ms),
    holdUntilMs: nullableNumber(row.hold_until_ms),
    handoverRequested: row.handover_requested === true,
    temporalSeenAtMs: nullableNumber(row.temporal_seen_at_ms),
    lastSignalAtMs: nullableNumber(row.last_signal_at_ms),
    dispatchSettledSeq: Number(row.dispatch_settled_seq),
    updatedAtMs: Number(row.updated_at_ms),
    nowMs: Number(row.now_ms),
  };
}

export function orchestratorQuiescenceProofKey(proof: OrchestratorQuiescenceProof): string {
  return `${proof.attemptId}:${proof.workflowRunId}:${proof.activityId}`;
}

export type OrchestratorSessionIdentity = {
  sessionId: string;
  accountId: string;
  workspaceId: string;
  workflowId: string;
  /** Control queue (the Temporal base task queue name). */
  taskQueue: string;
};

export function sameOrchestratorCounters(
  a: OrchestratorSessionCounters,
  b: OrchestratorSessionCounters,
): boolean {
  return (
    a.wake === b.wake &&
    a.interruption === b.interruption &&
    a.approval === b.approval &&
    a.capacity === b.capacity &&
    a.proof === b.proof
  );
}

export async function readOrchestratorSession(
  db: Database,
  sessionId: string,
): Promise<OrchestratorSessionRow | null> {
  const [row] = await rawRows<SessionSqlRow>(
    db,
    sql`select ${SESSION_COLUMNS} from orchestrator_sessions s where s.session_id = ${sessionId}::uuid`,
  );
  return row ? sessionRow(row) : null;
}

export async function readOrchestratorSessionByWorkflowId(
  db: Database,
  workflowId: string,
): Promise<OrchestratorSessionRow | null> {
  const [row] = await rawRows<SessionSqlRow>(
    db,
    sql`select ${SESSION_COLUMNS} from orchestrator_sessions s where s.workflow_id = ${workflowId}
      order by s.updated_at desc limit 1`,
  );
  return row ? sessionRow(row) : null;
}

/**
 * Whether a turn this session dispatched still awaits its loop, or still runs
 * after its loop stopped observing it (TRY_CANCEL). Either keeps the session
 * on the Postgres engine.
 */
export async function orchestratorSessionHasUnprocessedDispatch(
  db: Database,
  sessionId: string,
): Promise<boolean> {
  const rows = await rawRows<{ id: string }>(
    db,
    sql`select id from orchestrator_turn_dispatches
      where session_id = ${sessionId}::uuid
        and (outcome_processed_at is null or state in ('queued', 'running')) limit 1`,
  );
  return rows.length > 0;
}

/** Sessions owned by one engine that were asked to hand over, in session id order. */
export async function listOrchestratorHandovers(
  db: Database,
  input: {
    backend: OrchestratorBackend;
    taskQueue: string;
    limit: number;
    afterSessionId?: string;
  },
): Promise<OrchestratorSessionRow[]> {
  const rows = await rawRows<SessionSqlRow>(
    db,
    sql`select ${SESSION_COLUMNS} from orchestrator_sessions s
      where s.handover_requested_at is not null and s.backend = ${input.backend}
        and s.task_queue = ${input.taskQueue}
        and s.session_id > ${input.afterSessionId ?? "00000000-0000-0000-0000-000000000000"}::uuid
      order by s.session_id limit ${input.limit}`,
  );
  return rows.map(sessionRow);
}

/** Postgres-owned sessions, oldest first (the rollback migration sweep). */
export async function listPostgresOwnedOrchestratorSessions(
  db: Database,
  input: {
    taskQueue: string;
    limit: number;
    afterSessionId?: string;
    /** Workspaces to leave on Postgres (per-workspace selection, §3.1). */
    excludeWorkspaceIds?: readonly string[];
  },
): Promise<OrchestratorSessionRow[]> {
  const excluded = input.excludeWorkspaceIds ?? [];
  const rows = await rawRows<SessionSqlRow>(
    db,
    sql`select ${SESSION_COLUMNS} from orchestrator_sessions s
      where s.backend = 'postgres' and s.task_queue = ${input.taskQueue}
        and s.session_id > ${input.afterSessionId ?? "00000000-0000-0000-0000-000000000000"}::uuid
        ${
          excluded.length > 0
            ? sql`and not (s.workspace_id = any(string_to_array(${excluded.join(",")}, ',')::uuid[]))`
            : sql``
        }
      order by s.session_id limit ${input.limit}`,
  );
  return rows.map(sessionRow);
}
