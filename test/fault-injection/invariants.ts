import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type postgres from "postgres";
import { parseDirective, type LedgerEntry } from "./ledger-model";
import type { Timeline, TimelineEvent } from "./timeline";
import type { SentMessage, Workload } from "./workload";

/** What the checker needs from a workload: what it sent and did. */
export type WorkloadRecord = Pick<Workload, "sessions" | "messages" | "controls">;

/**
 * The three invariants, checked from the outside: the database (as the
 * migration owner, so row level security does not hide rows), the model
 * ledger and the harness timeline.
 *
 * No lost turn: every accepted message has exactly one turn, and that turn
 * completes (it may end cancelled only when the workload paused or cancelled
 * its session meanwhile); the turn's reply (`ACK <key> <nonce>`) is committed
 * exactly once (for a timer message, by the turn the timer starts).
 *
 * No double execution: no message has two turns; no turn commits two
 * replies; every committed reply comes from a model call the ledger saw,
 * made under the attempt that committed it; no attempt writes a current
 * event after a newer attempt of its turn started (late writes of a fenced
 * attempt must be rejected, `late_rejected`); and no two model calls of one
 * message overlap in time unless one of their processes was under a fault
 * that could cost it its lease.
 *
 * No stuck work: once faults stop, every turn, session, orchestrator lease,
 * timer, dispatch, outbox row, job and workspace move settles within a
 * bound.
 *
 * No stuck-work repair without a fault: the engine's own stuck-work checker
 * repairs nothing that no fault could have caused (stuck-log.ts).
 */

export type Violation = {
  invariant: "no_lost_turn" | "no_double_execution" | "no_stuck_work" | "no_repair_without_fault";
  kind: string;
  key?: string | undefined;
  sessionId?: string | undefined;
  turnId?: string | undefined;
  detail: string;
  from?: number;
  to?: number;
  evidence?: unknown;
  /**
   * Set for a known engine behaviour the run reports without failing (see
   * README "Findings"); `--strict` fails on these too.
   */
  known?: string;
};

export type CheckStats = {
  messagesAccepted: number;
  messagesUnknown: number;
  messagesRejected: number;
  turns: number;
  turnsByStatus: Record<string, number>;
  attempts: number;
  retriedTurns: number;
  committedReplies: number;
  lateRejectedEvents: number;
  timerTurns: number;
  modelCalls: number;
  abandonedModelCalls: number;
  zombieModelCalls: number;
  jobsAccepted: number;
  jobsDispatched: number;
  jobsSkippedPaused: number;
};

type MessageRow = { id: string; session_id: string; sequence: string; at: Date; text: string };
type TurnRow = {
  id: string;
  session_id: string;
  trigger_event_id: string | null;
  status: string;
  source: string;
  created_at: Date;
  finished_at: Date | null;
  cancel_reason: string | null;
};
type AttemptRow = {
  id: string;
  turn_id: string;
  session_id: string;
  generation: number;
  state: string;
  outcome: string | null;
  run_id: string | null;
  activity_id: string | null;
  started_at: Date | null;
  closed_at: Date | null;
};
type ReplyRow = {
  session_id: string;
  turn_id: string;
  attempt_id: string | null;
  sequence: string;
  association: string | null;
  text: string;
};
type SpanRow = {
  turn_id: string;
  attempt_id: string;
  first_seq: string;
  last_current_seq: string | null;
  late_rejected: string;
};

export function readLedger(dir: string): LedgerEntry[] {
  const entries: LedgerEntry[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((file) => file.endsWith(".jsonl"));
  } catch {
    return entries;
  }
  for (const file of files) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line) as LedgerEntry);
      } catch {
        // A torn last line of a killed process.
      }
    }
  }
  return entries.sort((a, b) => a.t - b.t);
}

const TERMINAL = new Set(["completed", "failed", "cancelled", "superseded", "withdrawn_for_edit"]);
/**
 * A run-once task saved this close to (or after) its runAt may be dropped by
 * design: Temporal discards a nominal time before its scheduler starts, and
 * the Postgres engine one before the save (see once_due_before_saved).
 */
const ONCE_SAVE_MARGIN_MS = 2_000;

/** Faults that can cost a process its leases while they last. */
const LEASE_FAULTS = new Set([
  "pause",
  "pg_partition",
  "pg_outage",
  "kill",
  "cutover_flip",
  "netcut",
]);

type FaultWindow = { target: string; from: number; to: number; type: string };

function faultWindows(events: TimelineEvent[]): FaultWindow[] {
  const open = new Map<number, TimelineEvent>();
  const windows: FaultWindow[] = [];
  for (const event of events) {
    if (!event.kind.startsWith("fault.") || typeof event.id !== "number") continue;
    if (event.phase === "start") open.set(event.id, event);
    if (event.phase === "end") {
      const start = open.get(event.id);
      if (!start) continue;
      open.delete(event.id);
      const type = start.kind.slice("fault.".length);
      if (type === "pg_latency" && Number(start.latencyMs ?? 0) < 400) continue;
      if (!LEASE_FAULTS.has(type) && type !== "pg_latency") continue;
      windows.push({ target: String(start.target), from: start.t, to: event.t, type });
    }
  }
  for (const start of open.values()) {
    windows.push({
      target: String(start.target),
      from: start.t,
      to: Number.POSITIVE_INFINITY,
      type: start.kind.slice("fault.".length),
    });
  }
  return windows;
}

export class InvariantChecker {
  readonly violations: Violation[] = [];
  private readonly seen = new Set<string>();

  constructor(
    private readonly sql: postgres.Sql,
    private readonly workload: WorkloadRecord,
    private readonly timeline: Timeline,
    private readonly ledgerDir: string,
    private readonly options: {
      turnLeaseMs: number;
      sessionLeaseMs: number;
      /**
       * Since when moves can settle: every process runs the deployment
       * default primary (with a global Postgres primary anywhere the
       * workspace list is ignored, docs/postgres-orchestrator.md §3.1).
       */
      movesSettleableSince?: () => number | null;
    },
  ) {}

  private report(violation: Violation): boolean {
    const id = `${violation.kind}:${violation.key ?? ""}:${violation.turnId ?? ""}:${violation.sessionId ?? ""}`;
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.violations.push(violation);
    this.timeline.record("invariant.violation", {
      invariant: violation.invariant,
      kind: violation.kind,
      key: violation.key,
      session: violation.sessionId,
      turn: violation.turnId,
      detail: violation.detail,
    });
    return true;
  }

  private sessionIds(): string[] {
    return this.workload.sessions.flatMap((session) => (session.id ? [session.id] : []));
  }

