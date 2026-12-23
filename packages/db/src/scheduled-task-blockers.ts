import { sql } from "drizzle-orm";
import type { SessionEvent } from "@opengeni/contracts";
import { rawRows, withWorkspaceRls, type Database } from "./database";
import { EVENT_WAITS_FOR_RUN_REASON } from "./event-triggers/dispatch";
import { heldEventCounts } from "./event-triggers/held-events";
import { appendSessionEvents, type AppendEventInput } from "./sessions/event-append";

// Migration 0792. A schedule's newest settled scheduled run is reviewed once.
// The decision itself is a pure function the caller supplies; this module only
// reads exact facts under the task lock and applies the decision atomically:
// the review, a self-pause with its Temporal reconciliation, and the owner
// notice to deliver. Delivering the notice is a separate, retried step.

export type ScheduledTaskBlockerState = "clear" | "notified" | "paused";

/** A failed turn's own failure, as its run recorded it (migration 2074). */
export type ScheduledTaskBlockerTurnFailure = {
  code: string;
  /** The failure's `recoveryHint`: `user` when a person must act. */
  recoveryHint: "user" | "reset" | "automatic" | "wait" | null;
  /** A capacity wait's reason, when the turn gave up waiting. */
  waitReason: string | null;
  /** A subscription refusal's class (`turn.failed` code `subscription_account_refused`). */
  refusal: string | null;
  /** The model a subscription refusal names, when every available plan excludes it. */
  model: string | null;
};

export type ScheduledTaskBlockerRun = {
  id: string;
  status: string;
  error: string | null;
  admissionRefusal: { reason: string; retryable: boolean } | null;
  /** Present when a pinned connector account could not be selected. */
  admissionDiagnostic: unknown;
  /** Set when the run's turn failed (runs settled before 2074 have none). */
  turnFailure?: ScheduledTaskBlockerTurnFailure | null;
  /** Started by an event. */
  event?: boolean;
  /** It ended before it worked on its events, so they came back (migration 2131). */
  gaveBack?: boolean;
  sessionId: string | null;
  createdAt: Date;
};

export type ScheduledTaskBlockerReview = {
  reviewedRunId: string | null;
  state: ScheduledTaskBlockerState;
  reason: string | null;
  message: string | null;
  blockedRunId: string | null;
  blockedSince: Date | null;
  noticeSessionId: string | null;
  noticeKey: string | null;
  noticePending: "post" | "withdraw" | null;
};

export type ScheduledTaskBlockerFacts = {
  task: {
    id: string;
    accountId: string;
    workspaceId: string;
    name: string;
    status: string;
    deleted: boolean;
    runMode: string;
    reusableSessionId: string | null;
    updatedAt: Date;
    /** The stored schedule spec, unvalidated: its cadence decides when to tell the owner. */
    schedule: unknown;
    /**
     * The automation's event run policy, or null without event triggers.
     * Repeating triggers keep running after the schedule's last run; a
     * run-once automation has none left once it completed.
     */
    events: { once: boolean; completed: boolean } | null;
  };
  /** Its events that came back from a run, or whose fate nobody can tell. */
  held?: ScheduledTaskHeldEvents;
  review: ScheduledTaskBlockerReview | null;
  /** Newest first: scheduled and event (not manual) agent-turn runs only. */
  runs: ScheduledTaskBlockerRun[];
};

export type ScheduledTaskHeldEvents = {
  /** Tried again by themselves. */
  retrying: number;
  /** Only a person can start them now; `untold` of them the owner doesn't know of. */
  waiting: number;
  untold: number;
  /** Why the newest of the untold ones last came back (a run's error). */
  reason: string | null;
  /**
   * For {@link EVENT_WAITS_FOR_RUN_REASON}: the run in the way, also one started
   * by hand. It may have ended since; null when it has no run yet.
   */
  openRun?: Pick<ScheduledTaskBlockerRun, "id" | "sessionId" | "createdAt"> | null;
  /** Used up in a chat nobody can look into any more, and the owner doesn't know yet. */
  undecided: number;
};

