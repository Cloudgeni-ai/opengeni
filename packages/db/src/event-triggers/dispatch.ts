import { EVENT_QUIET_MAX_WAIT_FACTOR, InboundEventSummary } from "@opengeni/contracts";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { EVENT_DISPATCH_VISIBILITY_MS } from "./deliveries";
import {
  EVENT_DUPLICATE_AGENT_RUN_REASON,
  REDACTED_EVENT_SUMMARY,
  recordSkippedEventRun,
  workspaceEventOwnerOnly,
} from "./occurrences";
import { asDate } from "./rows";
import {
  EVENT_OCCURRENCE_CARRIED_EVENTS_MAX,
  EVENT_OCCURRENCE_SUMMARIES_MAX_BYTES,
} from "./trigger-health";

export type EventOccurrenceToStart = {
  id: string;
  accountId: string;
  workspaceId: string;
  taskId: string;
  startAttempts: number;
};

export type EventThrottleNotice = {
  taskId: string;
  taskName: string;
  /** The chat the owner opens from the notice. */
  sessionId: string;
  maxRunsPerHour: number;
  resumesAt: Date;
};

export type EventTriggerDispatch = {
  /** Occurrences whose run should be started now (new, or earlier starts that failed). */
  start: EventOccurrenceToStart[];
  /** The storm guard engaged for this automation; tell its owner once. */
  throttleNotice: EventThrottleNotice | null;
  /** The chain limit left events out; tell the owner once each time it engages. */
  chainLimitNotice: EventChainLimitNotice | null;
  /**
   * Events only the owner may see were left out because the run's chat is
   * shared; tell the owner once per streak, so they aren't lost unnoticed.
   */
  ownerOnlyNotice: EventOwnerOnlyNotice | null;
};

/** Default deepest chain of automations waking each other; see the design doc. */
export const EVENT_AUTOMATION_MAX_CHAIN_DEPTH = 3;

/** Events left out of a run because it would have been deeper than the chain limit. */
export type EventChainLimitNotice = {
  taskId: string;
  taskName: string;
  /** The chat the owner opens from the notice. */
  sessionId: string;
  maxChainDepth: number;
  limitedEvents: number;
};

/** Owner-only events left out of an automation whose chat is shared with the workspace. */
export type EventOwnerOnlyNotice = {
  taskId: string;
  taskName: string;
  /** The chat the owner opens from the notice. */
  sessionId: string;
  withheldEvents: number;
};

/** The producer key of the skipped run that records one engagement of the chain limit. */
export function eventChainLimitProducerKey(firstInboxId: string): string {
  return `scheduled-task-event-chain-limit:${firstInboxId}`;
}

/**
 * Why events were left out of an automation's runs: they are only its
 * owner's (a private meeting or chat) and its chat is shared with the
 * workspace.
 */
export const EVENT_OWNER_ONLY_REASON = "owner_only_event";

/**
 * Why events of a run-once automation wait for a person: another run of it was
 * still open when their 24 hours ended.
 */
export const EVENT_WAITS_FOR_RUN_REASON = "scheduled_run_still_open";

/** The producer key of the skipped run that records owner-only events left out of a shared chat. */
export function eventOwnerOnlyProducerKey(firstInboxId: string): string {
  return `scheduled-task-event-owner-only:${firstInboxId}`;
}

type DispatchFacts = {
  account_id: string;
  task_status: string;
  task_deleted: boolean;
  task_name: string;
  authority_revision: number;
  execution_digest: string | null;
  chain_limit_engaged: boolean;
  session_id: string | null;
  max_runs_per_hour: number;
  once: boolean;
  completed_at: Date | string | null;
  armed_at: Date | string;
  throttled_since: Date | string | null;
  throttle_notified: boolean;
  /**
   * A run-once automation has had its run since it was armed: an event attempt
   * that didn't give its events back, or another run that did some work.
   */
  consumed_since_armed: boolean;
  /** An event attempt since then has not ended yet, so it may still give its events back. */
  attempt_open: boolean;
  /** A manual or scheduled run since then has not ended yet, so it may still have been the one. */
  other_run_open: boolean;
  recent_occurrences: number;
  oldest_recent_occurrence_at: Date | string | null;
  task_owner: string | null;
  sync_owner: string | null;
  /** The stored value: `user_private` (Only me) or `workspace_shared`. */
  task_visibility: string;
  task_run_mode: string;
  /** The visibility of the chat the automation continues, when it has one. */
  kept_chat_visibility: string | null;
  run_per_subject: boolean;
  quiet_seconds: number | null;
  /** The transaction's database time, which every readiness check uses. */
  now: Date | string;
};