  /** Whether the workload paused or cancelled `sessionId` between `from` and `to`. */
  private interrupted(sessionId: string, from: number, to: number): boolean {
    return this.workload.controls.some(
      (control) =>
        control.sessionId === sessionId &&
        (control.action === "pause" || control.action === "cancel") &&
        control.at <= to &&
        (control.doneAt ?? control.at) + 120_000 >= from,
    );
  }

  /**
   * Fencing and double-execution checks over turns that finished since
   * `sinceMs` (all turns when undefined). Safe to run while the workload runs.
   */
  async checkFencing(sinceMs?: number): Promise<void> {
    const ids = this.sessionIds();
    if (ids.length === 0) return;
    const since = new Date(sinceMs ?? 0);
    const spans = await this.sql<SpanRow[]>`
      select e.turn_id::text, e.turn_attempt_id::text as attempt_id,
        min(e.sequence)::text as first_seq,
        max(e.sequence) filter (where e.turn_association = 'current')::text as last_current_seq,
        count(*) filter (where e.turn_association = 'late_rejected')::text as late_rejected
      from session_events e
      join session_turns t on t.id = e.turn_id
      where e.session_id = any(${ids}::uuid[]) and e.turn_attempt_id is not null
        and (t.finished_at is null or t.finished_at >= ${since})
      group by 1, 2`;
    const attempts = await this.attempts(ids, since);
    const generation = new Map(attempts.map((row) => [row.id, row]));
    const byTurn = new Map<string, SpanRow[]>();
    for (const span of spans) {
      const list = byTurn.get(span.turn_id) ?? [];
      list.push(span);
      byTurn.set(span.turn_id, list);
    }
    for (const [turnId, list] of byTurn) {
      if (list.length < 2) continue;
      const ordered = list
        .map((span) => ({ span, attempt: generation.get(span.attempt_id) }))
        .filter((entry) => entry.attempt)
        .sort((a, b) => a.attempt!.generation - b.attempt!.generation);
      for (let index = 0; index < ordered.length; index += 1) {
        const older = ordered[index]!;
        for (const newer of ordered.slice(index + 1)) {
          if (newer.attempt!.generation === older.attempt!.generation) continue;
          const lastCurrent = Number(older.span.last_current_seq ?? 0);
          if (lastCurrent > Number(newer.span.first_seq)) {
            this.report({
              invariant: "no_double_execution",
              kind: "late_write_accepted",
              sessionId: older.attempt!.session_id,
              turnId,
              detail: `attempt ${older.span.attempt_id} (generation ${older.attempt!.generation}) committed a current event at sequence ${lastCurrent}, after attempt ${newer.span.attempt_id} (generation ${newer.attempt!.generation}) started at sequence ${newer.span.first_seq}`,
              evidence: { older, newer },
            });
          }
        }
      }
    }
  }

  private async attempts(ids: string[], since: Date): Promise<AttemptRow[]> {
    return await this.attemptRows(ids, since);
  }

  /**
   * Two committed replies for one message. A reply committed by an attempt
   * that was then interrupted before the turn settled (pause, lease loss,
   * worker death), followed by a newer attempt's reply, is a turn that re-ran.
   * When the interrupted attempt's reply reached the turn's conversation
   * history, the recovered attempt must settle the turn with it
   * (apps/worker/src/activities/agent-turn/claim.ts), so a re-run is a
   * violation (`rerun_after_committed_reply`). A reply's history items commit
   * in the same transaction as its `agent.message.completed`
   * (apps/worker/src/activities/agent-turn/history-sink.ts), so a shown reply
   * missing from history is a violation too (`rerun_before_reply_history`).
   * Anything else is `reply_committed_twice`.
   */
  private async reportDoubleReply(
    key: string,
    sessionId: string,
    turnId: string,
    replies: ReplyRow[],
    attemptById: Map<string, AttemptRow>,
    attemptsByTurn: Map<string, AttemptRow[]>,
    from: number,
    to: number,
  ): Promise<void> {
    const ordered = [...replies].sort((a, b) => Number(a.sequence) - Number(b.sequence));
    const nonces = new Set(ordered.map((reply) => /ACK \S+ (\S+)/u.exec(reply.text)?.[1]));
    const generationOf = (reply: ReplyRow) =>
      reply.attempt_id ? (attemptById.get(reply.attempt_id)?.generation ?? 0) : 0;
    // The replying turn: the message's own turn, or for a timer message the
    // turn its timer woke.
    const replyTurns = new Set(ordered.map((reply) => reply.turn_id));
    const replyTurnId = replyTurns.size === 1 ? ordered[0]!.turn_id : turnId;
    const rerun = ordered.every((reply, index) => {
      const attempt = reply.attempt_id ? attemptById.get(reply.attempt_id) : undefined;
      if (!attempt || replyTurns.size !== 1) return false;
      if (index === ordered.length - 1) return true;
      return (
        attempt.outcome !== "completed" && generationOf(ordered[index + 1]!) > attempt.generation
      );
    });
    if (!rerun && replyTurns.size === 2) {
      const wake = await this.armedWaitWake(ordered[ordered.length - 1]!.turn_id);
      if (wake?.failed) {
        this.report({
          invariant: "no_double_execution",
          kind: "wait_timeout_after_failed_wait",
          key,
          sessionId,
          turnId: wake.wakeTurnId,
          detail: `message ${key} was answered by turn ${ordered[0]!.turn_id} and again by turn ${wake.wakeTurnId}, which the wait_for_input timeout of turn ${wake.waitTurnId} woke; that turn's wait call returned an error to the model (${wake.output.slice(0, 120)}), yet the wait it had armed stayed set and fired`,
          from,
          to,
          evidence: { replies: ordered, wake },
          known: "a wait whose tool call failed for the model still fires",
        });
        return;
      }
      if (wake) {
        this.report({
          invariant: "no_double_execution",
          kind: "wait_timeout_after_recovered_wait",
          key,
          sessionId,
          turnId: wake.wakeTurnId,
          detail: `message ${key} was answered by turn ${ordered[0]!.turn_id} and again by turn ${wake.wakeTurnId}, which the wait_for_input timeout of turn ${wake.waitTurnId} woke; that turn's wait call succeeded, the attempt was then interrupted before the turn ended, and the recovered attempt ran the model again from the committed wait (${wake.output.slice(0, 120)}) and answered, while the wait stayed set and fired`,
          from,
          to,
          evidence: { replies: ordered, wake },
          known: "a turn recovered after its wait was armed answers, and the wait still fires",
        });
        return;
      }
    }
    const reasons = rerun ? await this.recoveryReasons(replyTurnId) : [];
    const answeredInHistory = rerun
      ? await this.repliesInHistory(
          replyTurnId,
          ordered.slice(0, -1).map((reply) => /ACK \S+ (\S+)/u.exec(reply.text)?.[1] ?? ""),
        )
      : false;
    const kind = !rerun
      ? "reply_committed_twice"
      : answeredInHistory
        ? "rerun_after_committed_reply"
        : "rerun_before_reply_history";
    this.report({
      invariant: "no_double_execution",
      kind,
      key,
      sessionId,
      turnId: replyTurnId,
      detail: `message ${key} has ${nonces.size} committed replies from turns ${[...new Set(ordered.map((reply) => reply.turn_id))].join(", ")} and attempts ${[...new Set(ordered.map((reply) => reply.attempt_id))].join(", ")}${rerun ? ` (the first attempt was interrupted after committing its reply: ${reasons.join(", ") || "no recovery event"})` : ""}`,
      from,
      to,
      evidence: {
        replies: ordered,
        attempts: attemptsByTurn.get(replyTurnId) ?? [],
        reasons,
        answeredInHistory,
      },
    });
  }