export type ScheduledTaskBlockerNotice = {
  sessionId: string;
  key: string;
  /** A validated `session.notification.posted` payload. */
  payload: Record<string, unknown>;
};

export type ScheduledTaskBlockerDecision =
  /** Nothing to report; remember the run so it is not reviewed again. */
  | { kind: "none"; reviewedRunId: string | null; eventsTold?: true }
  | {
      kind: "block";
      state: "notified" | "paused";
      reason: string;
      message: string;
      blockedRunId: string;
      blockedSince: Date;
      /** Null leaves the run reviewed last as it is. */
      reviewedRunId: string | null;
      /** Null changes what the automation says about itself and tells nobody again. */
      notice: ScheduledTaskBlockerNotice | null;
      /** The message covers the `untold` and `undecided` events: they are told now. */
      eventsTold?: true;
      /** For a producer committing the failed run and this notice together. */
      requireInboxNotice?: true;
    }
  /** The blocker is gone or a person acted: withdraw any notice. */
  | { kind: "clear"; reviewedRunId: string | null };

export const SCHEDULED_TASK_BLOCKER_REVIEW_RUNS = 20;

/**
 * Whether a task's blocker review is the one shown, for statements that alias
 * the review `review` and the task `task`: a recorded self-pause only while
 * the task is still paused, a notice only while it is active. Shared by
 * {@link getScheduledTaskBlockers} and the attention count so they agree.
 */
export const scheduledTaskBlockerShownSql = sql`((review.state = 'paused' and task.status = 'paused')
  or (review.state = 'notified' and task.status = 'active'))`;

/** Identity-only system inventory; every mutation is tenant-scoped and rechecked. */
export async function listScheduledTaskBlockerReviews(db: Database, limit = 32) {
  return rawRows<{ id: string; workspace_id: string }>(
    db,
    sql`select * from opengeni_private.list_scheduled_task_blocker_reviews(${limit})`,
  );
}

function date(value: Date | string | null): Date | null {
  return value === null ? null : new Date(value);
}

function refusal(value: unknown): ScheduledTaskBlockerRun["admissionRefusal"] {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!parsed || typeof parsed !== "object") return null;
  const { reason, retryable } = parsed as {
    reason?: unknown;
    retryable?: unknown;
  };
  return typeof reason === "string" && typeof retryable === "boolean"
    ? { reason, retryable }
    : null;
}

function turnFailure(value: unknown): ScheduledTaskBlockerTurnFailure | null {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!parsed || typeof parsed !== "object") return null;
  const failure = parsed as {
    code?: unknown;
    recoveryHint?: unknown;
    waitReason?: unknown;
    refusal?: unknown;
    model?: unknown;
  };
  if (typeof failure.code !== "string" || failure.code === "") return null;
  const hint = failure.recoveryHint;
  return {
    code: failure.code,
    recoveryHint:
      hint === "user" || hint === "reset" || hint === "automatic" || hint === "wait" ? hint : null,
    waitReason: typeof failure.waitReason === "string" ? failure.waitReason : null,
    refusal: typeof failure.refusal === "string" ? failure.refusal : null,
    model: typeof failure.model === "string" ? failure.model : null,
  };
}

/**
 * Review one schedule under its task lock (the lock run admission also takes),
 * so a decision never races a freshly accepted run or a concurrent edit.
 * Returns whether the schedule was paused and whether a notice awaits delivery.
 */