/** A pending or held inbox event with what a run needs to carry it. */
type PendingInboxEvent = {
  inbox: typeof schema.scheduledTaskEventInbox.$inferSelect;
  event: {
    id: string;
    sourceId: string;
    type: string;
    occurredAt: Date;
    subject: string | null;
    summary: string;
    url: string | null;
    actorKind: string;
    actorName: string | null;
    gapBefore: boolean;
    chainDepth: number;
    visibility: string | null;
  };
  sourceKind: string;
  sourceVisibility: string;
  sourceOwner: string | null;
};

/** Events that become one run, and when they may start it. */
type EventRunGroup = {
  /** The subject the run is about; null when runs are not per subject or the events have none. */
  subject: string | null;
  entries: PendingInboxEvent[];
  readyAtMs: number;
};

/** How often a subject whose previous run's chat still works is checked again. */
export const EVENT_SUBJECT_BUSY_RECHECK_MS = 30_000;

/**
 * A subject waits for its previous run's chat at most this long after that
 * run was created, so a chat that never settles does not hold it forever.
 */
export const EVENT_SUBJECT_BUSY_HOLD_MS = 2 * 3_600_000;

/**
 * Held events are tried again one run at a time, this far apart: while their
 * automation still can't start, one attempt is enough to know it.
 */
export const HELD_EVENT_RETRY_SPACING_MS = 30_000;

function isHeld(entry: PendingInboxEvent): boolean {
  return entry.inbox.status === "held";
}

/**
 * Split pending events into the runs they start. Without `runPerSubject` all
 * of them make one run; with it, events about the same subject do, ordered by
 * the first event's arrival. Without a quiet period a group is ready at once
 * (the settle delay already passed); with one, once no event about it arrived
 * for that long, or at the latest `EVENT_QUIET_MAX_WAIT_FACTOR` times that
 * after its first event. An event an earlier attempt gave back has waited
 * already: it never makes a new event of its group skip the quiet period.
 */
export function eventRunGroups(
  pending: readonly PendingInboxEvent[],
  policy: { runPerSubject: boolean; quietSeconds: number | null },
): EventRunGroup[] {
  const bySubject = new Map<string, PendingInboxEvent[]>();
  for (const entry of pending) {
    const key = policy.runPerSubject ? (entry.event.subject ?? "") : "";
    const entries = bySubject.get(key);
    if (entries) entries.push(entry);
    else bySubject.set(key, [entry]);
  }
  const groups = [...bySubject].map(([key, entries]) => {
    const fresh = entries.filter((entry) => !isHeld(entry));
    const arrivals = (fresh.length > 0 ? fresh : entries).map((entry) =>
      entry.inbox.createdAt.getTime(),
    );
    const first = Math.min(...arrivals);
    const last = Math.max(...arrivals);
    const quietMs = policy.quietSeconds === null ? null : policy.quietSeconds * 1000;
    return {
      subject: policy.runPerSubject && key !== "" ? key : null,
      entries,
      firstMs: first,
      readyAtMs:
        quietMs === null
          ? first
          : Math.min(last + quietMs, first + quietMs * EVENT_QUIET_MAX_WAIT_FACTOR),
    };
  });
  return groups
    .sort((a, b) => a.firstMs - b.firstMs)
    .map(({ subject, entries, readyAtMs }) => ({
      subject,
      entries,
      readyAtMs,
    }));
}

/**
 * The subjects among `subjects` whose previous run of this automation has
 * not settled: its run is still being started, or its chat is still working.
 * A chat the dispatcher's workspace scope can't read (an Only me chat) counts
 * as settled, so its subject runs as it would without the policy. The
 * subject comes from the carried events themselves, not the run history's
 * summary, which leaves it out for another person's private source.
 * Only for a new chat per run: a kept chat works on every subject, and the
 * automation's overlap policy already decides what happens while it works.
 */
async function busyEventSubjects(
  tx: Database,
  input: { workspaceId: string; taskId: string; subjects: readonly string[] },
): Promise<Set<string>> {
  if (input.subjects.length === 0) return new Set();
  const rows = await rawRows<{ subject: string }>(
    tx,
    sql`select distinct event.subject as subject
      from scheduled_task_event_occurrences occurrence
      cross join lateral unnest(occurrence.event_ids) carried(event_id)
      join inbound_events event on event.id = carried.event_id
      left join scheduled_task_runs run
        on run.workspace_id = occurrence.workspace_id
        and run.producer_key = 'scheduled-task-event:' || occurrence.id::text
      left join sessions chat
        on chat.workspace_id = run.workspace_id and chat.id = run.session_id
      where occurrence.workspace_id = ${input.workspaceId}
        and occurrence.task_id = ${input.taskId}
        and occurrence.created_at > now() - make_interval(secs => ${EVENT_SUBJECT_BUSY_HOLD_MS / 1000})
        and event.subject in (${sql.join(
          input.subjects.map((subject) => sql`${subject}`),
          sql`, `,
        )})
        and (occurrence.status = 'pending' or run.status = 'queued'
          or chat.status in ('queued', 'running', 'recovering', 'waiting_capacity'))`,
  );
  return new Set(rows.map((row) => row.subject));
}