  /** Whether any of these replies (by nonce) is in the turn's conversation history. */
  private async repliesInHistory(turnId: string, nonces: string[]): Promise<boolean> {
    const wanted = nonces.filter((nonce) => nonce.length > 0);
    if (wanted.length === 0) return false;
    const rows = await this.sql<Array<{ found: boolean }>>`
      select exists (
        select 1 from session_history_items
        where turn_id = ${turnId}::uuid
          and item_ordered::text like any (${wanted.map((nonce) => `%${nonce}%`)}::text[])
      ) as found`;
    return rows[0]?.found === true;
  }

  private async recoveryReasons(turnId: string): Promise<string[]> {
    const rows = await this.sql<Array<{ reason: string | null }>>`
      select payload->>'reason' as reason from session_events
      where turn_id = ${turnId}::uuid and type = 'turn.recovery.requested' order by sequence`;
    return rows.map((row) => row.reason ?? "unknown");
  }

  /**
   * The turn completed as a budget stop whose detail is a database error:
   * `ensureRunAllowedBetweenModelCalls`
   * (apps/worker/src/activities/agent-turn/admission.ts) used to wrap every
   * error of the credit check except an unreadable usage limit in
   * `BudgetExhaustedError`, so a connection reset during that check completed
   * the turn with `segmentLimit: budget_exhausted` and no reply (seeds 941
   * and 942). It now wraps only refusals; this detects a regression. Returns
   * the stop's detail, or null.
   */
  private async infrastructureBudgetStop(turnId: string): Promise<string | null> {
    const rows = await this.sql<Array<{ detail: string | null }>>`
      select payload->>'detail' as detail from session_events
      where turn_id = ${turnId}::uuid and type = 'turn.completed'
        and payload->>'segmentLimit' = 'budget_exhausted'
      order by sequence desc limit 1`;
    const detail = rows[0]?.detail ?? null;
    return detail && /^Database transaction|database|connection|ECONNRESET|terminat/iu.test(detail)
      ? detail
      : null;
  }

  /**
   * The same stop on a turn that a timer of `waitTurnId` woke: the timer
   * message's own turn completed normally, and the wake turn that should
   * have answered after the timer was the one stopped.
   */
  private async timerWakeBudgetStop(
    waitTurnId: string,
  ): Promise<{ wakeTurnId: string; detail: string } | null> {
    const wakes = await this.sql<Array<{ turn_id: string }>>`
      select distinct delivered_turn_id::text as turn_id from session_system_updates
      where source_id::text = ${waitTurnId} and kind = 'session_wait_timeout'
        and delivered_turn_id is not null`;
    for (const wake of wakes) {
      const detail = await this.infrastructureBudgetStop(wake.turn_id);
      if (detail) return { wakeTurnId: wake.turn_id, detail };
    }
    return null;
  }

  /**
   * The turn was woken by an agent wait's timeout, and the turn that armed
   * that wait either saw its wait_for_input call fail (`failed`: an
   * interrupted attempt's "side-effect outcome is unknown", or a failed write
   * whose commit landed), or saw it succeed and was then recovered (its
   * attempt was interrupted after the call and the next attempt re-ran the
   * model from the committed history instead of ending the turn).
   * The wait stays armed by design (it belongs to the logical turn), so the
   * session wakes once more after the turn already answered.
   */
  private async armedWaitWake(
    turnId: string,
  ): Promise<{ wakeTurnId: string; waitTurnId: string; output: string; failed: boolean } | null> {
    const rows = await this.sql<Array<{ wait_turn_id: string; output: string; failed: boolean }>>`
      select u.source_id::text as wait_turn_id, (o.payload->'output')::text as output,
        coalesce(o.payload->'output'->>'isError' = 'true', false) as failed
      from session_system_updates u
      join session_events o on o.turn_id::text = u.source_id::text
        and o.type = 'agent.toolCall.output'
      join session_events c on c.turn_id = o.turn_id and c.type = 'agent.toolCall.created'
        and c.payload->>'id' = o.payload->>'id' and c.payload->'raw'->>'name' like '%wait_for_input'
      where u.delivered_turn_id = ${turnId}::uuid and u.kind = 'session_wait_timeout'
        and (o.payload->'output'->>'isError' = 'true' or exists (
          select 1 from session_events r where r.turn_id = o.turn_id
            and r.type = 'turn.recovery.requested' and r.sequence > o.sequence))
      order by failed desc
      limit 1`;
    const row = rows[0];
    return row
      ? {
          wakeTurnId: turnId,
          waitTurnId: row.wait_turn_id,
          output: String(row.output ?? ""),
          failed: row.failed,
        }
      : null;
  }

  /** Agent waits with a deadline that no later turn followed yet. */
  private async openWaits(
    ids: string[],
  ): Promise<
    Array<{ session_id: string; turn_id: string | null; sequence: string; deadline: number }>
  > {
    const rows = await this.sql<
      Array<{ session_id: string; turn_id: string | null; sequence: string; deadline: Date }>
    >`
      select w.session_id::text, w.turn_id::text, w.sequence::text,
        (w.payload->>'deadlineAt')::timestamptz as deadline
      from session_events w
      where w.session_id = any(${ids}::uuid[]) and w.type = 'session.wait.started'
        and w.payload->>'deadlineAt' is not null
        and not exists (
          select 1 from session_events n
          where n.session_id = w.session_id and n.sequence > w.sequence and n.type = 'turn.started')`;
    return rows.map((row) => ({ ...row, deadline: row.deadline.getTime() }));
  }

  /** The latest deadline of a wait that has not woken its session yet. */
  async openWaitDeadline(): Promise<number> {
    const ids = this.sessionIds();
    if (ids.length === 0) return 0;
    return Math.max(0, ...(await this.openWaits(ids)).map((wait) => wait.deadline));
  }