export async function reviewScheduledTaskBlockers(
  db: Database,
  workspaceId: string,
  taskId: string,
  decide: (facts: ScheduledTaskBlockerFacts) => ScheduledTaskBlockerDecision,
): Promise<{ paused: boolean; noticePending: boolean }> {
  return withWorkspaceRls(db, workspaceId, async (scopedDb) =>
    scopedDb.transaction(async (tx) => {
      const exec = tx as unknown as Database;
      const [task] = await rawRows<{
        id: string;
        account_id: string;
        workspace_id: string;
        name: string;
        status: string;
        deleted_at: Date | string | null;
        run_mode: string;
        reusable_session_id: string | null;
        updated_at: Date | string;
        schedule: unknown;
        events_once: boolean | null;
        events_completed: boolean | null;
      }>(
        exec,
        sql`select task.id, task.account_id, task.workspace_id, task.name, task.status,
              task.deleted_at, task.run_mode, task.reusable_session_id, task.updated_at,
              task.schedule, settings.once as events_once,
              settings.completed_at is not null as events_completed
            from scheduled_tasks task
            left join scheduled_task_event_settings settings
              on settings.workspace_id = task.workspace_id and settings.task_id = task.id
                and settings.account_id = task.account_id
            where task.workspace_id = ${workspaceId} and task.id = ${taskId}
            for update of task`,
      );
      if (!task) return { paused: false, noticePending: false };
      const [reviewRow] = await rawRows<{
        reviewed_run_id: string | null;
        state: ScheduledTaskBlockerState;
        reason: string | null;
        message: string | null;
        blocked_run_id: string | null;
        blocked_since: Date | string | null;
        notice_session_id: string | null;
        notice_key: string | null;
        notice_pending: "post" | "withdraw" | null;
      }>(
        exec,
        sql`select reviewed_run_id, state, reason, message, blocked_run_id, blocked_since,
              notice_session_id, notice_key, notice_pending
            from scheduled_task_blocker_reviews
            where workspace_id = ${workspaceId} and task_id = ${taskId}
            for update`,
      );
      const runs = await rawRows<{
        id: string;
        status: string;
        error: string | null;
        admission_refusal: unknown;
        admission_diagnostic: unknown;
        turn_failure: unknown;
        trigger_type: string;
        session_id: string | null;
        created_at: Date | string;
        gave_back: boolean;
      }>(
        exec,
        sql`select id, status, error, admission_refusal, admission_diagnostic, turn_failure,
              trigger_type, session_id, created_at,
              trigger_type = 'event' and exists (
                select 1 from scheduled_task_event_occurrences attempt
                where attempt.workspace_id = scheduled_task_runs.workspace_id
                  and attempt.id = substring(scheduled_task_runs.producer_key
                    from '^scheduled-task-event:([0-9a-f-]{36})$')::uuid
                  and attempt.returned_at is not null) as gave_back
            from scheduled_task_runs
            where workspace_id = ${workspaceId} and task_id = ${taskId}
              and account_id = ${task.account_id}
              and trigger_type in ('scheduled', 'event') and action_kind = 'agent_turn'
              -- The chain limit leaving events out is not a blocker; it has its own notice.
              -- Nor is another automation of the same agent taking a delivery.
              -- Nor is an event only the owner may see skipping a chat shared with the workspace.
              and (error is null
                or error not in ('chain_limit', 'duplicate_agent_run', 'owner_only_event'))
            order by created_at desc, id desc
            limit ${SCHEDULED_TASK_BLOCKER_REVIEW_RUNS}`,
      );
      const review: ScheduledTaskBlockerReview | null = reviewRow
        ? {
            reviewedRunId: reviewRow.reviewed_run_id,
            state: reviewRow.state,
            reason: reviewRow.reason,
            message: reviewRow.message,
            blockedRunId: reviewRow.blocked_run_id,
            blockedSince: date(reviewRow.blocked_since),
            noticeSessionId: reviewRow.notice_session_id,
            noticeKey: reviewRow.notice_key,
            noticePending: reviewRow.notice_pending,
          }
        : null;
      // Rows a dispatcher or an ending run holds are told of at the next
      // review: waiting for them here, with the task locked, could deadlock.
      const untold =
        task.events_once === null
          ? []
          : await rawRows<{ id: string; status: string; held_reason: string | null }>(
              exec,
              sql`select id, status, held_reason from scheduled_task_event_inbox
                where workspace_id = ${workspaceId} and task_id = ${taskId}
                  and attempts > 0 and told_at is null
                  and ((status = 'held' and retry_at is null)
                    or (status = 'batched' and held_reason = 'undecided'))
                order by created_at desc for update skip locked`,
            );
      const counts =
        task.events_once === null
          ? undefined
          : (await heldEventCounts(exec, workspaceId, [taskId])).get(taskId);
      const untoldWaiting = untold.filter((row) => row.status === "held").length;
      const heldReason = untold.find((row) => row.status === "held")?.held_reason ?? null;
      const [openRun] =
        heldReason === EVENT_WAITS_FOR_RUN_REASON
          ? await rawRows<{ id: string; session_id: string | null; created_at: Date | string }>(
              exec,
              sql`select id, session_id, created_at from scheduled_task_runs
                where workspace_id = ${workspaceId} and task_id = ${taskId}
                order by status in ('succeeded', 'failed', 'skipped'), created_at desc, id desc
                limit 1`,
            )
          : [];
      const decision = decide({
        held: {
          retrying: counts?.retrying ?? 0,
          waiting: counts?.waiting ?? 0,
          untold: untoldWaiting,
          reason: heldReason,
          ...(openRun
            ? {
                openRun: {
                  id: openRun.id,
                  sessionId: openRun.session_id,
                  createdAt: new Date(openRun.created_at),
                },
              }
            : {}),
          undecided: untold.length - untoldWaiting,
        },
        task: {
          id: task.id,
          accountId: task.account_id,
          workspaceId: task.workspace_id,
          name: task.name,
          status: task.status,
          deleted: task.deleted_at !== null,
          runMode: task.run_mode,
          reusableSessionId: task.reusable_session_id,
          updatedAt: new Date(task.updated_at),
          schedule:
            typeof task.schedule === "string"
              ? (JSON.parse(task.schedule) as unknown)
              : (task.schedule ?? null),
          events:
            task.events_once === null
              ? null
              : { once: task.events_once, completed: task.events_completed === true },
        },
        review,
        runs: runs.map((run) => ({
          id: run.id,
          status: run.status,
          error: run.error,
          admissionRefusal: refusal(run.admission_refusal),
          admissionDiagnostic: run.admission_diagnostic ?? null,
          turnFailure: turnFailure(run.turn_failure),
          event: run.trigger_type === "event",
          gaveBack: run.gave_back,
          sessionId: run.session_id,
          createdAt: new Date(run.created_at),
        })),
      });

      if (decision.kind !== "clear" && decision.eventsTold && untold.length > 0) {
        await exec.execute(sql`update scheduled_task_event_inbox set told_at = now()
          where id in (${sql.join(
            untold.map((row) => sql`${row.id}::uuid`),
            sql`, `,
          )})`);
      }

      if (decision.kind === "none") {
        await exec.execute(sql`
          insert into scheduled_task_blocker_reviews (task_id, account_id, workspace_id, reviewed_run_id)
          values (${task.id}, ${task.account_id}, ${task.workspace_id}, ${decision.reviewedRunId})
          on conflict (task_id) do update set
            reviewed_run_id = coalesce(excluded.reviewed_run_id, scheduled_task_blocker_reviews.reviewed_run_id),
            updated_at = now()`);
        return { paused: false, noticePending: review?.noticePending != null };
      }

      if (decision.kind === "clear") {
        // Withdraw the notice the owner was sent; a post still undelivered is dropped.
        const withdraw = review?.noticeSessionId != null;
        await exec.execute(sql`
          insert into scheduled_task_blocker_reviews (task_id, account_id, workspace_id, reviewed_run_id)
          values (${task.id}, ${task.account_id}, ${task.workspace_id}, ${decision.reviewedRunId})
          on conflict (task_id) do update set
            reviewed_run_id = coalesce(excluded.reviewed_run_id, scheduled_task_blocker_reviews.reviewed_run_id),
            state = 'clear', reason = null, message = null, blocked_run_id = null,
            blocked_since = null,
            notice_pending = ${withdraw ? "withdraw" : null},
            notice_payload = null,
            updated_at = now()`);
        return { paused: false, noticePending: withdraw };
      }

      const notice = decision.notice;
      await exec.execute(sql`
        insert into scheduled_task_blocker_reviews (
          task_id, account_id, workspace_id, reviewed_run_id, state, reason, message,
          blocked_run_id, blocked_since, notice_session_id, notice_key, notice_pending,
          notice_payload
        ) values (
          ${task.id}, ${task.account_id}, ${task.workspace_id}, ${decision.reviewedRunId},
          ${decision.state}, ${decision.reason}, ${decision.message}, ${decision.blockedRunId},
          ${decision.blockedSince.toISOString()}::timestamptz,
          ${notice?.sessionId ?? null}, ${notice?.key ?? null}, ${notice ? "post" : null},
          ${notice ? JSON.stringify(notice.payload) : null}::jsonb
        )
        on conflict (task_id) do update set
          reviewed_run_id = coalesce(excluded.reviewed_run_id, scheduled_task_blocker_reviews.reviewed_run_id),
          state = excluded.state, reason = excluded.reason, message = excluded.message,
          blocked_run_id = excluded.blocked_run_id, blocked_since = excluded.blocked_since,
          notice_session_id = coalesce(excluded.notice_session_id, scheduled_task_blocker_reviews.notice_session_id),
          notice_key = coalesce(excluded.notice_key, scheduled_task_blocker_reviews.notice_key),
          notice_pending = coalesce(excluded.notice_pending, scheduled_task_blocker_reviews.notice_pending),
          notice_payload = case when excluded.notice_pending is not null
            then excluded.notice_payload
            else scheduled_task_blocker_reviews.notice_payload end,
          updated_at = now()`);
      if (decision.requireInboxNotice) {
        // The existing trigger only attempts this sync. The same routine is
        // idempotent and, called directly, fails the enclosing transaction if
        // the inbox write did not succeed. No receipt can bypass that retry.
        await exec.execute(sql`
          select opengeni_private.sync_scheduled_task_blocker_inbox_notice_v1(${task.id}::uuid)`);
      }
      let paused = false;
      if (decision.state === "paused") {
        // Like exhausted-schedule retirement: pause only a still-active task and
        // let the lifecycle pump bring Temporal in line through the outbox.
        const pausedRows = await rawRows<{ id: string }>(
          exec,
          sql`
          with paused as (
            update scheduled_tasks set status = 'paused', updated_at = now()
            where workspace_id = ${workspaceId} and id = ${taskId}
              and status = 'active' and deleted_at is null
            returning id, account_id, workspace_id, temporal_schedule_id
          ), enqueued as (
            insert into scheduled_task_schedule_outbox(account_id, workspace_id, temporal_schedule_id, task_id)
            select account_id, workspace_id, temporal_schedule_id, id from paused
            on conflict (task_id) do update set id = gen_random_uuid(), created_at = now(), next_attempt_at = now()
          ) select id from paused`,
        );
        paused = pausedRows.length === 1;
      }
      return { paused, noticePending: notice !== null };
    }),
  );
}

