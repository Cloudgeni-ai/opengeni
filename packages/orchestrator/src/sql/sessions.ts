import { sql, type SQL } from "drizzle-orm";
import { nestedPostgresSqlState, ORCHESTRATOR_JOBS_SCHEMA_SQL, type Database } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { sendOrchestratorHint } from "../wake/hints";

/**
 * SQL for the Postgres-native orchestrator (docs/postgres-orchestrator.md
 * §2.1, §2.2, §3; migration 2013). Only processes that run the Postgres
 * engine call these; with the default OPENGENI_ORCHESTRATOR=temporal nothing
 * here runs.
 *
 * Every statement is a single autocommit statement. None of them calls
 * NOTIFY: a notifying commit takes a database-wide lock, so state changes
 * commit first and their wake-up hints follow from the per-process hint
 * sender (wake/hints.ts), with the polls as the correctness path.
 * Timestamps come back as epoch milliseconds read from the
 * database clock, and counters as numbers, so callers never compare against
 * their own clock or parse bigint strings.
 */

export const ORCHESTRATOR_WAKE_CHANNEL = "opengeni_orchestrator_wake";
export const ORCHESTRATOR_DISPATCH_CHANNEL = "opengeni_orchestrator_dispatch";
export const ORCHESTRATOR_CANCEL_CHANNEL = "opengeni_orchestrator_cancel";
/** The workflow-wake outbox has committed revisions to deliver. */
export const ORCHESTRATOR_WAKE_OUTBOX_CHANNEL = "opengeni_orchestrator_wake_outbox";
/** A pg-boss job is due on the queue in `taskQueue` (a start from a process without that lane). */
export const ORCHESTRATOR_JOB_CHANNEL = "opengeni_orchestrator_job";
/**
 * The key in a pg-boss job's output holding when a worker without the job's
 * step first put it back (OrchestratorJobs.postpone). Here, not in the
 * pg-boss module, so the stuck-work checker can read it without loading
 * pg-boss.
 */
export const ORCHESTRATOR_JOB_PUT_BACK_SINCE = "putBackSince";

/** When a waiting job was first put back by a worker without its step, from its output. */
export function orchestratorJobPutBackSince(output: unknown): Date | undefined {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const value = (output as Record<string, unknown>)[ORCHESTRATOR_JOB_PUT_BACK_SINCE];
  if (typeof value !== "string") return undefined;
  const since = new Date(value);
  return Number.isNaN(since.getTime()) ? undefined : since;
}
export const ORCHESTRATOR_CHANNELS = [
  ORCHESTRATOR_WAKE_CHANNEL,
  ORCHESTRATOR_DISPATCH_CHANNEL,
  ORCHESTRATOR_CANCEL_CHANNEL,
  ORCHESTRATOR_WAKE_OUTBOX_CHANNEL,
  ORCHESTRATOR_JOB_CHANNEL,
] as const;
export type OrchestratorChannel = (typeof ORCHESTRATOR_CHANNELS)[number];

export type OrchestratorBackend = "temporal" | "postgres";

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