  /**
   * When pg-boss may first retry the active job that expires last: a step
   * held by a killed worker is retried only after its own expiry (Temporal's
   * start-to-close) or, for a heartbeating step, its heartbeat timeout, so
   * the settle bound runs from there.
   */
  async activeJobExpiry(): Promise<number> {
    const [row] = await this.sql<Array<{ expires: Date | null }>>`
      select max(least(
        started_on + make_interval(secs => expire_seconds),
        coalesce(heartbeat_on, started_on) + make_interval(secs => coalesce(heartbeat_seconds, expire_seconds))
      )) as expires
      from opengeni_jobs.job where state = 'active'`;
    return row?.expires ? new Date(row.expires).getTime() : 0;
  }

  /**
   * Accepted run-once jobs that must still run: not the ones whose time passed
   * before the API answered (see `once_due_before_saved`).
   */
  private expectedOnceJobs(): Array<SentMessage & { taskId: string; runAt: number }> {
    return this.workload.messages.flatMap((job) =>
      job.via === "job" &&
      job.outcome === "accepted" &&
      job.taskId !== undefined &&
      job.runAt !== undefined &&
      job.runAt - (job.respondedAt ?? job.sentAt) > ONCE_SAVE_MARGIN_MS
        ? [{ ...job, taskId: job.taskId, runAt: job.runAt }]
        : [],
    );
  }

  /** The latest time an accepted run-once job is due. */
  onceJobDeadline(): number {
    return Math.max(0, ...this.expectedOnceJobs().map((job) => job.runAt));
  }

  private async attemptRows(ids: string[], since: Date): Promise<AttemptRow[]> {
    return await this.sql<AttemptRow[]>`
      select a.id::text, a.turn_id::text, a.session_id::text, a.execution_generation::int as generation,
        a.state, a.outcome, a.temporal_workflow_run_id as run_id, a.temporal_activity_id as activity_id,
        a.started_at, a.closed_at
      from session_turn_attempts a join session_turns t on t.id = a.turn_id
      where a.session_id = any(${ids}::uuid[])
        and (t.finished_at is null or t.finished_at >= ${since})`;
  }

  /**
   * Work that has not settled: non-terminal turns older than `olderThanMs`,
   * orchestrator leases, timers and dispatches overdue by that much, due
   * outbox rows and unfinished jobs. Returns the findings (also reported when
   * `final`).
   */
  async checkStuck(olderThanMs: number, final: boolean): Promise<Violation[]> {
    const ids = this.sessionIds();
    const findings: Violation[] = [];
    const cutoff = new Date(Date.now() - olderThanMs);
    // A run-once job that has not run yet is pending work while settling
    // (`olderThanMs` 0); checkFinal reports one that never ran. Read before the
    // turns and jobs below, which hold the work once the run exists.
    const onceJobs = olderThanMs === 0 && !final ? this.expectedOnceJobs() : [];
    if (onceJobs.length > 0) {
      const runs = await this.sql<Array<{ task_id: string; status: string }>>`
        select task_id::text, status from scheduled_task_runs
        where task_id = any(${onceJobs.map((job) => job.taskId)}::uuid[])`;
      const started = new Set(
        runs.filter((run) => run.status !== "queued").map((run) => run.task_id),
      );
      for (const job of onceJobs) {
        if (started.has(job.taskId)) continue;
        findings.push({
          invariant: "no_stuck_work",
          kind: "once_job_pending",
          key: job.key,
          sessionId: job.sessionId ?? undefined,
          detail: `job ${job.key} (once scheduled task ${job.taskId}) is due at ${new Date(job.runAt).toISOString()} and has not run yet`,
          from: job.runAt,
          to: Date.now(),
        });
      }
    }
    if (ids.length > 0) {
      const turns = await this.sql<TurnRow[]>`
        select id::text, session_id::text, trigger_event_id::text, status, source, created_at, finished_at, cancel_reason
        from session_turns where session_id = any(${ids}::uuid[])
          and status not in ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
          and created_at < ${cutoff}`;
      for (const turn of turns) {
        // While faults run, a turn of a session the workload just paused may
        // legitimately wait; once settling (`olderThanMs` 0) every turn must end.
        if (
          !final &&
          olderThanMs > 0 &&
          this.interrupted(turn.session_id, turn.created_at.getTime(), Date.now())
        ) {
          continue;
        }
        findings.push({
          invariant: "no_stuck_work",
          kind: "turn_not_settled",
          sessionId: turn.session_id,
          turnId: turn.id,
          detail: `turn ${turn.id} is still ${turn.status} ${Math.round((Date.now() - turn.created_at.getTime()) / 1000)} s after it was queued`,
          from: turn.created_at.getTime(),
          to: Date.now(),
        });
      }
      // Agent waits (durable timers): a wait whose deadline passed must have
      // woken the session (a later turn started). One still ahead is pending
      // work while settling (`olderThanMs` 0), not a finding.
      for (const wait of await this.openWaits(ids)) {
        const overdue = wait.deadline < cutoff.getTime();
        if (!overdue && !(olderThanMs === 0 && !final)) continue;
        findings.push({
          invariant: "no_stuck_work",
          kind: overdue ? "timer_overdue" : "timer_pending",
          sessionId: wait.session_id,
          turnId: wait.turn_id ?? undefined,
          detail: overdue
            ? `the wait started at sequence ${wait.sequence} was due ${new Date(wait.deadline).toISOString()} (${Math.round((Date.now() - wait.deadline) / 1000)} s ago) and never woke the session`
            : `a wait is due at ${new Date(wait.deadline).toISOString()}`,
          from: wait.deadline,
          to: Date.now(),
        });
      }
    }
    const sessions = await this.sql<
      Array<{
        session_id: string;
        backend: string;
        lease_owner: string | null;
        lease_expires_at: Date | null;
        next_wake_at: string | null;
        epoch: string;
      }>
    >`
      select session_id::text, backend, lease_owner, lease_expires_at, next_wake_at::text, epoch::text
      from orchestrator_sessions
      where (lease_owner is not null and lease_expires_at < ${cutoff})
         or (next_wake_at is not null and next_wake_at <> 'infinity' and next_wake_at < ${cutoff})`;
    for (const row of sessions) {
      findings.push({
        invariant: "no_stuck_work",
        kind: row.lease_owner ? "session_lease_not_taken_over" : "session_timer_overdue",
        sessionId: row.session_id,
        detail: `orchestrator session ${row.session_id} (${row.backend}, epoch ${row.epoch}): lease ${row.lease_owner ?? "none"} until ${row.lease_expires_at?.toISOString() ?? "-"}, next wake ${row.next_wake_at ?? "-"}`,
        evidence: row,
      });
    }
    const dispatches = await this.sql<
      Array<{ id: string; session_id: string; state: string; worker_lease_owner: string | null }>
    >`
      select id::text, session_id::text, state, worker_lease_owner from orchestrator_turn_dispatches
      where outcome_processed_at is null and queued_at < ${cutoff}`;
    for (const row of dispatches) {
      findings.push({
        invariant: "no_stuck_work",
        kind: "dispatch_not_processed",
        sessionId: row.session_id,
        detail: `turn dispatch ${row.id} is ${row.state} (worker ${row.worker_lease_owner ?? "none"}) and its outcome was never processed`,
        evidence: row,
      });
    }
    const outbox = await this.sql<Array<{ count: string }>>`
      select count(*)::text from session_workflow_wake_outbox
      where coalesce(delivered_revision, 0) < wake_revision and next_attempt_at < ${cutoff}`.catch(
      () => [] as Array<{ count: string }>,
    );
    if (Number(outbox[0]?.count ?? 0) > 0) {
      findings.push({
        invariant: "no_stuck_work",
        kind: "wake_outbox_not_delivered",
        detail: `${outbox[0]!.count} wake outbox rows are overdue`,
      });
    }
    const jobs = await this.sql<Array<{ name: string; state: string; count: string }>>`
      select name, state::text, count(*)::text from opengeni_jobs.job
      where state in ('created', 'retry', 'active') and created_on < ${cutoff}
        and start_after < ${cutoff}
      group by 1, 2`.catch(() => [] as Array<{ name: string; state: string; count: string }>);
    for (const row of jobs) {
      findings.push({
        invariant: "no_stuck_work",
        kind: "job_not_settled",
        detail: `${row.count} pg-boss jobs of ${row.name} are still ${row.state}`,
        evidence: row,
      });
    }
    // Workspace moves (docs/postgres-orchestrator.md §3.1). While settling
    // (`olderThanMs` 0) every unsettled move is pending work; while faults
    // run, a move is late only once it could settle for `olderThanMs`. A move
    // to Postgres keeps effective_at 'infinity' until every live process has
    // acknowledged it; such a move counts from its request.
    const settleableSince = this.options.movesSettleableSince?.() ?? 0;
    const movesCheckable =
      olderThanMs === 0 || (settleableSince !== null && settleableSince < cutoff.getTime());
    type MoveRow = {
      workspace_id: string;
      engine: string;
      requested_at: string;
      effective_at: string;
    };
    const moves = !movesCheckable
      ? []
      : await this.sql<MoveRow[]>`
      select workspace_id::text, engine, requested_at::text, effective_at::text
      from orchestrator_workspace_engines
      where state <> 'settled'
        and (${olderThanMs === 0}
          or coalesce(nullif(effective_at, 'infinity'::timestamptz), requested_at) < ${cutoff})`.catch(
          () => [] as MoveRow[],
        );
    for (const row of moves) {
      findings.push({
        invariant: "no_stuck_work",
        kind: "workspace_move_not_settled",
        detail: `workspace ${row.workspace_id}'s move to ${row.engine} (requested ${row.requested_at}, effective ${row.effective_at}) has not settled`,
        evidence: row,
      });
    }
    if (final) for (const finding of findings) this.report(finding);
    return findings;
  }