export type PendingScheduledTaskBlockerNotice = {
  sessionId: string;
  key: string;
  pending: "post" | "withdraw";
  payload: Record<string, unknown> | null;
  /** What the review recorded, for the notice's origin; null once it cleared. */
  blocker?: {
    state: "notified" | "paused";
    reason: string | null;
    taskName: string | null;
  } | null;
};

export async function getPendingScheduledTaskBlockerNotice(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<PendingScheduledTaskBlockerNotice | null> {
  return withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await rawRows<{
      notice_session_id: string;
      notice_key: string;
      notice_pending: "post" | "withdraw";
      notice_payload: unknown;
      state: ScheduledTaskBlockerState;
      reason: string | null;
      task_name: string | null;
    }>(
      scopedDb,
      sql`select review.notice_session_id, review.notice_key, review.notice_pending,
            review.notice_payload, review.state, review.reason, task.name as task_name
          from scheduled_task_blocker_reviews review
          left join scheduled_tasks task
            on task.workspace_id = review.workspace_id and task.id = review.task_id
          where review.workspace_id = ${workspaceId} and review.task_id = ${taskId}
            and review.notice_pending is not null`,
    );
    if (!row) return null;
    const payload =
      typeof row.notice_payload === "string"
        ? (JSON.parse(row.notice_payload) as Record<string, unknown>)
        : ((row.notice_payload as Record<string, unknown> | null) ?? null);
    return {
      sessionId: row.notice_session_id,
      key: row.notice_key,
      pending: row.notice_pending,
      payload,
      blocker:
        row.state === "clear"
          ? null
          : { state: row.state, reason: row.reason, taskName: row.task_name },
    };
  });
}