/**
 * One occurrence for a group of pending events, in the claim's transaction:
 * the run history keeps a bounded summary of each event it carries, and every
 * event of the group is marked batched into it.
 */
async function createEventOccurrence(
  tx: Database,
  context: { workspaceId: string; taskId: string; facts: DispatchFacts },
  group: EventRunGroup,
): Promise<EventOccurrenceToStart> {
  const { workspaceId, taskId, facts } = context;
  const pending = group.entries;
  const summaries: InboundEventSummary[] = [];
  const carried: string[] = [];
  let summaryBytes = 2;
  for (const entry of pending) {
    if (carried.length >= EVENT_OCCURRENCE_CARRIED_EVENTS_MAX) break;
    // Another person's private source (a personal sync's subscriber):
    // the run history, which the automation's readers see, keeps only
    // which event it was, never its content.
    const othersPrivate =
      entry.sourceVisibility === "private" &&
      entry.sourceOwner !== null &&
      entry.sourceOwner !== facts.task_owner &&
      entry.sourceOwner !== facts.sync_owner;
    const ownerOnly = workspaceEventOwnerOnly(entry.sourceKind, entry.event.visibility);
    const summary = InboundEventSummary.parse({
      id: entry.event.id,
      sourceId: entry.event.sourceId,
      sourceKind: entry.sourceKind,
      type: entry.event.type,
      occurredAt: entry.event.occurredAt.toISOString(),
      ...(othersPrivate
        ? REDACTED_EVENT_SUMMARY
        : {
            subject: entry.event.subject,
            summary: entry.event.summary,
            url: entry.event.url,
            actor: { kind: entry.event.actorKind, name: entry.event.actorName },
          }),
      // Stated for every This workspace event, so history from before
      // the field existed is told apart (and kept from other readers).
      ...(entry.sourceKind === "workspace" ? { ownerOnly } : {}),
    });
    const size = byteLength(summary) + 1;
    if (summaryBytes + size > EVENT_OCCURRENCE_SUMMARIES_MAX_BYTES) break;
    summaryBytes += size;
    summaries.push(summary);
    carried.push(entry.event.id);
  }
  const triggerIds = [...new Set(pending.flatMap((entry) => entry.inbox.triggerIds))].slice(0, 16);
  const [occurrence] = await tx
    .insert(schema.scheduledTaskEventOccurrences)
    .values({
      accountId: facts.account_id,
      workspaceId,
      taskId,
      triggerIds,
      eventCount: pending.length,
      eventIds: carried,
      events: summaries,
      gapBefore: pending.some((entry) => entry.event.gapBefore),
    })
    .returning();
  if (!occurrence) throw new Error("event occurrence was not created");
  await tx
    .update(schema.scheduledTaskEventInbox)
    .set({ status: "batched", occurrenceId: occurrence.id, retryAt: null })
    .where(
      inArray(
        schema.scheduledTaskEventInbox.id,
        pending.map((entry) => entry.inbox.id),
      ),
    );
  return {
    id: occurrence.id,
    accountId: occurrence.accountId,
    workspaceId,
    taskId,
    startAttempts: 0,
  };
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * One dispatcher step for one automation, under its settings lock. Pending
 * inbox events become one occurrence unless the storm guard holds them back,
 * the automation is not runnable (they are skipped), or a once-automation has
 * already run (it completes instead). Events that would make the run deeper
 * than `maxChainDepth` are left out and skipped, with a skipped run receipt
 * (reason `chain_limit`). Occurrences whose start failed earlier are returned
 * again. A concurrent dispatcher holding the lock makes this a no-op.
 *
 * Events an earlier attempt gave back (`held`, migration 2131) join the
 * pending ones once their retry is due and no earlier chat of theirs worked on
 * them. Every one this step leaves waiting gets its next time here, so an
 * automation is due only while something can be done for it.
 *
 * A claim that returns runs to start keeps the automation due again by a
 * start deadline, EVENT_DISPATCH_VISIBILITY_MS later (migration 1916): a
 * dispatcher that dies before it starts them (or records the failure)
 * leaves its occurrences pending, and the next claim after the deadline
 * returns them again. Starting a run is idempotent by occurrence, so a slow
 * start that a second dispatcher repeats is harmless. New events are not held
 * back by the deadline (see the intake), and a recorded start failure
 * replaces it with its backoff.
 */
export async function claimEventTriggerDispatch(
  db: Database,
  workspaceId: string,
  taskId: string,
  maxChainDepth: number = EVENT_AUTOMATION_MAX_CHAIN_DEPTH,
): Promise<EventTriggerDispatch> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) =>
    scoped.transaction(async (tx) => {
      const dispatch = await claimLockedEventTriggerDispatch(
        tx,
        workspaceId,
        taskId,
        maxChainDepth,
      );
      // Another dispatcher holds the automation, or it is not due: that
      // dispatcher owns its start deadline, so this one writes nothing.
      if (dispatch === null) return noEventTriggerDispatch();
      if (dispatch.start.length > 0) {
        const deadline = sql`now() + make_interval(secs => ${EVENT_DISPATCH_VISIBILITY_MS / 1000}::double precision)`;
        await tx.execute(
          sql`update scheduled_task_event_settings
            set dispatch_start_deadline_at = ${deadline},
              dispatch_due_at = least(coalesce(dispatch_due_at, 'infinity'::timestamptz), ${deadline}),
              updated_at = now()
            where workspace_id = ${workspaceId} and task_id = ${taskId}`,
        );
      } else {
        await tx.execute(
          sql`update scheduled_task_event_settings set dispatch_start_deadline_at = null
            where workspace_id = ${workspaceId} and task_id = ${taskId}
              and dispatch_start_deadline_at is not null`,
        );
      }
      return dispatch;
    }),
  );
}