  /** Report a stuck-work repair that no fault explains. */
  reportRepairWithoutFault(entry: {
    kind: string;
    action: string;
    reason?: string;
    at: number;
    overdueMs: number;
    proc: string;
    cause: string;
    ids: Record<string, string>;
    blamed: unknown[];
  }): void {
    this.report({
      invariant: "no_repair_without_fault",
      kind: `stuck_repair_${entry.kind}`,
      sessionId: entry.ids.session,
      key: `${entry.proc}@${entry.at}`,
      detail: `the stuck-work checker on ${entry.proc} found ${entry.kind} (action ${entry.action}${entry.reason ? `, ${entry.reason}` : ""}, overdue ${entry.overdueMs} ms) with ${entry.cause === "operation" ? "only an operation (flip or move)" : "no fault"} nearby: ${JSON.stringify(entry.ids)}`,
      from: entry.at - entry.overdueMs,
      to: entry.at,
      evidence: entry,
    });
  }

  /** The full check over everything the workload did. */
  async checkFinal(): Promise<CheckStats> {
    const ids = this.sessionIds();
    const ledger = readLedger(this.ledgerDir);
    const windows = faultWindows(this.timeline.events);
    const stats: CheckStats = {
      messagesAccepted: 0,
      messagesUnknown: 0,
      messagesRejected: 0,
      turns: 0,
      turnsByStatus: {},
      attempts: 0,
      retriedTurns: 0,
      committedReplies: 0,
      lateRejectedEvents: 0,
      timerTurns: 0,
      modelCalls: 0,
      abandonedModelCalls: 0,
      zombieModelCalls: 0,
      jobsAccepted: 0,
      jobsDispatched: 0,
      jobsSkippedPaused: 0,
    };
    if (ids.length === 0) return stats;
    const messages = await this.sql<MessageRow[]>`
      select id::text, session_id::text, sequence::text, occurred_at as at, payload->>'text' as text
      from session_events where session_id = any(${ids}::uuid[]) and type = 'user.message'`;
    const turns = await this.sql<TurnRow[]>`
      select id::text, session_id::text, trigger_event_id::text, status, source, created_at, finished_at, cancel_reason
      from session_turns where session_id = any(${ids}::uuid[])`;
    const attempts = await this.attempts(ids, new Date(0));
    const replies = await this.sql<ReplyRow[]>`
      select session_id::text, turn_id::text, turn_attempt_id::text as attempt_id, sequence::text,
        turn_association as association, payload->>'text' as text
      from session_events where session_id = any(${ids}::uuid[])
        and type = 'agent.message.completed' and payload->>'text' like '%ACK %'`;
    const lateRejected = await this.sql<Array<{ count: string }>>`
      select count(*)::text from session_events
      where session_id = any(${ids}::uuid[]) and turn_association = 'late_rejected'`;
    stats.lateRejectedEvents = Number(lateRejected[0]?.count ?? 0);

    const attemptById = new Map(attempts.map((row) => [row.id, row]));
    const attemptsByTurn = new Map<string, AttemptRow[]>();
    for (const attempt of attempts) {
      const list = attemptsByTurn.get(attempt.turn_id) ?? [];
      list.push(attempt);
      attemptsByTurn.set(attempt.turn_id, list);
    }
    stats.attempts = attempts.length;
    stats.retriedTurns = [...attemptsByTurn.values()].filter((list) => list.length > 1).length;
    stats.turns = turns.length;
    for (const turn of turns)
      stats.turnsByStatus[turn.status] = (stats.turnsByStatus[turn.status] ?? 0) + 1;

    // --- acceptance: accepted messages exist exactly once -----------------
    const messagesByKey = new Map<string, MessageRow[]>();
    for (const row of messages) {
      const directive = parseDirective(row.text ?? "");
      if (!directive) continue;
      const list = messagesByKey.get(directive.key) ?? [];
      list.push(row);
      messagesByKey.set(directive.key, list);
    }
    const sent = new Map(this.workload.messages.map((message) => [message.key, message]));
    for (const message of this.workload.messages) {
      if (message.outcome === "accepted") stats.messagesAccepted += 1;
      else if (message.outcome === "unknown") stats.messagesUnknown += 1;
      else stats.messagesRejected += 1;
      const rows = messagesByKey.get(message.key) ?? [];
      if (message.outcome === "accepted" && rows.length === 0 && message.via !== "job") {
        this.report({
          invariant: "no_lost_turn",
          kind: "accepted_message_missing",
          key: message.key,
          sessionId: message.sessionId ?? undefined,
          detail: `message ${message.key} was answered ${message.status} by ${message.api} but no user.message event exists`,
          from: message.sentAt,
        });
      }
      if (rows.length > 1) {
        this.report({
          invariant: "no_double_execution",
          kind: "message_accepted_twice",
          key: message.key,
          sessionId: message.sessionId ?? undefined,
          detail: `message ${message.key} has ${rows.length} user.message events (idempotent retry accepted twice)`,
          from: message.sentAt,
          evidence: rows,
        });
      }
    }

    // --- turns per accepted message ---------------------------------------
    const turnsByTrigger = new Map<string, TurnRow[]>();
    for (const turn of turns) {
      if (!turn.trigger_event_id) continue;
      const list = turnsByTrigger.get(turn.trigger_event_id) ?? [];
      list.push(turn);
      turnsByTrigger.set(turn.trigger_event_id, list);
    }
    const repliesByKey = new Map<string, ReplyRow[]>();
    for (const reply of replies) {
      if (reply.association === "late_rejected" || reply.association === "duplicate") continue;
      const match = /ACK (\S+) (\S+)/u.exec(reply.text);
      if (!match) continue;
      const list = repliesByKey.get(match[1]!) ?? [];
      list.push(reply);
      repliesByKey.set(match[1]!, list);
    }
    const turnById = new Map(turns.map((turn) => [turn.id, turn]));
    for (const [key, rows] of messagesByKey) {
      const message = rows[0]!;
      const directive = parseDirective(message.text)!;
      const workloadMessage = sent.get(key);
      const messageTurns = turnsByTrigger.get(message.id) ?? [];
      const from = message.at.getTime();
      if (messageTurns.length === 0) {
        this.report({
          invariant: "no_lost_turn",
          kind: "message_without_turn",
          key,
          sessionId: message.session_id,
          detail: `accepted message ${key} (event ${message.id}) has no turn`,
          from,
        });
        continue;
      }
      if (messageTurns.length > 1) {
        this.report({
          invariant: "no_double_execution",
          kind: "message_with_two_turns",
          key,
          sessionId: message.session_id,
          detail: `message ${key} has ${messageTurns.length} turns: ${messageTurns.map((turn) => `${turn.id}=${turn.status}`).join(", ")}`,
          from,
          evidence: messageTurns,
        });
      }
      const turn = messageTurns[0]!;
      const to = turn.finished_at?.getTime() ?? Date.now();
      const interrupted = this.interrupted(message.session_id, from, to);
      if (!TERMINAL.has(turn.status)) {
        this.report({
          invariant: "no_stuck_work",
          kind: "turn_not_settled",
          key,
          sessionId: message.session_id,
          turnId: turn.id,
          detail: `the turn of accepted message ${key} is still ${turn.status} after the settle phase`,
          from,
        });
      } else if (turn.status === "cancelled" && interrupted) {
        // A pause or cancel the workload sent: a legitimate end.
      } else if (turn.status !== "completed") {
        this.report({
          invariant: "no_lost_turn",
          kind: `turn_${turn.status}`,
          key,
          sessionId: message.session_id,
          turnId: turn.id,
          detail: `turn ${turn.id} of message ${key} ended ${turn.status}${turn.cancel_reason ? ` (${turn.cancel_reason})` : ""} without a pause or cancel from the workload`,
          from,
          to,
          evidence: { turn, attempts: attemptsByTurn.get(turn.id) ?? [] },
        });
      }
      const keyReplies = repliesByKey.get(key) ?? [];
      const nonces = new Set(keyReplies.map((reply) => /ACK \S+ (\S+)/u.exec(reply.text)![1]!));
      stats.committedReplies += nonces.size;
      const replyTurns = new Set(keyReplies.map((reply) => reply.turn_id));
      for (const replyTurn of replyTurns) {
        if (replyTurn !== turn.id) stats.timerTurns += 1;
      }
      if (nonces.size > 1) {
        await this.reportDoubleReply(
          key,
          message.session_id,
          turn.id,
          keyReplies,
          attemptById,
          attemptsByTurn,
          from,
          to,
        );
      }
      const replyExpected =
        turn.status === "completed" && !(directive.kind === "wait" && interrupted);
      if (replyExpected && nonces.size === 0) {
        // Fixed: a database error in the check is no longer a budget stop,
        // so this kind is a failure again (no longer known).
        const ownStop = await this.infrastructureBudgetStop(turn.id);
        const wakeStop =
          ownStop === null && directive.kind === "wait"
            ? await this.timerWakeBudgetStop(turn.id)
            : null;
        const stop = ownStop ?? wakeStop?.detail ?? null;
        const stoppedTurnId = wakeStop?.wakeTurnId ?? turn.id;
        if (stop) {
          this.report({
            invariant: "no_lost_turn",
            kind: "completed_as_budget_exhausted",
            key,
            sessionId: message.session_id,
            turnId: stoppedTurnId,
            detail: `turn ${stoppedTurnId}${wakeStop ? ` (woken by the timer of message ${key})` : ` of message ${key}`} was completed with segmentLimit budget_exhausted and no reply because a database error in the between-calls credit check ("${stop}") was treated as a budget stop`,
            from,
            to,
            evidence: {
              turn,
              attempts: attemptsByTurn.get(stoppedTurnId) ?? [],
              detail: stop,
              ...(wakeStop ? { wakeTurnId: wakeStop.wakeTurnId } : {}),
            },
          });
          continue;
        }
        this.report({
          invariant: "no_lost_turn",
          kind: directive.kind === "wait" ? "timer_never_answered" : "completed_without_reply",
          key,
          sessionId: message.session_id,
          turnId: turn.id,
          detail:
            directive.kind === "wait"
              ? `timer message ${key} (wait ${directive.waitSeconds} s) completed its turn but no turn ever answered after the timer`
              : `turn ${turn.id} of message ${key} completed without committing its reply`,
          from,
          to,
          evidence: { turn, attempts: attemptsByTurn.get(turn.id) ?? [] },
        });
      }
      // Every committed reply was produced under the attempt that committed it.
      for (const reply of keyReplies) {
        const nonce = /ACK \S+ (\S+)/u.exec(reply.text)![1]!;
        const call = ledger.find(
          (entry) => entry.ev === "model.start" && entry.key === key && entry.nonce === nonce,
        );
        const attempt = reply.attempt_id ? attemptById.get(reply.attempt_id) : undefined;
        if (!call) {
          this.report({
            invariant: "no_double_execution",
            kind: "reply_without_model_call",
            key,
            sessionId: reply.session_id,
            turnId: reply.turn_id,
            detail: `committed reply nonce ${nonce} has no model call in the ledger`,
          });
        } else if (
          attempt?.activity_id &&
          call.activityId &&
          attempt.activity_id !== call.activityId
        ) {
          this.report({
            invariant: "no_double_execution",
            kind: "reply_from_other_attempt",
            key,
            sessionId: reply.session_id,
            turnId: reply.turn_id,
            detail: `reply nonce ${nonce} was committed under attempt ${attempt.id} (activity ${attempt.activity_id}) but produced by activity ${call.activityId} on ${call.proc}`,
            evidence: { call, attempt },
          });
        }
      }
      void workloadMessage;
      void turnById;
    }

    // --- jobs: each accepted job runs once and its turn answers once -------
    const jobs = this.workload.messages.filter(
      (message) => message.via === "job" && message.taskId,
    );
    const runs = jobs.length
      ? await this.sql<
          Array<{
            id: string;
            task_id: string;
            status: string;
            error: string | null;
            trigger_event_id: string | null;
            created_at: Date;
          }>
        >`select id::text, task_id::text, status, error, trigger_event_id::text, created_at
          from scheduled_task_runs where task_id = any(${jobs.map((job) => job.taskId!)}::uuid[])`
      : [];
    // When each task and its schedule were saved, against its run-once
    // time. The API saves the task row first and registers its schedule
    // (scheduled_task_orchestration) after, so a slow create can register
    // the schedule long after the row.
    const saved = jobs.length
      ? await this.sql<
          Array<{
            id: string;
            created_at: Date;
            schedule_saved_at: Date | null;
            run_at: Date | null;
          }>
        >`
          select t.id::text, t.created_at, o.created_at as schedule_saved_at,
            case when t.schedule->>'type' = 'once' then (t.schedule->>'runAt')::timestamptz end as run_at
          from scheduled_tasks t
          left join scheduled_task_orchestration o on o.task_id = t.id
          where t.id = any(${jobs.map((job) => job.taskId!)}::uuid[])`
      : [];
    const savedById = new Map(saved.map((row) => [row.id, row]));
    for (const job of jobs) {
      if (job.outcome !== "accepted") continue;
      stats.jobsAccepted += 1;
      const jobRuns = runs.filter((run) => run.task_id === job.taskId);
      const from = job.sentAt;
      if (jobRuns.length === 0) {
        // A run-once time that passed before the create was answered (slow
        // under faults) is discarded, as Temporal discards a nominal time
        // before a schedule's creation; the API accepts any runAt. Reported
        // as a known finding with its margin. The schedule row can be
        // re-created later by a handover, so only the client's view counts.
        const task = job.taskId ? savedById.get(job.taskId) : undefined;
        const runAtMs = job.runAt ?? task?.run_at?.getTime() ?? null;
        const answeredAtMs = job.respondedAt ?? task?.created_at.getTime() ?? null;
        const marginMs = runAtMs !== null && answeredAtMs !== null ? runAtMs - answeredAtMs : null;
        const timing = {
          task,
          runAt: runAtMs === null ? null : new Date(runAtMs).toISOString(),
          answeredAt: answeredAtMs === null ? null : new Date(answeredAtMs).toISOString(),
          taskSavedToRunAtMs: runAtMs !== null && task ? runAtMs - task.created_at.getTime() : null,
          scheduleSavedToRunAtMs:
            runAtMs !== null && task?.schedule_saved_at
              ? runAtMs - task.schedule_saved_at.getTime()
              : null,
        };
        if (marginMs !== null && marginMs <= ONCE_SAVE_MARGIN_MS) {
          this.report({
            invariant: "no_lost_turn",
            kind: "once_due_before_saved",
            key: job.key,
            sessionId: job.sessionId ?? undefined,
            detail: `job ${job.key} (once scheduled task ${job.taskId}) never ran: its runAt was ${marginMs} ms after the API answered the create (slow create under faults), so the schedule discarded it`,
            from,
            evidence: timing,
            known: "a run-once time that passed before its schedule was saved is dropped",
          });
          continue;
        }
        this.report({
          invariant: "no_lost_turn",
          kind: "job_never_ran",
          key: job.key,
          sessionId: job.sessionId ?? undefined,
          detail: `job ${job.key} (${job.schedule} scheduled task ${job.taskId}) was accepted but never ran${marginMs !== null ? ` (runAt ${marginMs} ms after the API answered)` : ""}`,
          from,
          evidence: timing,
        });
        continue;
      }
      if (jobRuns.length > 1) {
        this.report({
          invariant: "no_double_execution",
          kind: "job_ran_twice",
          key: job.key,
          sessionId: job.sessionId ?? undefined,
          detail: `job ${job.key} (${job.schedule} scheduled task ${job.taskId}) ran ${jobRuns.length} times: ${jobRuns.map((run) => run.status).join(", ")}`,
          from,
          evidence: jobRuns,
        });
      }
      const run = jobRuns[0]!;
      // A scheduled turn (or its pending system update) can wait in its
      // session's queue behind other messages for minutes; when it was
      // cancelled, any later pause or cancel of the session explains it
      // (seed 8501, s828.7: pending for 131 s behind six messages, then the
      // workload cancelled the session).
      const interruptedUntil =
        run.status === "skipped" &&
        (run.error === "scheduled_turn_cancelled" || run.error === "scheduled_update_cancelled")
          ? Date.now()
          : run.created_at.getTime() + 120_000;
      const interrupted = job.sessionId
        ? this.interrupted(job.sessionId, from, interruptedUntil)
        : false;
      if (run.status === "skipped" && interrupted) {
        stats.jobsSkippedPaused += 1;
        continue;
      }
      if (!["dispatched", "succeeded", "completed"].includes(run.status)) {
        this.report({
          invariant:
            run.status === "queued" || run.status === "running" ? "no_stuck_work" : "no_lost_turn",
          kind: `job_run_${run.status}`,
          key: job.key,
          sessionId: job.sessionId ?? undefined,
          detail: `job ${job.key} run ${run.id} ended ${run.status}${run.error ? ` (${run.error})` : ""}`,
          from,
          evidence: run,
        });
        continue;
      }
      stats.jobsDispatched += 1;
      const keyReplies = repliesByKey.get(job.key) ?? [];
      const nonces = new Set(keyReplies.map((reply) => /ACK \S+ (\S+)/u.exec(reply.text)![1]!));
      stats.committedReplies += nonces.size;
      const replyTurn = keyReplies[0] ? turnById.get(keyReplies[0].turn_id) : undefined;
      if (nonces.size === 0) {
        if (!(job.sessionId && this.interrupted(job.sessionId, from, Date.now()))) {
          this.report({
            invariant: "no_lost_turn",
            kind: "job_without_reply",
            key: job.key,
            sessionId: job.sessionId ?? undefined,
            detail: `job ${job.key} run ${run.id} was dispatched but no turn ever answered it`,
            from,
            evidence: run,
          });
        }
      } else if (nonces.size > 1) {
        await this.reportDoubleReply(
          job.key,
          job.sessionId ?? "",
          replyTurn?.id ?? keyReplies[0]!.turn_id,
          keyReplies,
          attemptById,
          attemptsByTurn,
          from,
          Date.now(),
        );
      } else if (replyTurn && replyTurn.status !== "completed") {
        this.report({
          invariant: "no_lost_turn",
          kind: `job_turn_${replyTurn.status}`,
          key: job.key,
          sessionId: job.sessionId ?? undefined,
          turnId: replyTurn.id,
          detail: `the turn that answered job ${job.key} ended ${replyTurn.status}`,
          from,
        });
      }
    }

    // --- model calls: overlap only under lease-costing faults -------------
    const calls = new Map<string, { start: LedgerEntry; end?: LedgerEntry }>();
    for (const entry of ledger) {
      if (!entry.nonce) continue;
      const callKey = `${entry.key ?? ""} ${entry.nonce}`;
      if (entry.ev === "model.start") calls.set(callKey, { start: entry });
      else if (entry.ev === "model.end" || entry.ev === "model.abandon") {
        const call = calls.get(callKey);
        if (call) call.end = entry;
      }
    }
    const deaths = this.timeline.events.filter(
      (event) => event.kind === "process.exit" || event.kind === "process.crash",
    );
    const endOf = (call: { start: LedgerEntry; end?: LedgerEntry }) =>
      call.end?.t ??
      deaths.find((event) => event.pid === call.start.pid && event.t >= call.start.t)?.t ??
      Number.POSITIVE_INFINITY;
    const faulted = (proc: string, from: number, to: number) =>
      windows.some(
        (window) =>
          (window.target === proc || window.target === "*") &&
          window.from <= to &&
          window.to + Math.max(this.options.turnLeaseMs, this.options.sessionLeaseMs) >= from,
      );
    const callsByKey = new Map<string, Array<{ start: LedgerEntry; end?: LedgerEntry }>>();
    for (const call of calls.values()) {
      stats.modelCalls += 1;
      if (call.end?.ev === "model.abandon") stats.abandonedModelCalls += 1;
      const list = callsByKey.get(call.start.key!) ?? [];
      list.push(call);
      callsByKey.set(call.start.key!, list);
    }
    for (const [key, list] of callsByKey) {
      for (let index = 0; index < list.length; index += 1) {
        for (const other of list.slice(index + 1)) {
          const a = list[index]!;
          if (a.start.activityId === other.start.activityId && a.start.pid === other.start.pid)
            continue;
          const overlapFrom = Math.max(a.start.t, other.start.t);
          const overlapTo = Math.min(endOf(a), endOf(other));
          if (overlapFrom >= overlapTo) continue;
          stats.zombieModelCalls += 1;
          if (
            faulted(a.start.proc, a.start.t, overlapTo) ||
            faulted(other.start.proc, other.start.t, overlapTo)
          ) {
            continue;
          }
          this.report({
            invariant: "no_double_execution",
            kind: "concurrent_model_calls",
            key,
            detail: `message ${key} ran on ${a.start.proc} (activity ${a.start.activityId}, run ${a.start.runId}) and ${other.start.proc} (activity ${other.start.activityId}, run ${other.start.runId}) at the same time with no fault on either`,
            from: overlapFrom,
            to: overlapTo,
            evidence: { a, other },
          });
        }
      }
    }

    await this.checkFencing();
    return stats;
  }