/**
 * Take exactly this pending notice, inside the caller's transaction: true for
 * one caller only. A post keeps its session and key so the notice can be
 * withdrawn later; a withdrawal forgets them. A review that changed since the
 * notice was read (another text, or a post turned withdrawal) is not taken and
 * stays pending for its own delivery.
 */
async function claimScheduledTaskBlockerNotice(
  tx: Database,
  workspaceId: string,
  taskId: string,
  notice: PendingScheduledTaskBlockerNotice,
): Promise<boolean> {
  const claimed = await rawRows<{ task_id: string }>(
    tx,
    sql`update scheduled_task_blocker_reviews set
        notice_pending = null,
        notice_payload = null,
        notice_session_id = case when ${notice.pending} = 'withdraw' then null else notice_session_id end,
        notice_key = case when ${notice.pending} = 'withdraw' then null else notice_key end,
        updated_at = now()
      where workspace_id = ${workspaceId} and task_id = ${taskId}
        and notice_pending = ${notice.pending}
        and notice_session_id = ${notice.sessionId} and notice_key = ${notice.key}
        and notice_payload is not distinct from ${
          notice.payload === null ? null : JSON.stringify(notice.payload)
        }::jsonb
      returning task_id`,
  );
  return claimed.length === 1;
}

/**
 * Write a pending notice's events to its chat and mark it delivered in one
 * transaction, so API processes that deliver at the same moment post it once
 * and a failed write leaves it pending. Returns no events when another process
 * delivered it or the review changed meanwhile.
 */
