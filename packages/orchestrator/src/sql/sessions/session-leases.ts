import type { Database } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { sql } from "drizzle-orm";
import type { OrchestratorBackend } from "./channels";
import {
  type OrchestratorQuiescenceProof,
  type OrchestratorSessionCounters,
  type OrchestratorSessionIdentity,
  type OrchestratorSessionRow,
  type OrchestratorSessionSignalKind,
  SESSION_COLUMNS,
  type SessionSqlRow,
  orchestratorQuiescenceProofKey,
  readOrchestratorSession,
  sessionRow,
} from "./session-rows";
import { hintSessionWake } from "./turn-dispatches";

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
 * `nowMs`, the statement's now()) the earliest unleased row of the queue falls
 * due within `lookaheadMs`, read from the due index: a parked durable timer
 * the caller arms locally so it does not wait for the next claim poll. The
 * answer can arrive well after `nowMs` (a claim waits for its commit), so
 * never count the delay from the answer.
 */
export async function claimDueOrchestratorSessionsAndNext(
  db: Database,
  input: ClaimDueOrchestratorSessionsInput,
): Promise<{
  rows: Array<OrchestratorSessionRow & { takeover: boolean }>;
  /** The statement's now() on the database clock. */
  nowMs: number;
  nextDueInMs: number | null;
}> {
  if (input.limit <= 0) return { rows: [], nowMs: Number.NaN, nextDueInMs: null };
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
  const rows = await rawRows<
    SessionSqlRow & { takeover: boolean; claim_now_ms: number; next_due_in_ms: number | null }
  >(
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
      select (extract(epoch from now()) * 1000)::float8 as claim_now_ms,
        (extract(epoch from min(next_wake_at) - now()) * 1000)::float8 as next_due_in_ms
      from orchestrator_sessions
      where backend = 'postgres' and task_queue = ${input.taskQueue}
        and lease_owner is null and next_wake_at > now()
        and next_wake_at <= now() + ${input.lookaheadMs ?? 0} * interval '1 millisecond')
    select claimed.*, next_due.claim_now_ms, next_due.next_due_in_ms from next_due left join claimed on true`,
  );
  return {
    rows: rows
      .filter((row) => row.session_id !== null)
      .map((row) => ({ ...sessionRow(row), takeover: row.takeover === true })),
    nowMs: Number(rows[0]?.claim_now_ms),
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