function noEventTriggerDispatch(): EventTriggerDispatch {
  return { start: [], throttleNotice: null, chainLimitNotice: null, ownerOnlyNotice: null };
}

/** Why an automation paused itself, or null when a person paused it. */
export async function selfPauseReason(
  tx: Database,
  workspaceId: string,
  taskId: string,
): Promise<string | null> {
  const [review] = await rawRows<{ reason: string | null }>(
    tx,
    sql`select left(reason, 128) as reason from scheduled_task_blocker_reviews
      where workspace_id = ${workspaceId} and task_id = ${taskId} and state = 'paused'`,
  );
  return review ? (review.reason ?? "scheduled_task_paused_before_claim") : null;
}

/** Null when the automation is not due or another dispatcher holds it. */
async function claimLockedEventTriggerDispatch(
  tx: Database,
  workspaceId: string,
  taskId: string,
  maxChainDepth: number,
): Promise<EventTriggerDispatch | null> {
  const none = noEventTriggerDispatch();
  const locked = await rawRows<{ task_id: string }>(
    tx,
    sql`select task_id from scheduled_task_event_settings
          where workspace_id = ${workspaceId} and task_id = ${taskId}
            and (dispatch_due_at <= now() or exists (select 1 from scheduled_task_event_inbox held
              where held.workspace_id = ${workspaceId} and held.task_id = ${taskId}
                and held.attempts > 0 and held.status = 'held' and held.retry_at <= now()))
          for update skip locked`,
  );
  if (locked.length === 0) return null;
  const [facts] = await rawRows<DispatchFacts>(
    tx,
    sql`select task.account_id, task.status as task_status,
            task.deleted_at is not null as task_deleted, task.name as task_name,
            task.authority_revision, task.execution_digest,
            task.owner_subject_id as task_owner, task.action ->> 'ownerSubjectId' as sync_owner,
            task.visibility as task_visibility, task.run_mode as task_run_mode,
            (select kept.visibility from sessions kept
              where kept.workspace_id = task.workspace_id
                and kept.id = task.reusable_session_id) as kept_chat_visibility,
            coalesce((select run.error = 'chain_limit' and run.admission_refusal is not null
              from scheduled_task_runs run
              where run.workspace_id = task.workspace_id and run.task_id = task.id
                and run.error is distinct from ${EVENT_DUPLICATE_AGENT_RUN_REASON}
                and run.error is distinct from ${EVENT_OWNER_ONLY_REASON}
              order by run.created_at desc, run.id desc limit 1), false) as chain_limit_engaged,
            coalesce(task.reusable_session_id, (
              select run.session_id from scheduled_task_runs run
              where run.workspace_id = task.workspace_id and run.task_id = task.id
                and run.session_id is not null
              order by run.created_at desc limit 1)) as session_id,
            settings.max_runs_per_hour, settings.once, settings.completed_at, settings.armed_at,
            settings.run_per_subject, settings.quiet_seconds, now() as now,
            settings.throttled_since, settings.throttle_notified,
            settings.once and (exists (select 1 from scheduled_task_runs run
                where run.workspace_id = task.workspace_id and run.task_id = task.id
                  and run.created_at >= settings.armed_at
                  and run.error is distinct from ${EVENT_DUPLICATE_AGENT_RUN_REASON}
                  and run.error is distinct from ${EVENT_OWNER_ONLY_REASON}
                  and (run.trigger_type = 'event' or run.status = 'succeeded'
                    or (run.status in ('failed', 'skipped') and run.session_id is not null
                      and scheduled_run_began_at(run.workspace_id, run.id, run.session_id) is not null
                      and event_chat_has_worked(run.workspace_id, run.session_id,
                        scheduled_run_began_at(run.workspace_id, run.id, run.session_id))
                        is not false))
                  and not exists (select 1 from scheduled_task_event_occurrences given_back
                    where given_back.workspace_id = run.workspace_id
                      and given_back.task_id = run.task_id and given_back.returned_at is not null
                      and run.producer_key = 'scheduled-task-event:' || given_back.id::text))
              or exists (select 1 from scheduled_task_event_occurrences occurrence
                where occurrence.workspace_id = task.workspace_id and occurrence.task_id = task.id
                  and occurrence.returned_at is null
                  and occurrence.created_at >= settings.armed_at)) as consumed_since_armed,
            exists (select 1 from scheduled_task_event_occurrences attempt
              left join scheduled_task_runs run on run.workspace_id = attempt.workspace_id
                and run.producer_key = 'scheduled-task-event:' || attempt.id::text
              where attempt.workspace_id = task.workspace_id and attempt.task_id = task.id
                and attempt.returned_at is null and attempt.created_at >= settings.armed_at
                and (run.id is null or run.status not in ('succeeded', 'failed', 'skipped'))
              ) as attempt_open,
            settings.once and exists (select 1 from scheduled_task_runs run
              where run.workspace_id = task.workspace_id and run.task_id = task.id
                and run.trigger_type <> 'event' and run.created_at >= settings.armed_at
                and run.status not in ('succeeded', 'failed', 'skipped')) as other_run_open,
            (select count(*)::int from scheduled_task_event_occurrences occurrence
              where occurrence.workspace_id = task.workspace_id and occurrence.task_id = task.id
                and (occurrence.returned_at is null or occurrence.session_id is not null)
                and occurrence.created_at > now() - interval '1 hour') as recent_occurrences,
            (select min(occurrence.created_at) from scheduled_task_event_occurrences occurrence
              where occurrence.workspace_id = task.workspace_id and occurrence.task_id = task.id
                and (occurrence.returned_at is null or occurrence.session_id is not null)
                and occurrence.created_at > now() - interval '1 hour') as oldest_recent_occurrence_at
          from scheduled_task_event_settings settings
          join scheduled_tasks task on task.id = settings.task_id and task.workspace_id = settings.workspace_id
          where settings.workspace_id = ${workspaceId} and settings.task_id = ${taskId}`,
  );
  const failedStarts = await tx
    .select()
    .from(schema.scheduledTaskEventOccurrences)
    .where(
      and(
        eq(schema.scheduledTaskEventOccurrences.workspaceId, workspaceId),
        eq(schema.scheduledTaskEventOccurrences.taskId, taskId),
        eq(schema.scheduledTaskEventOccurrences.status, "pending"),
      ),
    )
    .orderBy(schema.scheduledTaskEventOccurrences.createdAt);
  const clearDue = () =>
    tx.execute(
      sql`update scheduled_task_event_settings set dispatch_due_at = null, updated_at = now()
            where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    );
  const skipPending = () =>
    tx.execute(
      sql`update scheduled_task_event_inbox set status = 'skipped'
            where workspace_id = ${workspaceId} and task_id = ${taskId} and status = 'pending'`,
    );
  const retryHeldAt = async (entries: readonly PendingInboxEvent[], atMs: number) => {
    const held = entries.filter(isHeld).map((entry) => entry.inbox.id);
    if (held.length === 0) return;
    await tx
      .update(schema.scheduledTaskEventInbox)
      .set({ retryAt: new Date(atMs) })
      .where(inArray(schema.scheduledTaskEventInbox.id, held));
  };
  if (!facts || facts.task_deleted || facts.task_status !== "active") {
    // Events never wait for an automation a person paused or deleted, and an
    // unstarted run of one is dropped with them. A held event that only a
    // person can start any more stays for them, and one that paused itself
    // keeps them all: nobody chose to drop those.
    const pausedItself =
      facts && !facts.task_deleted ? await selfPauseReason(tx, workspaceId, taskId) : null;
    const ran =
      facts && (facts.completed_at !== null || (facts.once && facts.consumed_since_armed));
    if (pausedItself === null || ran) {
      await skipPending();
    } else {
      await tx.execute(
        sql`update scheduled_task_event_inbox
              set status = 'held', attempts = 1, held_reason = ${pausedItself}, retry_at = null
              where workspace_id = ${workspaceId} and task_id = ${taskId} and status = 'pending'`,
      );
    }
    if (pausedItself !== null) {
      for (const row of failedStarts) {
        await tx.execute(
          sql`select return_unstarted_event_occurrence(${workspaceId}, ${row.id}, ${pausedItself})`,
        );
      }
      // One whose run was recorded after all: that run decides.
      await tx.execute(
        sql`update scheduled_task_event_occurrences set status = 'started',
              started_at = coalesce(started_at, now())
              where workspace_id = ${workspaceId} and task_id = ${taskId} and status = 'pending'`,
      );
    }
    await tx.execute(
      sql`update scheduled_task_event_inbox
            set retry_at = null, status = ${pausedItself === null ? "skipped" : "held"}
            where workspace_id = ${workspaceId} and task_id = ${taskId}
              and attempts > 0 and status = 'held' and retry_at is not null`,
    );
    if (pausedItself === null && failedStarts.length > 0) {
      await tx.delete(schema.scheduledTaskEventOccurrences).where(
        inArray(
          schema.scheduledTaskEventOccurrences.id,
          failedStarts.map((row) => row.id),
        ),
      );
    }
    await clearDue();
    return none;
  }
  const retry = failedStarts.map((row) => ({
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    taskId: row.taskId,
    startAttempts: row.startAttempts,
  }));
  const ranOnce = facts.once && facts.consumed_since_armed;
  const undecidedRun = !ranOnce && facts.other_run_open;
  // Before another look in 10 minutes, as take_held_events counts it.
  const dayEndsFirst = sql`coalesce(requested_at, created_at) + interval '24 hours'
    <= now() + interval '10 minutes'`;
  if (ranOnce || undecidedRun) {
    // Its one run has the others' place. Until that run ends it may still turn
    // out to have done nothing, and then they all go into the next attempt,
    // unless their 24 hours end first: a run can stay open for days, so then
    // the owner is told and only a person starts them, as for any other cause.
    await tx.execute(
      undecidedRun || facts.attempt_open
        ? sql`update scheduled_task_event_inbox set
              retry_at = case when ${dayEndsFirst} then null else now() + interval '10 minutes' end,
              held_reason = case when ${dayEndsFirst} then ${EVENT_WAITS_FOR_RUN_REASON}
                else held_reason end
              where workspace_id = ${workspaceId} and task_id = ${taskId}
                and attempts > 0 and status = 'held' and retry_at <= now()`
        : sql`update scheduled_task_event_inbox set status = 'skipped', retry_at = null
              where workspace_id = ${workspaceId} and task_id = ${taskId}
                and attempts > 0 and status = 'held' and retry_at is not null`,
    );
  }
  // The dispatcher acts for no person, so it sees every chat of the workspace,
  // also an Only me one an earlier attempt left the events in. A
  // once-automation takes every event into its one run.
  const heldIds =
    ranOnce || undecidedRun
      ? []
      : (
          await rawRows<{ id: string }>(
            tx,
            sql`select id from take_held_events(${workspaceId}, ${taskId}, ${facts.once}) as id`,
          )
        ).map((row) => row.id);
  const finished = facts.completed_at !== null || ranOnce;
  if (finished) {
    await skipPending();
    if (facts.completed_at === null) {
      await tx.execute(
        sql`update scheduled_task_event_settings set completed_at = now(), updated_at = now()
              where workspace_id = ${workspaceId} and task_id = ${taskId}`,
      );
    }
  }
  if (undecidedRun) {
    await tx.execute(
      sql`update scheduled_task_event_inbox
            set status = 'held', attempts = 1, held_reason = ${EVENT_WAITS_FOR_RUN_REASON}, retry_at = null
            where workspace_id = ${workspaceId} and task_id = ${taskId} and status = 'pending'
              and ${dayEndsFirst}`,
    );
    await tx.execute(
      sql`update scheduled_task_event_settings set updated_at = now(),
            dispatch_due_at = case when exists (select 1 from scheduled_task_event_inbox waiting
              where waiting.workspace_id = ${workspaceId} and waiting.task_id = ${taskId}
                and waiting.status = 'pending') then now() + interval '10 minutes' end
            where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    );
    return { ...none, start: retry };
  }
  const queued = await tx
    .select({
      inbox: schema.scheduledTaskEventInbox,
      event: {
        id: schema.inboundEvents.id,
        sourceId: schema.inboundEvents.sourceId,
        type: schema.inboundEvents.type,
        occurredAt: schema.inboundEvents.occurredAt,
        subject: schema.inboundEvents.subject,
        summary: schema.inboundEvents.summary,
        url: schema.inboundEvents.url,
        actorKind: schema.inboundEvents.actorKind,
        actorName: schema.inboundEvents.actorName,
        gapBefore: schema.inboundEvents.gapBefore,
        chainDepth: schema.inboundEvents.chainDepth,
        visibility: sql<string | null>`${schema.inboundEvents.data} ->> 'visibility'`,
      },
      sourceKind: schema.eventSources.kind,
      sourceVisibility: schema.eventSources.visibility,
      sourceOwner: schema.eventSources.ownerSubjectId,
    })
    .from(schema.scheduledTaskEventInbox)
    .innerJoin(
      schema.inboundEvents,
      eq(schema.inboundEvents.id, schema.scheduledTaskEventInbox.eventId),
    )
    .innerJoin(schema.eventSources, eq(schema.eventSources.id, schema.inboundEvents.sourceId))
    .where(
      and(
        eq(schema.scheduledTaskEventInbox.workspaceId, workspaceId),
        eq(schema.scheduledTaskEventInbox.taskId, taskId),
        heldIds.length === 0
          ? eq(schema.scheduledTaskEventInbox.status, "pending")
          : or(
              eq(schema.scheduledTaskEventInbox.status, "pending"),
              inArray(schema.scheduledTaskEventInbox.id, heldIds),
            ),
      ),
    )
    .orderBy(schema.scheduledTaskEventInbox.occurredAt, schema.scheduledTaskEventInbox.id);
  if (queued.length === 0) {
    await clearDue();
    return {
      start: retry,
      throttleNotice: null,
      chainLimitNotice: null,
      ownerOnlyNotice: null,
    };
  }
  // A run is one level deeper than its deepest event: leave out the
  // events that would take it past the limit, before the storm guard
  // counts anything, so a loop of automations stops here.
  const limited = queued.filter((entry) => entry.event.chainDepth >= maxChainDepth);
  // An event only the owner may see runs only in an Only me chat of the
  // owner. The chat the run lands in decides: a new chat per run is
  // created Only me; a kept chat (reusable or existing) must itself be
  // Only me, whatever the automation's visibility, as the worker checks
  // at dispatch; and an automation that has no kept chat yet creates one
  // with its own visibility. Any other automation leaves the event out
  // here, before it is batched or counted, with one skipped run receipt
  // and one notice to the owner per streak.
  const ownerOnlyHere =
    facts.task_run_mode === "new_session_per_run" ||
    (facts.kept_chat_visibility === null
      ? facts.task_visibility === "user_private"
      : facts.kept_chat_visibility === "user_private");
  const withheld = ownerOnlyHere
    ? []
    : queued.filter(
        (entry) =>
          entry.event.chainDepth < maxChainDepth &&
          workspaceEventOwnerOnly(entry.sourceKind, entry.event.visibility),
      );
  const pending = queued.filter(
    (entry) => entry.event.chainDepth < maxChainDepth && !withheld.includes(entry),
  );
  let ownerOnlyNotice: EventOwnerOnlyNotice | null = null;
  if (withheld.length > 0) {
    await tx
      .update(schema.scheduledTaskEventInbox)
      .set({ status: "skipped", retryAt: null })
      .where(
        inArray(
          schema.scheduledTaskEventInbox.id,
          withheld.map((entry) => entry.inbox.id),
        ),
      );
    const recorded = await recordSkippedEventRun(tx, {
      accountId: facts.account_id,
      workspaceId,
      taskId,
      authorityRevision: facts.authority_revision,
      executionDigest: facts.execution_digest,
      producerKey: eventOwnerOnlyProducerKey(withheld[0]!.inbox.id),
      reason: EVENT_OWNER_ONLY_REASON,
      oncePerStreak: true,
    });
    if (recorded && facts.session_id !== null) {
      ownerOnlyNotice = {
        taskId,
        taskName: facts.task_name,
        sessionId: facts.session_id,
        withheldEvents: withheld.length,
      };
    }
  }
  let chainLimitNotice: EventChainLimitNotice | null = null;
  if (limited.length > 0) {
    await tx
      .update(schema.scheduledTaskEventInbox)
      .set({ status: "skipped", retryAt: null })
      .where(
        inArray(
          schema.scheduledTaskEventInbox.id,
          limited.map((entry) => entry.inbox.id),
        ),
      );
    const recorded = await recordSkippedEventRun(tx, {
      accountId: facts.account_id,
      workspaceId,
      taskId,
      authorityRevision: facts.authority_revision,
      executionDigest: facts.execution_digest,
      producerKey: eventChainLimitProducerKey(limited[0]!.inbox.id),
      reason: "chain_limit",
    });
    if (recorded && !facts.chain_limit_engaged && facts.session_id !== null) {
      chainLimitNotice = {
        taskId,
        taskName: facts.task_name,
        sessionId: facts.session_id,
        maxChainDepth,
        limitedEvents: limited.length,
      };
    }
  }
  if (pending.length === 0) {
    await clearDue();
    return { start: retry, throttleNotice: null, chainLimitNotice, ownerOnlyNotice };
  }
  const nowMs = asDate(facts.now).getTime();
  const groups = eventRunGroups(pending, {
    // A once-automation finishes after one run, so it takes every event.
    runPerSubject: facts.run_per_subject && !facts.once,
    quietSeconds: facts.quiet_seconds,
  });
  const busy =
    facts.task_run_mode === "new_session_per_run"
      ? await busyEventSubjects(tx, {
          workspaceId,
          taskId,
          subjects: groups.flatMap((group) => (group.subject === null ? [] : [group.subject])),
        })
      : new Set<string>();
  let retried = false;
  const ready = groups.filter((group) => {
    if (group.readyAtMs > nowMs) return false;
    if (group.subject !== null && busy.has(group.subject)) return false;
    if (!group.entries.every(isHeld)) return true;
    if (retried) return false;
    return (retried = true);
  });
  const waiting = groups.filter((group) => !ready.includes(group));
  // When a group still waiting can run: once its quiet period ends, while
  // its subject's previous run is still working after a short recheck, and
  // held events behind another retry a little after it. Only held events of
  // one keep that time themselves; new ones are due through the settings.
  let nextDue: number | null = null;
  for (const group of waiting) {
    const at =
      group.subject !== null && busy.has(group.subject)
        ? Math.max(group.readyAtMs, nowMs + EVENT_SUBJECT_BUSY_RECHECK_MS)
        : group.readyAtMs > nowMs
          ? group.readyAtMs
          : nowMs + HELD_EVENT_RETRY_SPACING_MS;
    await retryHeldAt(group.entries, at);
    if (!group.entries.every(isHeld)) nextDue = nextDue === null ? at : Math.min(nextDue, at);
  }
  if (ready.length === 0) {
    await tx.execute(
      sql`update scheduled_task_event_settings
            set dispatch_due_at = ${nextDue === null ? null : new Date(nextDue).toISOString()}::timestamptz,
              updated_at = now()
            where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    );
    return {
      start: retry,
      throttleNotice: null,
      chainLimitNotice,
      ownerOnlyNotice,
    };
  }
  const allowed = Math.max(0, facts.max_runs_per_hour - facts.recent_occurrences);
  const startable = ready.slice(0, allowed);
  if (startable.length < ready.length) {
    // The storm guard: the groups past the hour's allowance wait in the
    // inbox for the next allowed run (each its own run when runs are
    // per subject, otherwise all together).
    const oldest = facts.oldest_recent_occurrence_at
      ? asDate(facts.oldest_recent_occurrence_at)
      : new Date();
    const resumesAt = new Date(oldest.getTime() + 3_600_000);
    const notify = !facts.throttle_notified && facts.session_id !== null;
    const started: EventOccurrenceToStart[] = [];
    for (const group of startable) {
      started.push(await createEventOccurrence(tx, { workspaceId, taskId, facts }, group));
    }
    for (const group of ready.slice(allowed)) {
      await retryHeldAt(group.entries, resumesAt.getTime());
    }
    await tx.execute(
      sql`update scheduled_task_event_settings
            set throttled_since = coalesce(throttled_since, now()),
              throttle_notified = throttle_notified or ${notify},
              dispatch_due_at = ${resumesAt.toISOString()}::timestamptz, updated_at = now()
            where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    );
    return {
      start: [...retry, ...started],
      throttleNotice: notify
        ? {
            taskId,
            taskName: facts.task_name,
            sessionId: facts.session_id!,
            maxRunsPerHour: facts.max_runs_per_hour,
            resumesAt,
          }
        : null,
      chainLimitNotice,
      ownerOnlyNotice,
    };
  }
  const started: EventOccurrenceToStart[] = [];
  for (const group of startable) {
    started.push(await createEventOccurrence(tx, { workspaceId, taskId, facts }, group));
  }
  await tx.execute(
    sql`update scheduled_task_event_settings
          set dispatch_due_at = ${nextDue === null ? null : new Date(nextDue).toISOString()}::timestamptz,
            throttled_since = null, throttle_notified = false,
            completed_at = case when once then now() else completed_at end, updated_at = now()
          where workspace_id = ${workspaceId} and task_id = ${taskId}`,
  );
  return {
    start: [...retry, ...started],
    throttleNotice: null,
    chainLimitNotice,
    ownerOnlyNotice,
  };
}

export async function markEventOccurrenceStarted(
  db: Database,
  workspaceId: string,
  occurrenceId: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scoped) =>
    scoped.execute(
      sql`update scheduled_task_event_occurrences
        set status = 'started', started_at = now(), start_attempts = start_attempts + 1, last_error = null
        where workspace_id = ${workspaceId} and id = ${occurrenceId} and status = 'pending'`,
    ),
  );
}