  /** A minimal timeline for one violation: its rows, ledger calls and nearby harness events. */
  async dump(violation: Violation): Promise<unknown> {
    const from = (violation.from ?? Date.now()) - 90_000;
    const to = (violation.to ?? violation.from ?? Date.now()) + 90_000;
    const keys = [violation.key, violation.sessionId, violation.turnId].filter(
      (value): value is string => typeof value === "string",
    );
    const ledger = readLedger(this.ledgerDir).filter(
      (entry) =>
        (violation.key && entry.key === violation.key) ||
        (entry.ev === "process.start" && entry.t >= from && entry.t <= to),
    );
    let rows: unknown = null;
    if (violation.sessionId) {
      rows = {
        session: await this.sql`select id, status, admission_block, updated_at
          from sessions where id = ${violation.sessionId}::uuid`,
        turns: await this
          .sql`select id, status, source, trigger_event_id, created_at, started_at, finished_at, execution_generation, active_attempt_id, cancel_reason
          from session_turns where session_id = ${violation.sessionId}::uuid order by created_at`,
        attempts: await this
          .sql`select id, turn_id, execution_generation, state, outcome, temporal_workflow_run_id, temporal_activity_id, started_at, closed_at
          from session_turn_attempts where session_id = ${violation.sessionId}::uuid order by started_at`,
        events: await this
          .sql`select sequence, type, turn_id, turn_attempt_id, turn_generation, turn_association, occurred_at,
            case when type like 'agent.message.completed' or type like 'turn.%' or type like 'session.%' then left(payload::text, 240) end as payload
          from session_events where session_id = ${violation.sessionId}::uuid
            and type not in ('agent.message.delta', 'turn.startup.phase.started', 'turn.startup.phase.completed')
          order by sequence`,
        orchestrator: await this
          .sql`select * from orchestrator_sessions where session_id = ${violation.sessionId}::uuid`,
        dispatches: await this
          .sql`select id, state, coordinator_epoch, worker_lease_owner, queued_at, started_at, finished_at, outcome_processed_at, cancel_requested_at
          from orchestrator_turn_dispatches where session_id = ${violation.sessionId}::uuid order by queued_at`.catch(
          () => [],
        ),
      };
    }
    return {
      violation,
      timeline: this.timeline.window(from, to, keys.length > 0 ? keys : undefined),
      ledger,
      rows,
    };
  }
}