export async function appendScheduledTaskBlockerNotice(
  db: Database,
  workspaceId: string,
  taskId: string,
  notice: PendingScheduledTaskBlockerNotice,
  events: AppendEventInput[],
): Promise<SessionEvent[]> {
  return await appendSessionEvents(db, workspaceId, notice.sessionId, events, {
    onlyIf: (tx) => claimScheduledTaskBlockerNotice(tx, workspaceId, taskId, notice),
  });
}

/** Drop a pending notice whose chat is gone, so it is not tried forever. */
export async function dropScheduledTaskBlockerNotice(
  db: Database,
  workspaceId: string,
  taskId: string,
  notice: PendingScheduledTaskBlockerNotice,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    claimScheduledTaskBlockerNotice(scopedDb, workspaceId, taskId, notice),
  );
}

export type ScheduledTaskBlockerSummary = {
  state: "notified" | "paused";
  reason: string;
  message: string;
  runId: string;
  since: string;
};

/**
 * The current blocker of each task, for display. A recorded self-pause shows
 * only while the task is still paused, and a notice only while it is active.
 */
export async function getScheduledTaskBlockers(
  db: Database,
  workspaceId: string,
  taskIds: readonly string[],
): Promise<Map<string, ScheduledTaskBlockerSummary>> {
  const result = new Map<string, ScheduledTaskBlockerSummary>();
  if (taskIds.length === 0) return result;
  const rows = await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    rawRows<{
      task_id: string;
      state: "notified" | "paused";
      reason: string;
      message: string;
      blocked_run_id: string;
      blocked_since: Date | string;
    }>(
      scopedDb,
      sql`select review.task_id, review.state, review.reason, review.message,
            review.blocked_run_id, review.blocked_since
          from scheduled_task_blocker_reviews review
          join scheduled_tasks task
            on task.id = review.task_id and task.workspace_id = review.workspace_id
          where review.workspace_id = ${workspaceId}
            and review.task_id in (${sql.join(
              taskIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})
            and task.deleted_at is null
            and ${scheduledTaskBlockerShownSql}`,
    ),
  );
  for (const row of rows) {
    result.set(row.task_id, {
      state: row.state,
      reason: row.reason,
      message: row.message,
      runId: row.blocked_run_id,
      since: new Date(row.blocked_since).toISOString(),
    });
  }
  return result;
}