type SessionSqlRow = {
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

const ms = (column: string) =>
  sql.raw(`(extract(epoch from ${column}) * 1000)::float8 as ${column.split(".").pop()}_ms`);

const nullableNumber = (value: number | null | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);

/** Column list shared by every statement that returns a session row. */
const SESSION_COLUMNS = sql.join(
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

function sessionRow(row: SessionSqlRow): OrchestratorSessionRow {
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

function orchestratorQuiescenceProofKey(proof: OrchestratorQuiescenceProof): string {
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

/**
 * Deliver a signal to a Postgres-owned session loop: bump its counter (or
 * append the quiescence proof), make the row due and NOTIFY. With `start`
 * a missing row is created owned by Postgres (signal-with-start). A row owned
 * by Temporal is left unchanged and the result says so, so the caller routes
 * the signal there instead. Without `start` only an open loop (leased, or
 * waiting on a timer) receives it, as a Temporal signal fails on a closed
 * workflow.
 */
export async function signalOrchestratorSession(
  db: Database,
  input: OrchestratorSessionIdentity & {
    kind: OrchestratorSessionSignalKind;
    proof?: OrchestratorQuiescenceProof;
    start: boolean;
  },
): Promise<
  { delivered: true; epoch: number } | { delivered: false; backend: OrchestratorBackend | null }
> {
  const column = {
    userMessage: "wake_seq",
    queueChanged: "wake_seq",
    approvalDecision: "approval_seq",
    sessionControl: "interruption_seq",
    codexCapacityChanged: "capacity_seq",
    sessionAttemptQuiesced: "proof_seq",
  }[input.kind];
  if (input.kind === "sessionAttemptQuiesced" && !input.proof) {
    throw new Error("sessionAttemptQuiesced requires a proof");
  }
  const proofEntry = input.proof
    ? JSON.stringify([{ ...input.proof, key: orchestratorQuiescenceProofKey(input.proof) }])
    : "[]";
  const proofKey = input.proof ? orchestratorQuiescenceProofKey(input.proof) : "";
  // A new message or Pause/Steer ends a recorded post-turn hold, as it ends
  // the in-memory hold of a live loop.
  const clearsHold = column === "wake_seq" || column === "interruption_seq";
  const counter = sql.raw(column);
  const assignments = sql.join(
    [
      input.kind === "sessionAttemptQuiesced"
        ? sql`pending_quiescence_proofs = case
            when orchestrator_sessions.pending_quiescence_proofs @> ${JSON.stringify([{ key: proofKey }])}::jsonb
              then orchestrator_sessions.pending_quiescence_proofs
            else orchestrator_sessions.pending_quiescence_proofs || ${proofEntry}::jsonb end,
          proof_seq = orchestrator_sessions.proof_seq + case
            when orchestrator_sessions.pending_quiescence_proofs @> ${JSON.stringify([{ key: proofKey }])}::jsonb
              then 0 else 1 end`
        : sql`${counter} = orchestrator_sessions.${counter} + 1`,
      sql`next_wake_at = now()`,
      sql`last_signal_at = now()`,
      clearsHold ? sql`hold_until = null` : sql`hold_until = orchestrator_sessions.hold_until`,
      sql`updated_at = now()`,
    ],
    sql`, `,
  );
  type SignalSqlRow = {
    epoch: number;
    backend: OrchestratorBackend;
    session_id: string;
    task_queue: string;
    leased: boolean;
  };
  const rows = input.start
    ? await rawRows<SignalSqlRow>(
        db,
        sql`with up as (
          insert into orchestrator_sessions as orchestrator_sessions (
            session_id, account_id, workspace_id, workflow_id, task_queue, backend,
            ${counter}, pending_quiescence_proofs, next_wake_at, last_signal_at)
          values (${input.sessionId}::uuid, ${input.accountId}::uuid, ${input.workspaceId}::uuid,
            ${input.workflowId}, ${input.taskQueue}, 'postgres', 1, ${proofEntry}::jsonb, now(), now())
          on conflict (session_id) do update set ${assignments}
            where orchestrator_sessions.backend = 'postgres'
          returning session_id, epoch, backend, task_queue, lease_owner)
        select up.epoch::float8 as epoch, up.backend, up.session_id, up.task_queue,
          up.lease_owner is not null as leased
        from up`,
      )
    : await rawRows<SignalSqlRow>(
        db,
        sql`with up as (
          update orchestrator_sessions set ${assignments}
          where session_id = ${input.sessionId}::uuid and backend = 'postgres'
            and (lease_owner is not null or next_wake_at is not null)
          returning session_id, epoch, backend, task_queue, lease_owner)
        select up.epoch::float8 as epoch, up.backend, up.session_id, up.task_queue,
          up.lease_owner is not null as leased
        from up`,
      );
  const [row] = rows;
  if (row) {
    hintSessionWake(db, {
      sessionId: row.session_id,
      taskQueue: row.task_queue,
      leased: row.leased === true,
    });
    return { delivered: true, epoch: Number(row.epoch) };
  }
  const existing = await readOrchestratorSession(db, input.sessionId);
  return { delivered: false, backend: existing?.backend ?? null };
}

/**
 * Claim due Postgres-owned sessions of one control queue: lease free or
 * expired and `next_wake_at` reached. Each claim bumps the fencing epoch and
 * starts a new `pg:` run id. `next_wake_at` stays set, so a loop whose
 * process dies is claimable again once its lease expires.
 *
 * Free rows come from the due index, which holds no leased row, so a claim
 * costs the due rows it takes rather than every live loop of the queue.
 * Expired leases are read from the leased index, which covers every live
 * loop, so only `takeoverExpired` claims read it (the coordinator's poll).
 */
export async function claimDueOrchestratorSessions(
  db: Database,
  input: ClaimDueOrchestratorSessionsInput,
): Promise<Array<OrchestratorSessionRow & { takeover: boolean }>> {
  return (await claimDueOrchestratorSessionsAndNext(db, input)).rows;
}

type ClaimDueOrchestratorSessionsInput = {
  taskQueue: string;
  owner: string;
  leaseMs: number;
  limit: number;
  /**
   * Also take over rows whose lease expired. The caller asks only after its
   * own database connectivity was healthy for a full lease, so an owner that
   * merely lost the database for a while gets a full lease to renew first.
   */
  takeoverExpired?: boolean;
  /** Also report the earliest unleased wake-up due within this many ms (0: none). */
  lookaheadMs?: number;
};

/**
 * claimDueOrchestratorSessions, plus in the same statement how soon (ms from
 * the database's now) the earliest unleased row of the queue falls due within
 * `lookaheadMs`, read from the due index: a parked durable timer the caller
 * arms locally so it does not wait for the next claim poll.
 */
export async function claimDueOrchestratorSessionsAndNext(
  db: Database,
  input: ClaimDueOrchestratorSessionsInput,
): Promise<{
  rows: Array<OrchestratorSessionRow & { takeover: boolean }>;
  nextDueInMs: number | null;
}> {
  if (input.limit <= 0) return { rows: [], nextDueInMs: null };
  // Unleased due rows come from the due index, which holds no leased row, so
  // a poll never walks the sessions other loops are running. Expired leases
  // come from the leased index (keyed on the queue only, so renewals stay HOT)
  // on the slower takeover cadence.
  const expired = input.takeoverExpired
    ? sql`select session_id, lease_expires_at as due_at from orchestrator_sessions
        where backend = 'postgres' and task_queue = ${input.taskQueue}
          and lease_owner is not null and lease_expires_at < now()
        order by lease_expires_at
        limit ${input.limit}
        for update skip locked`
    : sql`select session_id, now() as due_at from orchestrator_sessions where false`;
  // FOR UPDATE is not allowed in a UNION branch, so each path locks in its own CTE.
  const rows = await rawRows<SessionSqlRow & { takeover: boolean; next_due_in_ms: number | null }>(
    db,
    sql`with unleased as (
      select session_id, next_wake_at as due_at from orchestrator_sessions
        where backend = 'postgres' and task_queue = ${input.taskQueue}
          and lease_owner is null and next_wake_at is not null and next_wake_at <= now()
        order by next_wake_at
        limit ${input.limit}
        for update skip locked),
    expired as (${expired}),
    candidates as (
      select session_id, due_at, false as takeover from unleased
      union all select session_id, due_at, true as takeover from expired),
    due as (select session_id, takeover from candidates order by due_at limit ${input.limit}),
    claimed as (
      update orchestrator_sessions s set
        epoch = s.epoch + 1,
        lease_owner = ${input.owner},
        lease_expires_at = now() + ${input.leaseMs} * interval '1 millisecond',
        run_id = 'pg:' || gen_random_uuid()::text,
        updated_at = now()
      from due where s.session_id = due.session_id
      returning ${SESSION_COLUMNS}, due.takeover),
    next_due as (
      select (extract(epoch from min(next_wake_at) - now()) * 1000)::float8 as next_due_in_ms
      from orchestrator_sessions
      where backend = 'postgres' and task_queue = ${input.taskQueue}
        and lease_owner is null and next_wake_at > now()
        and next_wake_at <= now() + ${input.lookaheadMs ?? 0} * interval '1 millisecond')
    select claimed.*, next_due.next_due_in_ms from next_due left join claimed on true`,
  );
  return {
    rows: rows
      .filter((row) => row.session_id !== null)
      .map((row) => ({ ...sessionRow(row), takeover: row.takeover === true })),
    nextDueInMs: rows[0]?.next_due_in_ms ?? null,
  };
}

/**
 * Renew the leases one control process holds, in one statement, returning the
 * rows still held with their current counters (the safety net for a lost
 * NOTIFY). It never waits on row locks: a row another transaction holds (a
 * signal bumping its counters, the loop's own park, a takeover in flight) is
 * skipped and reported `busy` instead of blocking the whole batch behind it
 * (and holding the batch's locks meanwhile). A busy row was not renewed: its
 * database lease and the loop's local deadline both stay where they were, so
 * the loop retries soon and stops at its old deadline if it never gets
 * through. Rows neither renewed nor busy are no longer held (lost).
 */
export async function renewOrchestratorSessionLeases(
  db: Database,
  input: { owner: string; leaseMs: number; sessions: Array<{ sessionId: string; epoch: number }> },
): Promise<{ renewed: OrchestratorSessionRow[]; busy: string[] }> {
  if (input.sessions.length === 0) return { renewed: [], busy: [] };
  const held = JSON.stringify(
    input.sessions.map((s) => ({ session_id: s.sessionId, epoch: s.epoch })),
  );
  const rows = await rawRows<SessionSqlRow & { busy: boolean }>(
    db,
    sql`with held as (
      select * from jsonb_to_recordset(${held}::jsonb) as h(session_id uuid, epoch bigint)),
    lockable as (
      select s.session_id from orchestrator_sessions s join held on held.session_id = s.session_id
      where s.epoch = held.epoch and s.lease_owner = ${input.owner} and s.backend = 'postgres'
      for update of s skip locked),
    up as (
      update orchestrator_sessions s set
        lease_expires_at = now() + ${input.leaseMs} * interval '1 millisecond'
      from lockable where s.session_id = lockable.session_id
      returning ${SESSION_COLUMNS})
    select up.*, false as busy from up
    union all
    select ${SESSION_COLUMNS}, true as busy
    from orchestrator_sessions s join held on held.session_id = s.session_id
    where s.epoch = held.epoch and s.lease_owner = ${input.owner} and s.backend = 'postgres'
      and s.session_id not in (select session_id from lockable)`,
  );
  return {
    renewed: rows.filter((row) => row.busy !== true).map(sessionRow),
    busy: rows.filter((row) => row.busy === true).map((row) => row.session_id),
  };
}

/**
 * Release a held lease if nothing changed since the loop last read its
 * counters: park until `nextWakeAtMs` (a durable timer) or close with no
 * timer (`null`). A signal that landed meanwhile makes this return false and
 * the loop keeps running, as a Temporal workflow would see the signal before
 * it completes.
 */
export async function releaseOrchestratorSession(
  db: Database,
  input: {
    sessionId: string;
    epoch: number;
    owner: string;
    counters: OrchestratorSessionCounters;
    /**
     * The durable timer: a deadline, `Infinity` for a loop parked until its
     * next signal ('infinity', never due by time), or null once the loop closed.
     */
    nextWakeAtMs: number | null;
    holdUntilMs?: number | null;
    /** Remove the row (the session was deleted). */
    remove?: boolean;
    /**
     * Park while this turn runs: refused once the turn settled (its row is
     * no longer queued or running) or settled concurrently (the session's
     * settled counter moved), so the settle wake is never overwritten.
     */
    whileTurnRuns?: { dispatchId: string; settledSeq: number };
  },
): Promise<boolean> {
  const turn = input.whileTurnRuns
    ? sql`and dispatch_settled_seq = ${input.whileTurnRuns.settledSeq}
      and exists (select 1 from orchestrator_turn_dispatches d
        where d.id = ${input.whileTurnRuns.dispatchId}::uuid and d.session_id = ${input.sessionId}::uuid
          and d.state in ('queued', 'running'))`
    : sql``;
  const match = sql`session_id = ${input.sessionId}::uuid and epoch = ${input.epoch}
    and lease_owner = ${input.owner} and backend = 'postgres'
    and wake_seq = ${input.counters.wake} and interruption_seq = ${input.counters.interruption}
    and approval_seq = ${input.counters.approval} and capacity_seq = ${input.counters.capacity}
    and proof_seq = ${input.counters.proof} ${turn}`;
  const nextWake =
    input.nextWakeAtMs === null
      ? sql`null`
      : input.nextWakeAtMs === Number.POSITIVE_INFINITY
        ? sql`'infinity'::timestamptz`
        : sql`to_timestamp(${input.nextWakeAtMs}::float8 / 1000)`;
  const holdUntil =
    input.holdUntilMs === undefined || input.holdUntilMs === null
      ? sql`null`
      : sql`to_timestamp(${input.holdUntilMs}::float8 / 1000)`;
  const rows = input.remove
    ? await rawRows<{ session_id: string }>(
        db,
        sql`delete from orchestrator_sessions where ${match}
          and jsonb_array_length(pending_quiescence_proofs) = 0
          and not exists (select 1 from orchestrator_turn_dispatches d
            where d.session_id = ${input.sessionId}::uuid and d.outcome_processed_at is null)
          returning session_id`,
      )
    : await rawRows<{ session_id: string }>(
        db,
        sql`update orchestrator_sessions set lease_owner = null, lease_expires_at = null,
          next_wake_at = ${nextWake}, hold_until = ${holdUntil}, updated_at = now()
          where ${match} returning session_id`,
      );
  return rows.length > 0;
}

/**
 * Give a held lease back without deciding anything (graceful shutdown or a
 * loop that failed): the row stays due so another control worker claims it
 * at once.
 */
export async function abandonOrchestratorSessionLease(
  db: Database,
  input: { sessionId: string; epoch: number; owner: string; delayMs?: number },
): Promise<boolean> {
  const due =
    input.delayMs && input.delayMs > 0
      ? sql`now() + ${input.delayMs} * interval '1 millisecond'`
      : sql`least(coalesce(next_wake_at, now()), now())`;
  const rows = await rawRows<{ session_id: string; task_queue: string }>(
    db,
    sql`with up as (
      update orchestrator_sessions set lease_owner = null, lease_expires_at = null,
        next_wake_at = ${due}, updated_at = now()
      where session_id = ${input.sessionId}::uuid and epoch = ${input.epoch}
        and lease_owner = ${input.owner}
      returning session_id, task_queue)
    select up.session_id, up.task_queue from up`,
  );
  for (const row of rows) {
    if (!input.delayMs || input.delayMs <= 0) {
      hintSessionWake(db, { sessionId: row.session_id, taskQueue: row.task_queue, leased: false });
    }
  }
  return rows.length > 0;
}

/** Drop a persisted quiescence proof from the row once its receipt committed. */
export async function removeOrchestratorQuiescenceProof(
  db: Database,
  input: { sessionId: string; key: string },
): Promise<void> {
  await rawRows(
    db,
    sql`update orchestrator_sessions set pending_quiescence_proofs = coalesce((
        select jsonb_agg(e) from jsonb_array_elements(pending_quiescence_proofs) e
        where e->>'key' is distinct from ${input.key}), '[]'::jsonb),
      updated_at = now()
    where session_id = ${input.sessionId}::uuid
    returning session_id`,
  );
}

/** The loop's own ownership fence: still the claimed epoch, owner and engine. */
export async function orchestratorSessionFenceHolds(
  db: Database,
  input: { sessionId: string; epoch: number; owner: string },
): Promise<{ holds: boolean; handoverRequested: boolean }> {
  const [row] = await rawRows<{ holds: boolean; handover_requested: boolean }>(
    db,
    sql`select (epoch = ${input.epoch} and lease_owner = ${input.owner} and backend = 'postgres') as holds,
      (handover_requested_at is not null) as handover_requested
    from orchestrator_sessions where session_id = ${input.sessionId}::uuid`,
  );
  return { holds: row?.holds === true, handoverRequested: row?.handover_requested === true };
}

// ---------------------------------------------------------------------------
// Turn dispatch (§2.2)

export type OrchestratorDispatchState =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "lost";

export type OrchestratorTurnDispatchRow = {
  id: string;
  attemptId: string;
  sessionId: string;
  accountId: string;
  workspaceId: string;
  workflowId: string;
  workflowRunId: string;
  coordinatorEpoch: number;
  taskQueue: string;
  state: OrchestratorDispatchState;
  input: unknown;
  result: unknown;
  failure: unknown;
  workerLeaseOwner: string | null;
  heartbeatDetails: unknown;
  cancelRequested: boolean;
  outcomeProcessed: boolean;
  queuedAtMs: number;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  cancelRequestedAtMs: number | null;
  nowMs: number;
};

type DispatchSqlRow = {
  id: string;
  attempt_id: string;
  session_id: string;
  account_id: string;
  workspace_id: string;
  workflow_id: string;
  workflow_run_id: string;
  coordinator_epoch: number;
  task_queue: string;
  state: OrchestratorDispatchState;
  input: unknown;
  result: unknown;
  failure: unknown;
  worker_lease_owner: string | null;
  heartbeat_details: unknown;
  cancel_requested: boolean;
  outcome_processed: boolean;
  queued_at_ms: number;
  started_at_ms: number | null;
  finished_at_ms: number | null;
  cancel_requested_at_ms: number | null;
  now_ms: number;
};

const DISPATCH_COLUMNS = sql.join(
  [
    sql.raw(`d.id, d.attempt_id, d.session_id, d.account_id, d.workspace_id, d.workflow_id,
      d.workflow_run_id, d.coordinator_epoch::float8 as coordinator_epoch, d.task_queue, d.state,
      d.input, d.result, d.failure, d.worker_lease_owner, d.heartbeat_details,
      (d.cancel_requested_at is not null) as cancel_requested,
      (d.outcome_processed_at is not null) as outcome_processed,
      (extract(epoch from now()) * 1000)::float8 as now_ms`),
    ms("d.queued_at"),
    ms("d.started_at"),
    ms("d.finished_at"),
    ms("d.cancel_requested_at"),
  ],
  sql`, `,
);

function dispatchRow(row: DispatchSqlRow): OrchestratorTurnDispatchRow {
  return {
    id: row.id,
    attemptId: row.attempt_id,
    sessionId: row.session_id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    workflowId: row.workflow_id,
    workflowRunId: row.workflow_run_id,
    coordinatorEpoch: Number(row.coordinator_epoch),
    taskQueue: row.task_queue,
    state: row.state,
    input: row.input,
    result: row.result,
    failure: row.failure,
    workerLeaseOwner: row.worker_lease_owner,
    heartbeatDetails: row.heartbeat_details,
    cancelRequested: row.cancel_requested === true,
    outcomeProcessed: row.outcome_processed === true,
    queuedAtMs: Number(row.queued_at_ms),
    startedAtMs: nullableNumber(row.started_at_ms),
    finishedAtMs: nullableNumber(row.finished_at_ms),
    cancelRequestedAtMs: nullableNumber(row.cancel_requested_at_ms),
    nowMs: Number(row.now_ms),
  };
}

/**
 * A turn settled: bump the session's settled counter and, when no loop holds
 * the session (it parked while the turn ran), make it due and wake a
 * coordinator, which re-attaches and processes the outcome.
 */
const settleWake = (alias: string) =>
  sql.raw(`settled as (
      update orchestrator_sessions s set dispatch_settled_seq = s.dispatch_settled_seq + 1,
        next_wake_at = case when s.lease_owner is null then now() else s.next_wake_at end
      where s.session_id in (select session_id from ${alias}) and s.backend = 'postgres'
      returning s.session_id, s.task_queue, s.lease_owner)`);

/** Wake hint: the owning loop re-reads; other coordinators claim unless it is leased. */
function hintSessionWake(
  db: Database,
  input: { sessionId: string; taskQueue: string; leased: boolean },
): void {
  sendOrchestratorHint(db, ORCHESTRATOR_WAKE_CHANNEL, {
    sessionId: input.sessionId,
    taskQueue: input.taskQueue,
    leased: input.leased,
  });
}

/** Dispatch hint: queued turns for turn workers, outcomes for the watching loop. */
function hintDispatch(
  db: Database,
  input: { id: string; session_id: string; task_queue: string; state: string },
): void {
  sendOrchestratorHint(db, ORCHESTRATOR_DISPATCH_CHANNEL, {
    id: input.id,
    sessionId: input.session_id,
    taskQueue: input.task_queue,
    state: input.state,
  });
}

/**
 * Queue one turn for the turn workers. Fenced by the session lease: a loop
 * whose epoch or lease is stale inserts nothing and gets false.
 */
export async function insertOrchestratorTurnDispatch(
  db: Database,
  input: {
    id: string;
    attemptId: string;
    sessionId: string;
    workflowRunId: string;
    epoch: number;
    owner: string;
    /** The coordinator's lease length; dispatching renews the lease. */
    leaseMs: number;
    /** Turn queue (`<base>-turns`). */
    taskQueue: string;
    input: unknown;
  },
): Promise<boolean> {
  // The insert writes the session row (renewing its lease) in the same
  // statement. A concurrent rollback flip, which needs an expired lease and
  // no open dispatch, then either commits first (the epoch moved, nothing is
  // inserted) or re-reads the renewed lease after this commits and fails, so
  // the two can never both succeed.
  const rows = await rawRows<{ id: string; session_id: string; task_queue: string; state: string }>(
    db,
    sql`with s as (
      update orchestrator_sessions set
        lease_expires_at = greatest(lease_expires_at, now() + ${input.leaseMs} * interval '1 millisecond')
      where session_id = ${input.sessionId}::uuid and epoch = ${input.epoch}
        and lease_owner = ${input.owner} and backend = 'postgres'
      returning session_id, account_id, workspace_id, workflow_id, epoch),
    ins as (
      insert into orchestrator_turn_dispatches (id, attempt_id, session_id, account_id, workspace_id,
        workflow_id, workflow_run_id, coordinator_epoch, task_queue, input)
      select ${input.id}::uuid, ${input.attemptId}::uuid, s.session_id, s.account_id, s.workspace_id,
        s.workflow_id, ${input.workflowRunId}, s.epoch, ${input.taskQueue}, ${JSON.stringify(input.input)}::jsonb
      from s
      returning id, session_id, task_queue, state)
    select ins.id, ins.session_id, ins.task_queue, ins.state from ins`,
  );
  for (const row of rows) hintDispatch(db, row);
  return rows.length > 0;
}

export async function readOrchestratorTurnDispatch(
  db: Database,
  id: string,
): Promise<OrchestratorTurnDispatchRow | null> {
  const [row] = await rawRows<DispatchSqlRow>(
    db,
    sql`select ${DISPATCH_COLUMNS} from orchestrator_turn_dispatches d where d.id = ${id}::uuid`,
  );
  return row ? dispatchRow(row) : null;
}

/** Several dispatches at once (the session loops' outcome poll). */
export async function readOrchestratorTurnDispatches(
  db: Database,
  ids: readonly string[],
): Promise<OrchestratorTurnDispatchRow[]> {
  if (ids.length === 0) return [];
  const rows = await rawRows<DispatchSqlRow>(
    db,
    // `= any(array(...))`: a primary-key lookup per id. An `in (select ...)`
    // over the jsonb elements is planned as a hash join that reads the whole
    // table (about 600 blocks per poll at a few thousand rows).
    sql`select ${DISPATCH_COLUMNS} from orchestrator_turn_dispatches d
      where d.id = any(array(select value::uuid from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))`,
  );
  return rows.map(dispatchRow);
}

/** A session's dispatch whose outcome no loop has processed (at most one). */
export async function findUnprocessedOrchestratorTurnDispatch(
  db: Database,
  sessionId: string,
): Promise<OrchestratorTurnDispatchRow | null> {
  const [row] = await rawRows<DispatchSqlRow>(
    db,
    sql`select ${DISPATCH_COLUMNS} from orchestrator_turn_dispatches d
      where d.session_id = ${sessionId}::uuid and d.outcome_processed_at is null
      order by d.queued_at desc limit 1`,
  );
  return row ? dispatchRow(row) : null;
}

export async function markOrchestratorTurnDispatchProcessed(
  db: Database,
  input: { id: string; sessionId: string },
  /** The loop's claim: refused (false) once another claim or a flip moved the epoch. */
  fence?: { epoch: number; owner: string },
): Promise<boolean> {
  const fenced = fence
    ? sql`and exists (select 1 from orchestrator_sessions s
        where s.session_id = d.session_id and s.epoch = ${fence.epoch}
          and s.lease_owner = ${fence.owner} and s.backend = 'postgres')`
    : sql``;
  // The session id lets every plan use the unprocessed index's key instead
  // of filtering every unprocessed dispatch. The outer select sees the
  // snapshot before the update, so `already` means a loop processed the
  // outcome earlier (a retry of this same call).
  const [row] = await rawRows<{ updated: boolean; already: boolean }>(
    db,
    sql`with up as (
      update orchestrator_turn_dispatches d set outcome_processed_at = now(), updated_at = now()
      where d.id = ${input.id}::uuid and d.session_id = ${input.sessionId}::uuid
        and d.outcome_processed_at is null ${fenced}
      returning d.id)
    select exists (select 1 from up) as updated,
      exists (select 1 from orchestrator_turn_dispatches d
        where d.id = ${input.id}::uuid and d.outcome_processed_at is not null ${fenced}) as already`,
  );
  if (!fence) return true;
  return row?.updated === true || row?.already === true;
}

/**
 * Take the oldest queued turn of a turn queue and start it under this
 * worker's lease.
 */
export async function pickupOrchestratorTurnDispatch(
  db: Database,
  input: { taskQueue: string; owner: string; leaseMs: number },
): Promise<OrchestratorTurnDispatchRow | null> {
  const [row] = await pickupOrchestratorTurnDispatches(db, { ...input, limit: 1 });
  return row ?? null;
}

/**
 * Take up to `limit` queued turns of one queue, oldest first, in one
 * statement (a worker passes its free slots). Rows locked by another
 * worker's pickup are skipped.
 */
export async function pickupOrchestratorTurnDispatches(
  db: Database,
  input: { taskQueue: string; owner: string; leaseMs: number; limit: number },
): Promise<OrchestratorTurnDispatchRow[]> {
  if (input.limit <= 0) return [];
  const rows = await rawRows<DispatchSqlRow>(
    db,
    sql`with next as (
      select id from orchestrator_turn_dispatches
      where state = 'queued' and task_queue = ${input.taskQueue}
      order by queued_at limit ${input.limit}
      for update skip locked)
    update orchestrator_turn_dispatches d set state = 'running', worker_lease_owner = ${input.owner},
      worker_lease_expires_at = now() + ${input.leaseMs} * interval '1 millisecond',
      started_at = now(), heartbeat_at = now(), updated_at = now()
    from next where d.id = next.id
    returning ${DISPATCH_COLUMNS}`,
  );
  return rows.map(dispatchRow).sort((a, b) => a.queuedAtMs - b.queuedAtMs);
}

/** Only for the just-returned pickup batch, before any activity was invoked.
 * A concurrent TRY_CANCEL has already abandoned its outcome; never requeue it. */
export async function releaseUnstartedDispatches(
  db: Database,
  owner: string,
  ids: string[],
): Promise<void> {
  if (!ids.length) return;
  const released = await rawRows<{
    id: string;
    session_id: string;
    task_queue: string;
    state: string;
  }>(
    db,
    sql`
    update orchestrator_turn_dispatches set
      state = case when cancel_requested_at is null then 'queued' else 'cancelled' end,
      finished_at = case when cancel_requested_at is null then null else now() end,
      failure = case when cancel_requested_at is null then null else '{"kind":"cancelled","message":"Activity cancelled"}'::jsonb end,
      worker_lease_owner = null, worker_lease_expires_at = null, started_at = null,
      heartbeat_at = null, updated_at = now()
    where id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
      and state = 'running' and worker_lease_owner = ${owner}
    returning id, session_id, task_queue, state`,
  );
  for (const row of released) hintDispatch(db, row);
}

/**
 * Renew the leases of the turns one worker runs and persist their latest
 * heartbeat details. Returns the rows still held, each with whether
 * cancellation was requested; a missing row was declared lost.
 */
export async function renewOrchestratorTurnDispatchLeases(
  db: Database,
  input: {
    owner: string;
    leaseMs: number;
    dispatches: Array<{ id: string; heartbeatDetails?: unknown; heartbeat: boolean }>;
  },
): Promise<Array<{ id: string; cancelRequested: boolean }>> {
  if (input.dispatches.length === 0) return [];
  const held = JSON.stringify(
    input.dispatches.map((d) => ({
      id: d.id,
      details: d.heartbeatDetails === undefined ? null : d.heartbeatDetails,
      has_details: d.heartbeatDetails !== undefined,
      heartbeat: d.heartbeat,
    })),
  );
  const rows = await rawRows<{ id: string; cancel_requested: boolean }>(
    db,
    sql`update orchestrator_turn_dispatches d set
      worker_lease_expires_at = now() + ${input.leaseMs} * interval '1 millisecond',
      heartbeat_details = case when held.has_details then held.details else d.heartbeat_details end,
      heartbeat_at = case when held.heartbeat then now() else d.heartbeat_at end
    from jsonb_to_recordset(${held}::jsonb) as held(id uuid, details jsonb, has_details boolean, heartbeat boolean)
    where d.id = held.id and d.state = 'running' and d.worker_lease_owner = ${input.owner}
    returning d.id, (d.cancel_requested_at is not null) as cancel_requested`,
  );
  return rows.map((row) => ({ id: row.id, cancelRequested: row.cancel_requested === true }));
}

/**
 * Record a running turn's outcome. Only the lease owner of a running row can
 * settle it; anything else (the sweeper declared it lost) returns null.
 */
export async function completeOrchestratorTurnDispatch(
  db: Database,
  input: {
    id: string;
    /**
     * The dispatch's session. Every running row also sits in the unprocessed
     * index, which a plan may pick for this update while its statistics say
     * it is nearly empty: keyed by the session, that costs one index entry
     * instead of every unprocessed dispatch.
     */
    sessionId: string;
    owner: string;
    state: "completed" | "failed" | "cancelled" | "lost";
    result?: unknown;
    failure?: unknown;
  },
): Promise<{ cancelRequestedAtMs: number | null; finishedAtMs: number } | null> {
  const [row] = await rawRows<{
    cancel_requested_at_ms: number | null;
    finished_at_ms: number;
    id: string;
    session_id: string;
    task_queue: string;
    state: string;
    session_task_queue: string | null;
    session_unleased: boolean | null;
  }>(
    db,
    sql`with up as (
      update orchestrator_turn_dispatches set state = ${input.state},
        result = ${input.result === undefined ? null : JSON.stringify(input.result)}::jsonb,
        failure = ${input.failure === undefined ? null : JSON.stringify(input.failure)}::jsonb,
        worker_lease_owner = null, worker_lease_expires_at = null,
        finished_at = now(), updated_at = now()
      where id = ${input.id}::uuid and session_id = ${input.sessionId}::uuid
        and state = 'running' and worker_lease_owner = ${input.owner}
      returning id, session_id, task_queue, state, cancel_requested_at, finished_at),
    ${settleWake("up")}
    select (extract(epoch from up.cancel_requested_at) * 1000)::float8 as cancel_requested_at_ms,
      (extract(epoch from up.finished_at) * 1000)::float8 as finished_at_ms,
      up.id, up.session_id, up.task_queue, up.state,
      (select settled.task_queue from settled limit 1) as session_task_queue,
      (select settled.lease_owner is null from settled limit 1) as session_unleased
    from up`,
  );
  if (row) {
    hintDispatch(db, row);
    // A parked session (no loop holds it) was made due: wake a coordinator.
    if (row.session_unleased === true && row.session_task_queue) {
      hintSessionWake(db, {
        sessionId: row.session_id,
        taskQueue: row.session_task_queue,
        leased: false,
      });
    }
  }
  return row
    ? {
        cancelRequestedAtMs: nullableNumber(row.cancel_requested_at_ms),
        finishedAtMs: Number(row.finished_at_ms),
      }
    : null;
}

/**
 * TRY_CANCEL: the session loop stops observing the turn. A queued turn is
 * cancelled outright; a running one is asked to stop (NOTIFY plus the flag
 * its next lease renewal reads). The loop has abandoned the outcome, so it is
 * marked processed.
 */
export async function requestOrchestratorTurnCancel(
  db: Database,
  id: string,
  /** The loop's claim: refused (false) once another claim or a flip moved the epoch. */
  fence?: { epoch: number; owner: string },
): Promise<boolean> {
  const fenced = fence
    ? sql`and exists (select 1 from orchestrator_sessions s
        where s.session_id = orchestrator_turn_dispatches.session_id and s.epoch = ${fence.epoch}
          and s.lease_owner = ${fence.owner} and s.backend = 'postgres')`
    : sql``;
  const rows = await rawRows<{ id: string }>(
    db,
    sql`with up as (
      update orchestrator_turn_dispatches set
        cancel_requested_at = coalesce(cancel_requested_at, now()),
        outcome_processed_at = coalesce(outcome_processed_at, now()),
        state = case when state = 'queued' then 'cancelled' else state end,
        finished_at = case when state = 'queued' then now() else finished_at end,
        failure = case when state = 'queued'
          then '{"kind":"cancelled","message":"Activity cancelled"}'::jsonb else failure end,
        updated_at = now()
      where id = ${id}::uuid ${fenced}
      returning id)
    select up.id from up`,
  );
  for (const row of rows) sendOrchestratorHint(db, ORCHESTRATOR_CANCEL_CHANNEL, { id: row.id });
  return rows.length > 0;
}

/**
 * Housekeeping: running turns whose worker lease expired become `lost` (the
 * session loop turns that into the heartbeat-timeout failure), and processed
 * turns past the retention window are removed. The purge takes up to
 * `purgeLimit` rows per statement, oldest first through the processed index,
 * and repeats while a batch comes back full, up to `maxBatches` statements.
 * Processed rows keep their payloads until they are deleted: dropping them
 * earlier is a non-HOT update that writes more WAL than it frees.
 */
export async function sweepOrchestratorTurnDispatches(
  db: Database,
  input: {
    retentionMs: number;
    purgeLimit: number;
    /** Purge statements per call while batches come back full (default 1). */
    maxBatches?: number;
    /**
     * Declare expired running turns lost (default true). The caller passes
     * false until its own database connectivity was healthy for a full turn
     * lease, so runners that lost the database for a while renew first.
     */
    markLost?: boolean;
    /** The loss update commits independently of the subsequent retention purge. */
    onLost?: (count: number) => void;
  },
): Promise<{ lost: string[]; purged: number; backlogged: boolean }> {
  const lost =
    input.markLost === false
      ? []
      : await rawRows<{
          id: string;
          session_id: string;
          task_queue: string;
          state: string;
          session_task_queue: string | null;
          session_unleased: boolean | null;
        }>(
          db,
          sql`with up as (
      update orchestrator_turn_dispatches d set state = 'lost', finished_at = now(),
        worker_lease_owner = null, worker_lease_expires_at = null, updated_at = now()
      where d.state = 'running' and d.worker_lease_expires_at < now()
      returning d.id, d.session_id, d.task_queue, d.state),
    woke as (
      update orchestrator_sessions s set next_wake_at = least(coalesce(s.next_wake_at, now()), now()),
        dispatch_settled_seq = s.dispatch_settled_seq + 1
      where s.session_id in (select session_id from up) and s.backend = 'postgres'
      returning s.session_id, s.task_queue, s.lease_owner)
    select up.id, up.session_id, up.task_queue, up.state,
      woke.task_queue as session_task_queue, woke.lease_owner is null as session_unleased
    from up left join woke on woke.session_id = up.session_id`,
        );
  if (lost.length) input.onLost?.(lost.length);
  for (const row of lost) {
    hintDispatch(db, row);
    if (row.session_unleased === true && row.session_task_queue) {
      hintSessionWake(db, {
        sessionId: row.session_id,
        taskQueue: row.session_task_queue,
        leased: false,
      });
    }
  }
  const maxBatches = Math.max(1, input.maxBatches ?? 1);
  let backlogged = false;
  let purged = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rows = await rawRows<{ id: string }>(
      db,
      sql`delete from orchestrator_turn_dispatches where id in (
        select id from orchestrator_turn_dispatches
        where outcome_processed_at is not null
          and outcome_processed_at < now() - ${input.retentionMs} * interval '1 millisecond'
          and state not in ('queued', 'running')
        order by outcome_processed_at
        limit ${input.purgeLimit})
      returning id`,
    );
    purged += rows.length;
    if (rows.length < input.purgeLimit) break;
    if (batch === maxBatches - 1) backlogged = true;
  }
  return { lost: lost.map((row) => row.id), purged, backlogged };
}

/** Queued turns of one turn queue (the backlog metric's SQL source). */
export async function orchestratorTurnBacklog(
  db: Database,
  taskQueue: string,
): Promise<{ queued: number; oldestQueuedAgeMs: number | null }> {
  const [row] = await rawRows<{ queued: number; oldest_ms: number | null }>(
    db,
    sql`select count(*)::float8 as queued,
      (extract(epoch from (now() - min(queued_at))) * 1000)::float8 as oldest_ms
    from orchestrator_turn_dispatches where state = 'queued' and task_queue = ${taskQueue}`,
  );
  return {
    queued: Number(row?.queued ?? 0),
    oldestQueuedAgeMs: nullableNumber(row?.oldest_ms),
  };
}

// ---------------------------------------------------------------------------
// Cutover (§3)

/**
 * Record that the Postgres engine ran on this database (idempotent). Returns
 * what the marker said before: whether it existed and whether a process that
 * ran the Temporal engine alongside Postgres (the drain phase) was ever seen.
 */
export async function recordOrchestratorCutoverMarker(
  db: Database,
): Promise<{ existed: boolean; temporalEngineSeen: boolean }> {
  const [row] = await rawRows<{ existed: boolean; temporal_engine_seen: boolean }>(
    db,
    sql`with before as (select temporal_engine_seen_at from orchestrator_cutover_marker),
    up as (
      insert into orchestrator_cutover_marker (singleton) values (true)
      on conflict (singleton) do update set last_postgres_start_at = now()
      returning singleton)
    select exists (select 1 from before) as existed,
      exists (select 1 from before where temporal_engine_seen_at is not null) as temporal_engine_seen,
      (select count(*) from up) as n`,
  );
  return { existed: row?.existed === true, temporalEngineSeen: row?.temporal_engine_seen === true };
}

/**
 * How long a Postgres-primary process counts after its last schedule handover
 * sweep refreshed the marker: Temporal-primary sweeps defer to it, and the
 * marker cannot be cleared, for this long after the last one stopped.
 */
export const ORCHESTRATOR_POSTGRES_PRIMARY_WINDOW_MS = 2 * 60_000;

export type OrchestratorCutoverMarkerClear =
  | { cleared: true }
  | { cleared: false; reason: "absent" }
  | {
      cleared: false;
      reason: "postgres_primary";
      /** When a Postgres-primary process was last seen, and when the refusal ends if none runs again. */
      postgresPrimarySeenAtMs: number;
      retryAfterMs: number;
    }
  | { cleared: false; reason: "owned_work"; owned: OrchestratorPostgresOwnedWork };

/**
 * Remove the cutover marker after a rollback to Temporal, so processes
 * stop the Postgres engine at their next check. Refuses while a
 * Postgres-primary process ran within `postgresPrimaryWithinMs` or Postgres
 * owns open work. Closed, unleased Postgres-owned rows outside workspaces listed on
 * Postgres flip to Temporal in the same transaction: with the engine
 * stopped Temporal runs those sessions, and a row left on Postgres would let
 * a later move of its workspace skip the Temporal check every other flip
 * makes. Operator-only: the runtime role cannot delete the marker.
 */
export async function clearOrchestratorCutoverMarker(
  db: Database,
  input: { postgresPrimaryWithinMs?: number } = {},
): Promise<OrchestratorCutoverMarkerClear> {
  const withinMs = input.postgresPrimaryWithinMs ?? ORCHESTRATOR_POSTGRES_PRIMARY_WINDOW_MS;
  return await db.transaction(async (tx) => {
    const [marker] = await rawRows<{ primary: boolean; seen_ms: number | null }>(
      tx,
      sql`select coalesce(postgres_primary_seen_at > now() - ${withinMs} * interval '1 millisecond', false) as primary,
          (extract(epoch from postgres_primary_seen_at) * 1000)::float8 as seen_ms
        from orchestrator_cutover_marker for update`,
    );
    if (!marker) return { cleared: false, reason: "absent" } as const;
    if (marker.primary) {
      const seenAtMs = Number(marker.seen_ms);
      return {
        cleared: false,
        reason: "postgres_primary",
        postgresPrimarySeenAtMs: seenAtMs,
        retryAfterMs: seenAtMs + withinMs,
      } as const;
    }
    const owned = await orchestratorPostgresOwnedWork(tx);
    if (orchestratorPostgresOwnedTotal(owned) > 0) {
      return { cleared: false, reason: "owned_work", owned } as const;
    }
    await rawRows(tx, sql`delete from orchestrator_cutover_marker returning singleton`);
    await tx.execute(
      sql`update orchestrator_sessions o set backend = 'temporal', epoch = o.epoch + 1,
          lease_owner = null, lease_expires_at = null, hold_until = null,
          handover_requested_at = null, temporal_seen_at = null, updated_at = now()
        where o.backend = 'postgres' and o.lease_owner is null
          and not exists (select 1 from orchestrator_workspace_engines w
            where w.workspace_id = o.workspace_id and w.engine = 'postgres')`,
    );
    return { cleared: true } as const;
  });
}

/**
 * A Postgres-primary process runs the schedule handover sweep (refreshed on
 * every pass): Temporal-primary sweeps defer to it (docs/postgres-orchestrator.md §3).
 */
export async function recordOrchestratorPostgresPrimarySeen(db: Database): Promise<void> {
  await rawRows(
    db,
    sql`insert into orchestrator_cutover_marker as m (singleton, postgres_primary_seen_at)
      values (true, now())
      on conflict (singleton) do update set postgres_primary_seen_at = now()
      returning singleton`,
  );
}

/**
 * When a Postgres-primary schedule handover sweep last ran (null: never, or
 * no marker), and the database clock.
 */
export async function orchestratorPostgresPrimaryLastSeen(
  db: Database,
): Promise<{ seenAtMs: number | null; nowMs: number }> {
  const [row] = await rawRows<{ seen_ms: number | null; now_ms: number }>(
    db,
    sql`select (extract(epoch from m.postgres_primary_seen_at) * 1000)::float8 as seen_ms,
        (extract(epoch from now()) * 1000)::float8 as now_ms
      from (select 1) clock left join orchestrator_cutover_marker m on true limit 1`,
  );
  return {
    seenAtMs: row?.seen_ms === null || row?.seen_ms === undefined ? null : Number(row.seen_ms),
    nowMs: Number(row!.now_ms),
  };
}

/** A Postgres-primary schedule handover sweep ran within the last `withinMs`. */
export async function orchestratorPostgresPrimarySeen(
  db: Database,
  withinMs: number,
): Promise<boolean> {
  const [row] = await rawRows<{ seen: boolean }>(
    db,
    sql`select coalesce(postgres_primary_seen_at > now() - ${withinMs} * interval '1 millisecond', false) as seen
      from orchestrator_cutover_marker limit 1`,
  );
  return row?.seen === true;
}

/**
 * Saturation and liveness of the session engine on one control queue: due
 * sessions no loop has claimed (claim lag) and when a session coordinator was
 * last seen: a control process with the Postgres engine running registers in
 * orchestrator_processes every 30 s, in every mode (marker, drain or listed
 * workspaces). Reads the due index only.
 */
export async function orchestratorCoordinatorStatus(
  db: Database,
  input: {
    taskQueue: string;
    /** Also count processed turns past this retention (capped at `purgeBacklogCap`). */
    retentionMs?: number;
    purgeBacklogCap?: number;
    /** Count parked sessions (default true; the API's liveness watch does not). */
    parked?: boolean;
  },
): Promise<{
  dueSessions: number;
  oldestDueAgeMs: number | null;
  coordinatorSeenAgeMs: number | null;
  /** Sessions with no loop waiting on a future wake (timer, hold or a running turn); null when not asked. */
  parkedSessions: number | null;
  /** Processed turns past retention not yet removed (null when not asked). */
  purgeBacklog: number | null;
}> {
  const purgeBacklog =
    input.retentionMs === undefined
      ? sql`null::float8`
      : // Oldest first through the processed index, so the count reads the
        // capped rows only; unordered, the plan is a sequential scan of the
        // whole table, which during a backlog is large.
        sql`(select count(*) from (select 1 from orchestrator_turn_dispatches
          where outcome_processed_at is not null
            and outcome_processed_at < now() - ${input.retentionMs} * interval '1 millisecond'
            and state not in ('queued', 'running')
          order by outcome_processed_at
          limit ${input.purgeBacklogCap ?? 10_000}) b)::float8`;
  const [row] = await rawRows<{
    due: number;
    oldest_ms: number | null;
    seen_ms: number | null;
    parked: number | null;
    purge_backlog: number | null;
  }>(
    db,
    sql`select
      (select count(*) from orchestrator_sessions
        where backend = 'postgres' and task_queue = ${input.taskQueue}
          and lease_owner is null and next_wake_at is not null and next_wake_at <= now())::float8 as due,
      (select (extract(epoch from (now() - min(next_wake_at))) * 1000)::float8 from orchestrator_sessions
        where backend = 'postgres' and task_queue = ${input.taskQueue}
          and lease_owner is null and next_wake_at is not null and next_wake_at <= now()) as oldest_ms,
      (select (extract(epoch from (now() - max(seen_at))) * 1000)::float8
        from orchestrator_processes where role = 'control' and engine_running) as seen_ms,
      ${
        input.parked === false
          ? sql`null::float8`
          : sql`(select count(*) from orchestrator_sessions
        where backend = 'postgres' and task_queue = ${input.taskQueue}
          and lease_owner is null and next_wake_at is not null and next_wake_at > now())::float8`
      } as parked,
      ${purgeBacklog} as purge_backlog`,
  );
  return {
    dueSessions: Number(row?.due ?? 0),
    oldestDueAgeMs: nullableNumber(row?.oldest_ms),
    coordinatorSeenAgeMs: nullableNumber(row?.seen_ms),
    parkedSessions: nullableNumber(row?.parked),
    purgeBacklog: nullableNumber(row?.purge_backlog),
  };
}

/**
 * Open work the Postgres session engine still owns: sessions with a live
 * lease or a timer, and turn dispatches whose outcome no loop processed.
 * Temporal-primary processes with OPENGENI_ORCHESTRATOR_DRAIN=false report it.
 * Also the schedule and job halves: user schedules the Postgres engine owns
 * or is handing over (migration 2015's claims table) and pg-boss jobs not yet
 * finished (created, retry or active). This is the Postgres-owned drain check
 * (the gauge `opengeni_orchestrator_postgres_owned_work`): before an image
 * rollback below the release that added the engine, every count must be 0.
 */
export async function orchestratorPostgresOwnedWork(
  db: Database,
): Promise<OrchestratorPostgresOwnedWork> {
  const [row] = await rawRows<{ sessions: number; dispatches: number; schedules: number }>(
    db,
    // Sessions counted as two disjoint halves, each the predicate of a
    // partial index (leased_idx, due_idx): the combined `or` matches neither
    // and reads the whole table, parked and idle rows alike, on every report.
    sql`select
      ((select count(*) from orchestrator_sessions
          where backend = 'postgres' and lease_owner is not null)
        + (select count(*) from orchestrator_sessions
          where backend = 'postgres' and lease_owner is null and next_wake_at is not null))::float8 as sessions,
      (select count(*) from orchestrator_turn_dispatches
        where outcome_processed_at is null)::float8 as dispatches,
      (select count(*) from scheduled_task_orchestration_claims
        where backend = 'postgres' or handover_pending)::float8 as schedules`,
  );
  const jobs = await orchestratorJobTableCount(db, sql`state in ('created', 'retry', 'active')`);
  return {
    sessions: Number(row?.sessions ?? 0),
    dispatches: Number(row?.dispatches ?? 0),
    schedules: Number(row?.schedules ?? 0),
    jobs: jobs.count,
  };
}

export type OrchestratorPostgresOwnedWork = {
  sessions: number;
  dispatches: number;
  schedules: number;
  jobs: number;
};

/** Total of the Postgres-owned drain check (0: nothing left for the Postgres engine). */
export function orchestratorPostgresOwnedTotal(owned: OrchestratorPostgresOwnedWork): number {
  return owned.sessions + owned.dispatches + owned.schedules + owned.jobs;
}

/**
 * Rows from the pg-boss job table of this connection's data schema (the
 * schema migration 2014 creates, ORCHESTRATOR_JOBS_SCHEMA_SQL). No rows while
 * the table does not exist.
 */
export async function orchestratorJobRows<T extends Record<string, unknown>>(
  db: Database,
  query: (table: SQL) => SQL,
): Promise<T[]> {
  const [schema] = await rawRows<{ jobs_schema: string; present: boolean }>(
    db,
    sql`select s.name as jobs_schema, to_regclass(format('%I.job', s.name)) is not null as present
      from (select ${sql.raw(ORCHESTRATOR_JOBS_SCHEMA_SQL)} as name) s`,
  );
  if (!schema?.present) return [];
  const table = sql.raw(`"${schema.jobs_schema.replaceAll('"', '""')}".job`);
  try {
    return await rawRows<T>(db, query(table));
  } catch (error) {
    if (nestedPostgresSqlState(error) === "42P01") return [];
    throw error;
  }
}

/** Count pg-boss jobs matching `where`, with the age of the oldest `oldestColumn`. */
export async function orchestratorJobTableCount(
  db: Database,
  where: SQL,
  options: { oldestColumn?: "start_after" } = {},
): Promise<{ count: number; oldestAgeMs: number | null }> {
  const oldest = options.oldestColumn
    ? sql.raw(`(extract(epoch from (now() - min(${options.oldestColumn}))) * 1000)::float8`)
    : sql`null::float8`;
  const [row] = await orchestratorJobRows<{ n: number; oldest_ms: number | null }>(
    db,
    (table) =>
      sql`select count(*)::float8 as n, ${oldest} as oldest_ms from ${table} where ${where}`,
  );
  return { count: Number(row?.n ?? 0), oldestAgeMs: nullableNumber(row?.oldest_ms) };
}

/**
 * Postgres-owned work that is overdue: user schedules the Postgres engine
 * owns whose next fire is past `graceMs` with no tick holding them, and
 * pg-boss jobs waiting to start for longer than `graceMs`. Nonzero means no
 * process runs the Postgres engine's ticks or job lanes (or they are far
 * behind). Reads the tick's due index and pg-boss's fetch index.
 */
export async function orchestratorPostgresOverdueWork(
  db: Database,
  input: { graceMs: number },
): Promise<{
  schedules: number;
  oldestScheduleAgeMs: number | null;
  jobs: number;
  oldestJobAgeMs: number | null;
}> {
  const [row] = await rawRows<{ n: number; oldest_ms: number | null }>(
    db,
    sql`select count(*)::float8 as n,
        (extract(epoch from (now() - min(next_fire_at))) * 1000)::float8 as oldest_ms
      from scheduled_task_orchestration_claims
      where backend = 'postgres' and next_fire_at is not null
        and next_fire_at < now() - ${input.graceMs} * interval '1 millisecond'
        and (claim_until is null or claim_until < now())`,
  );
  const jobs = await orchestratorJobTableCount(
    db,
    sql`state in ('created', 'retry')
      and start_after < now() - ${input.graceMs} * interval '1 millisecond'`,
    { oldestColumn: "start_after" },
  );
  return {
    schedules: Number(row?.n ?? 0),
    oldestScheduleAgeMs: nullableNumber(row?.oldest_ms),
    jobs: jobs.count,
    oldestJobAgeMs: jobs.oldestAgeMs,
  };
}

/**
 * Whether this database shows that Temporal ran sessions or schedules here:
 * a session or a scheduled task recorded as Temporal's. Turn attempts are
 * behind workspace RLS, so the runtime role cannot look across tenants for a
 * Temporal (non-`pg:`) attempt; a deployment whose only Temporal history is
 * attempts of sessions that never got an orchestrator row is not detected
 * here (callers also treat a configured Temporal host as history).
 */
export async function orchestratorTemporalHistory(
  db: Database,
): Promise<{ sessions: boolean; schedules: boolean }> {
  const [row] = await rawRows<{ sessions: boolean; schedules: boolean }>(
    db,
    sql`select
      exists (select 1 from orchestrator_sessions where backend = 'temporal') as sessions,
      exists (select 1 from scheduled_task_orchestration_claims where backend = 'temporal') as schedules`,
  );
  return { sessions: row?.sessions === true, schedules: row?.schedules === true };
}

/**
 * An orchestrator failure for a log line, a readiness reason or an operator:
 * the message and, for a database error, its SQLSTATE. Never a statement or
 * its parameters: Drizzle's own message is `Failed query: <sql> params:
 * <values>`, and the values can carry user or provider content (a turn's
 * encoded failure, for one), so a query error is described by its cause, the
 * reason PostgreSQL or the driver gave. Works on errors and on the plain
 * copies pg-boss emits. Log lines carry it in the message text, since plain
 * logs print only the message and structured logs drop an `error` attribute.
 */
export function describeOrchestratorError(error: unknown): string {
  let current = error;
  for (let depth = 0; depth < 8 && isQueryError(current); depth += 1) {
    const cause = (current as { cause?: unknown }).cause;
    if (cause === undefined || cause === null) break;
    current = cause;
  }
  const message = isQueryError(current) ? "database query failed" : errorText(current);
  const state = nestedPostgresSqlState(error);
  return state && !message.includes(state) ? `${message} (SQLSTATE ${state})` : message;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : String(error);
}

function isQueryError(error: unknown): boolean {
  return errorText(error).startsWith("Failed query:");
}

/**
 * Idle orchestrator rows (no lease, no timer) not changed for a while, oldest
 * first, after `after` (the last row of the previous page). Idle rows of live
 * sessions stay idle, so a caller that skips them must page past them: without
 * a cursor every page would be the same oldest rows.
 */
export async function listIdleOrchestratorSessions(
  db: Database,
  input: {
    limit: number;
    idleForMs: number;
    after?: { updatedAtMs: number; sessionId: string } | null;
  },
): Promise<OrchestratorSessionRow[]> {
  // The cursor time is floored to the millisecond, so a row is re-read at
  // worst (harmless) and never skipped.
  const after = input.after
    ? sql`and (s.updated_at, s.session_id) > (
        timestamptz 'epoch' + floor(${input.after.updatedAtMs}::float8) * interval '1 millisecond',
        ${input.after.sessionId}::uuid)`
    : sql``;
  const rows = await rawRows<SessionSqlRow>(
    db,
    sql`select ${SESSION_COLUMNS} from orchestrator_sessions s
      where s.lease_owner is null and s.next_wake_at is null
        and s.updated_at < now() - ${input.idleForMs} * interval '1 millisecond'
        ${after}
      order by s.updated_at, s.session_id limit ${input.limit}`,
  );
  return rows.map(sessionRow);
}

/**
 * Remove idle rows of sessions that no longer exist, in one statement, each
 * only if it is still idle and unchanged since it was read (`updatedAtMs`):
 * a signal or flip that landed meanwhile keeps it. Returns how many went.
 */
export async function removeIdleOrchestratorSessions(
  db: Database,
  rows: ReadonlyArray<{ sessionId: string; updatedAtMs: number }>,
): Promise<number> {
  if (rows.length === 0) return 0;
  const removed = await rawRows<{ session_id: string }>(
    db,
    sql`delete from orchestrator_sessions o
      using jsonb_to_recordset(${JSON.stringify(
        rows.map((row) => ({ session_id: row.sessionId, updated_at_ms: row.updatedAtMs })),
      )}::jsonb) as r(session_id uuid, updated_at_ms float8)
      where o.session_id = r.session_id
        and o.lease_owner is null and o.next_wake_at is null
        and jsonb_array_length(o.pending_quiescence_proofs) = 0
        and abs(extract(epoch from o.updated_at) * 1000 - r.updated_at_ms) < 1
        and not exists (select 1 from orchestrator_turn_dispatches d
          where d.session_id = o.session_id and d.outcome_processed_at is null)
      returning o.session_id`,
  );
  return removed.length;
}

/**
 * A process running the Temporal engine alongside Postgres is alive
 * (transitional processes refresh this on a cadence). Postgres-only processes
 * use it to tell whether a Temporal turn could still be running anywhere.
 */
export async function recordOrchestratorTemporalEngineSeen(
  db: Database,
  options: {
    /**
     * Create the marker when it does not exist (default). A process that
     * started the engine in place (for the marker or listed workspaces)
     * passes false: only a process whose settings run the engine keeps the
     * marker alive, so a cleared marker stays cleared.
     */
    createMarker?: boolean;
  } = {},
): Promise<void> {
  await rawRows(
    db,
    options.createMarker === false
      ? sql`update orchestrator_cutover_marker set temporal_engine_seen_at = now()
          returning singleton`
      : sql`insert into orchestrator_cutover_marker as m (singleton, temporal_engine_seen_at)
          values (true, now())
          on conflict (singleton) do update set temporal_engine_seen_at = now()
          returning singleton`,
  );
}

/**
 * Whether no Temporal turn can still be running: the last process that ran
 * the Temporal engine was seen more than `quietMs` ago. When none was ever
 * seen (the drain phase was skipped), the Postgres engine must have started
 * more than `unrecordedMs` ago.
 */
export async function orchestratorTemporalEngineQuiet(
  db: Database,
  input: { quietMs: number; unrecordedMs: number },
): Promise<boolean> {
  const [row] = await rawRows<{ quiet: boolean }>(
    db,
    sql`select case
        when temporal_engine_seen_at is not null
          then temporal_engine_seen_at < now() - ${input.quietMs} * interval '1 millisecond'
        else first_postgres_start_at < now() - ${input.unrecordedMs} * interval '1 millisecond'
      end as quiet
    from orchestrator_cutover_marker limit 1`,
  );
  return row?.quiet === true;
}

/**
 * The SQL half of the Temporal drain check (docs/postgres-orchestrator.md §3):
 * Temporal-owned sessions still owed a Temporal start or asked to hand over.
 * The other half, running Temporal session workflows, comes from Temporal.
 */
export async function orchestratorTemporalDrainCounts(
  db: Database,
  input: { taskQueue: string },
): Promise<{ startOwed: number; handoverPending: number }> {
  const [row] = await rawRows<{ start_owed: number; handover_pending: number }>(
    db,
    sql`select
      count(*) filter (where next_wake_at is not null)::float8 as start_owed,
      count(*) filter (where handover_requested_at is not null)::float8 as handover_pending
    from orchestrator_sessions
    where backend = 'temporal' and task_queue = ${input.taskQueue}
      and (next_wake_at is not null or handover_requested_at is not null)`,
  );
  return {
    startOwed: Number(row?.start_owed ?? 0),
    handoverPending: Number(row?.handover_pending ?? 0),
  };
}

/**
 * The schedule half of the drain check: scheduled tasks recorded as owned by
 * Temporal, or with a handover in progress (migration 2015's content-free
 * claims table). Tasks with no orchestration row at all are Temporal's too;
 * those only Temporal's schedule list shows, so the gauge also counts
 * `scheduled-task-*` Temporal Schedules.
 */
export async function orchestratorTemporalScheduleDrainCount(db: Database): Promise<number> {
  const [row] = await rawRows<{ rows: number }>(
    db,
    sql`select count(*)::float8 as rows from scheduled_task_orchestration_claims
      where backend = 'temporal' or handover_pending`,
  );
  return Number(row?.rows ?? 0);
}

/**
 * Whether the Postgres engine ran on this database. Only a missing table
 * (SQLSTATE 42P01: migration 2013 not applied yet) means "no marker"; any
 * other error, a missing grant (42501) included, is thrown, so a process never
 * settles on Temporal only (unfenced and not draining) while a marker it
 * cannot read may exist. Unlike the workspace list, no acknowledgement gates
 * the marker.
 */
export async function orchestratorCutoverMarkerExists(db: Database): Promise<boolean> {
  try {
    const rows = await rawRows<{ singleton: boolean }>(
      db,
      sql`select singleton from orchestrator_cutover_marker limit 1`,
    );
    return rows.length > 0;
  } catch (error) {
    if (nestedPostgresSqlState(error) === "42P01") return false;
    throw error;
  }
}

/**
 * A Temporal session workflow's peek fence (both engines running). Records
 * that a Temporal run is live for the session and whether it may continue:
 * false once the session is owned by Postgres or asked to hand over.
 *
 * An allowed peek changes only unindexed columns (temporal_seen_at, a
 * learned account_id), so it is a HOT update.
 *
 * A denied run ends without running another turn, so in the same statement a
 * session asked to hand over moves to Postgres, and a Postgres-owned session
 * is woken: whatever woke this Temporal run (a router delivering to the run
 * before it saw the request, or an older release that still signals
 * Temporal) is passed on, and ending the Temporal run never drops it.
 */
export async function orchestratorTemporalPeekFence(
  db: Database,
  input: Omit<OrchestratorSessionIdentity, "accountId"> & { accountId?: string },
): Promise<boolean> {
  // The Postgres loop needs the account, so a Temporal row that never learned
  // it waits for the migration sweep instead.
  const handover = sql`(o.backend = 'temporal' and o.handover_requested_at is not null
    and coalesce(o.account_id, excluded.account_id) is not null)`;
  // The pass-on wake is a hint of unknown origin, so a recorded post-turn
  // hold is kept: the loop resumes when the hold ends and its peek finds any
  // durable work (a direct signal of a new message still ends the hold).
  const held = sql`(o.backend = 'postgres' and o.hold_until is not null and o.hold_until > now())`;
  const wakes = sql`(o.backend = 'postgres' and not ${held})`;
  const [row] = await rawRows<{
    allowed: boolean;
    handed_over: boolean | null;
    task_queue: string | null;
  }>(
    db,
    sql`with up as (
      insert into orchestrator_sessions as o (session_id, account_id, workspace_id, workflow_id,
        task_queue, backend, temporal_seen_at)
      values (${input.sessionId}::uuid, ${input.accountId ?? null}::uuid, ${input.workspaceId}::uuid,
        ${input.workflowId}, ${input.taskQueue}, 'temporal', now())
      on conflict (session_id) do update set
        account_id = coalesce(o.account_id, excluded.account_id),
        temporal_seen_at = case when o.backend = 'temporal' and o.handover_requested_at is null
          then now() else o.temporal_seen_at end,
        backend = case when ${handover} then 'postgres' else o.backend end,
        epoch = case when ${handover} then o.epoch + 1 else o.epoch end,
        handover_requested_at = case when ${handover} then null else o.handover_requested_at end,
        lease_owner = case when ${handover} then null else o.lease_owner end,
        lease_expires_at = case when ${handover} then null else o.lease_expires_at end,
        wake_seq = case when ${wakes} then o.wake_seq + 1 else o.wake_seq end,
        next_wake_at = case when ${handover} or ${wakes} then now()
          when ${held} then coalesce(o.next_wake_at, o.hold_until) else o.next_wake_at end,
        hold_until = case when ${handover} or ${wakes} then null else o.hold_until end,
        last_signal_at = case when ${handover} or ${wakes} then now() else o.last_signal_at end,
        -- updated_at is indexed: an allowed peek leaves it, so the update stays HOT.
        updated_at = case when ${handover} or ${wakes} then now() else o.updated_at end
      returning session_id, task_queue, backend, handover_requested_at)
    select coalesce((select backend = 'temporal' and handover_requested_at is null from up), false)
        as allowed,
      (select backend = 'postgres' from up) as handed_over,
      (select task_queue from up) as task_queue`,
  );
  if (row?.handed_over === true && row.task_queue) {
    hintSessionWake(db, { sessionId: input.sessionId, taskQueue: row.task_queue, leased: false });
  }
  return row?.allowed === true;
}

/** Database clock, for the Temporal not-found check that precedes a flip. */
export async function orchestratorDatabaseNowMs(db: Database): Promise<number> {
  const [row] = await rawRows<{ now_ms: number }>(
    db,
    sql`select (extract(epoch from clock_timestamp()) * 1000)::float8 as now_ms`,
  );
  return Number(row?.now_ms);
}

/**
 * Flip a session from Temporal to Postgres once its Temporal run is known to
 * be closed (signal without start found none at `temporalCheckedAtMs`). Fails
 * if a Temporal run peeked after that check. The row becomes due, so the
 * Postgres loop starts and re-derives every wait from the database.
 */
export async function flipOrchestratorSessionToPostgres(
  db: Database,
  input: OrchestratorSessionIdentity & { temporalCheckedAtMs: number },
): Promise<boolean> {
  const rows = await rawRows<{ session_id: string; task_queue: string }>(
    db,
    sql`with up as (
      insert into orchestrator_sessions as o (session_id, account_id, workspace_id, workflow_id,
        task_queue, backend, epoch, next_wake_at, last_signal_at)
      values (${input.sessionId}::uuid, ${input.accountId}::uuid, ${input.workspaceId}::uuid,
        ${input.workflowId}, ${input.taskQueue}, 'postgres', 1, now(), now())
      on conflict (session_id) do update set backend = 'postgres', epoch = o.epoch + 1,
        account_id = excluded.account_id, workspace_id = excluded.workspace_id,
        workflow_id = excluded.workflow_id,
        lease_owner = null, lease_expires_at = null, next_wake_at = now(), last_signal_at = now(),
        handover_requested_at = null, hold_until = null, task_queue = excluded.task_queue,
        updated_at = now()
        where o.backend = 'temporal' and (o.temporal_seen_at is null
          or o.temporal_seen_at < to_timestamp(${input.temporalCheckedAtMs}::float8 / 1000))
      returning session_id, task_queue)
    select up.session_id, up.task_queue from up`,
  );
  for (const row of rows) {
    hintSessionWake(db, { sessionId: row.session_id, taskQueue: row.task_queue, leased: false });
  }
  return rows.length > 0;
}

/**
 * Flip a Postgres-owned session to Temporal (rollback) once its loop closed:
 * no live lease, no unprocessed or still-running turn dispatch (a turn the
 * loop cancelled keeps running until it stops), no unpersisted proof and no
 * recorded post-turn hold still running (the Temporal run would not know it). The
 * flipped row keeps `next_wake_at` set as "a Temporal start is owed" until
 * `settleOrchestratorTemporalStart`, so a crash between the flip and the
 * signal-with-start is repaired by the migration sweep.
 */
export async function flipOrchestratorSessionToTemporal(
  db: Database,
  input: { sessionId: string },
): Promise<boolean> {
  const rows = await rawRows<{ session_id: string }>(
    db,
    sql`update orchestrator_sessions o set backend = 'temporal', epoch = o.epoch + 1,
      lease_owner = null, lease_expires_at = null, next_wake_at = now(), hold_until = null,
      handover_requested_at = null, temporal_seen_at = null, updated_at = now()
    where o.session_id = ${input.sessionId}::uuid and o.backend = 'postgres'
      and (o.lease_owner is null or o.lease_expires_at < now())
      and (o.hold_until is null or o.hold_until <= now())
      and jsonb_array_length(o.pending_quiescence_proofs) = 0
      and not exists (select 1 from orchestrator_turn_dispatches d
        where d.session_id = o.session_id
          and (d.outcome_processed_at is null or d.state in ('queued', 'running')))
    returning o.session_id`,
  );
  return rows.length > 0;
}

/** The Temporal run owed after a flip to Temporal was started. */
export async function settleOrchestratorTemporalStart(
  db: Database,
  input: { sessionId: string },
): Promise<void> {
  await rawRows(
    db,
    sql`update orchestrator_sessions set next_wake_at = null, updated_at = now()
      where session_id = ${input.sessionId}::uuid and backend = 'temporal'
        and next_wake_at is not null
      returning session_id`,
  );
}

/** Temporal-owned sessions whose Temporal start is still owed (rollback sweep). */
export async function listOwedOrchestratorTemporalStarts(
  db: Database,
  input: { taskQueue: string; limit: number; olderThanMs: number },
): Promise<OrchestratorSessionRow[]> {
  const rows = await rawRows<SessionSqlRow>(
    db,
    sql`select ${SESSION_COLUMNS} from orchestrator_sessions s
      where s.backend = 'temporal' and s.task_queue = ${input.taskQueue} and s.next_wake_at is not null
        and s.next_wake_at < now() - make_interval(secs => ${input.olderThanMs}::float8 / 1000)
      order by s.next_wake_at limit ${input.limit}`,
  );
  return rows.map(sessionRow);
}

/**
 * Ask a session's current owner to hand over (migration sweep). For a
 * Postgres owner this also makes a live loop re-peek at once (its fence then
 * ends it); the caller interrupts a Temporal owner itself.
 */
export async function requestOrchestratorSessionHandover(
  db: Database,
  input: OrchestratorSessionIdentity & { backend: OrchestratorBackend },
): Promise<boolean> {
  const rows = await rawRows<{
    session_id: string;
    task_queue: string;
    leased: boolean;
    postgres: boolean;
  }>(
    db,
    sql`with up as (
      insert into orchestrator_sessions as o (session_id, account_id, workspace_id, workflow_id,
        task_queue, backend, handover_requested_at)
      values (${input.sessionId}::uuid, ${input.accountId}::uuid, ${input.workspaceId}::uuid,
        ${input.workflowId}, ${input.taskQueue}, ${input.backend}, now())
      on conflict (session_id) do update set
        handover_requested_at = coalesce(o.handover_requested_at, now()),
        account_id = coalesce(o.account_id, excluded.account_id),
        interruption_seq = o.interruption_seq + case when o.backend = 'postgres' then 1 else 0 end,
        next_wake_at = case when o.backend = 'postgres' and o.lease_owner is not null
          then now() else o.next_wake_at end,
        updated_at = now()
        where o.backend = ${input.backend}
      returning session_id, task_queue, backend, lease_owner)
    select up.session_id, up.task_queue, up.lease_owner is not null as leased,
      up.backend = 'postgres' as postgres
    from up`,
  );
  for (const row of rows) {
    if (row.postgres !== true) continue;
    hintSessionWake(db, {
      sessionId: row.session_id,
      taskQueue: row.task_queue,
      leased: row.leased === true,
    });
  }
  return rows.length > 0;
}

/**
 * Withdraw a handover request on a session the given engine owns. During a
 * rolling deploy a sweep of the other primary may have asked for it; the
 * primary that now delivers a wake keeps the session instead of closing its
 * loop on every wake.
 */
export async function withdrawOrchestratorSessionHandover(
  db: Database,
  input: { sessionId: string; backend: OrchestratorBackend },
): Promise<void> {
  await rawRows(
    db,
    sql`update orchestrator_sessions set handover_requested_at = null, updated_at = now()
      where session_id = ${input.sessionId}::uuid and backend = ${input.backend}
        and handover_requested_at is not null
      returning session_id`,
  );
}

/** Sessions owned by one engine that were asked to hand over. */
export async function listOrchestratorHandovers(
  db: Database,
  input: { backend: OrchestratorBackend; taskQueue: string; limit: number },
): Promise<OrchestratorSessionRow[]> {
  const rows = await rawRows<SessionSqlRow>(
    db,
    sql`select ${SESSION_COLUMNS} from orchestrator_sessions s
      where s.handover_requested_at is not null and s.backend = ${input.backend}
        and s.task_queue = ${input.taskQueue}
      order by s.handover_requested_at limit ${input.limit}`,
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

/** Ask the outbox pump to deliver committed workflow-wake revisions. */
export async function notifyOrchestratorWakeOutbox(db: Database): Promise<void> {
  sendOrchestratorHint(db, ORCHESTRATOR_WAKE_OUTBOX_CHANNEL, {});
}
