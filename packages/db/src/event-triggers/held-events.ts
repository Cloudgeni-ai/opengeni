import { sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { EVENT_OWNER_ONLY_REASON, selfPauseReason } from "./dispatch";
import { eventOccurrenceIdFromProducerKey } from "./occurrences";

/**
 * Before an event run is refused: when the automation's run history already
 * shows this cause, and since then nothing has started, nobody edited the
 * automation, asked to run the event or dismissed one, give the attempt's events
 * back (migration 2131) without another run, and return true. So a cause that
 * lasts a day is one run, however often its events are tried. False: record
 * the refusal as usual, which gives them back as well. The task lock orders
 * this with a refusal of another attempt being recorded.
 */
export async function holdEventForListedCause(
  db: Database,
  input: { workspaceId: string; taskId: string; producerKey: string; reason: string },
): Promise<boolean> {
  const occurrenceId = eventOccurrenceIdFromProducerKey(input.producerKey);
  // A rule of the automation, not something that passes: the event is left out.
  if (!occurrenceId || input.reason === EVENT_OWNER_ONLY_REASON) return false;
  return await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    await tx.execute(sql`select 1 from scheduled_tasks
      where workspace_id = ${input.workspaceId} and id = ${input.taskId} for update`);
    const listed = await rawRows(
      tx,
      sql`select 1 from scheduled_task_runs listed
        where listed.workspace_id = ${input.workspaceId} and listed.task_id = ${input.taskId}
          and listed.trigger_type = 'event' and listed.error = ${input.reason}
          and listed.created_at > now() - interval '24 hours'
          and listed.created_at >= (select task.updated_at from scheduled_tasks task
            where task.workspace_id = listed.workspace_id and task.id = listed.task_id)
          and not exists (select 1 from scheduled_task_event_inbox asked
            where asked.workspace_id = listed.workspace_id and asked.task_id = listed.task_id
              and asked.attempts > 0 and asked.requested_at > listed.created_at
              and (asked.occurrence_id = ${occurrenceId} or asked.status = 'skipped'))
          and not exists (select 1 from scheduled_task_runs later
            where later.workspace_id = listed.workspace_id and later.task_id = listed.task_id
              and later.created_at > listed.created_at and later.session_id is not null
              and later.error is distinct from listed.error)
        limit 1`,
    );
    if (listed.length === 0) return false;
    // Nothing is given back when the attempt has a run: its receipt answers.
    await tx.execute(sql`select return_unstarted_event_occurrence(
      ${input.workspaceId}, ${occurrenceId}, ${input.reason})`);
    return await gaveBack(tx, input.workspaceId, occurrenceId);
  });
}

/**
 * An event attempt finds its automation paused before it has a run: when the
 * automation paused itself, its events go back to wait until it is turned on
 * again. Turned on again since the caller looked, they are tried again within
 * seconds. A person's own pause drops them, as it does every event.
 */
export async function holdEventOfSelfPausedTask(
  db: Database,
  input: { workspaceId: string; taskId: string; producerKey: string },
): Promise<void> {
  const occurrenceId = eventOccurrenceIdFromProducerKey(input.producerKey);
  if (!occurrenceId) return;
  await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const [task] = await rawRows<{ status: string }>(
      tx,
      sql`select status from scheduled_tasks where workspace_id = ${input.workspaceId}
        and id = ${input.taskId} and deleted_at is null for share`,
    );
    if (!task) return;
    const reason =
      task.status === "active"
        ? "scheduled_task_paused_before_claim"
        : await selfPauseReason(tx, input.workspaceId, input.taskId);
    if (reason === null) return;
    await tx.execute(sql`select return_unstarted_event_occurrence(
      ${input.workspaceId}, ${occurrenceId}, ${reason})`);
  });
}

/** Whether the event attempt a producer key names has given its events back. */
export async function eventOccurrenceGaveBack(
  db: Database,
  workspaceId: string,
  producerKey: string,
): Promise<boolean> {
  const occurrenceId = eventOccurrenceIdFromProducerKey(producerKey);
  if (!occurrenceId) return false;
  return await withWorkspaceRls(db, workspaceId, (scoped) =>
    gaveBack(scoped, workspaceId, occurrenceId),
  );
}

/** What of an automation's events came back and still waits for an attempt. */
export type HeldEventCounts = { retrying: number; waiting: number; nextRetryAt: Date | null };

/** Held events per automation; one without any has no entry. */
export async function heldEventCounts(
  scoped: Database,
  workspaceId: string,
  taskIds: readonly string[],
): Promise<Map<string, HeldEventCounts>> {
  if (taskIds.length === 0) return new Map();
  const rows = await rawRows<{
    task_id: string;
    retrying: number;
    waiting: number;
    next_retry_at: Date | string | null;
  }>(
    scoped,
    sql`select task_id, count(retry_at)::int as retrying,
        (count(*) - count(retry_at))::int as waiting, min(retry_at) as next_retry_at
      from scheduled_task_event_inbox
      where workspace_id = ${workspaceId} and attempts > 0 and status = 'held'
        and task_id in (${sql.join(
          taskIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
      group by task_id`,
  );
  return new Map(
    rows.map((row) => [
      row.task_id,
      {
        retrying: row.retrying,
        waiting: row.waiting,
        nextRetryAt: row.next_retry_at === null ? null : new Date(row.next_retry_at),
      },
    ]),
  );
}

/**
 * Try an automation's held events now, in the caller's transaction, and return
 * how many. `requested`: a person asked, for every one of them, and they count
 * as new for the next 24 hours. Otherwise the automation changed, which may
 * have fixed what stopped them: only those still tried by themselves.
 */
export async function retryHeldEvents(
  scoped: Database,
  input: { workspaceId: string; taskId: string; requested: boolean },
): Promise<number> {
  const [row] = await rawRows<{ retried: number }>(
    scoped,
    sql`select retry_held_events(
      ${input.workspaceId}, ${input.taskId}, ${input.requested}) as retried`,
  );
  return row?.retried ?? 0;
}

/**
 * Start an automation's held events, as a person asks: all of them, whatever
 * their age. Null, and nothing starts, while the automation isn't active: it
 * would drop events that are to be tried. Call it, like
 * {@link dismissHeldEvents}, in a transaction that holds no other lock: it
 * takes the settings row first, as the dispatcher does, and a dispatcher that
 * holds it may need the automation's row.
 */
export async function runHeldEvents(
  db: Database,
  input: { workspaceId: string; taskId: string },
): Promise<number | null> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    await lockEventSettings(scoped, input);
    const active = await rawRows(
      scoped,
      sql`select 1 from scheduled_tasks where workspace_id = ${input.workspaceId}
        and id = ${input.taskId} and status = 'active' and deleted_at is null`,
    );
    if (active.length === 0) return null;
    const retried = await retryHeldEvents(scoped, { ...input, requested: true });
    // Also when a run-once automation has run since: this is one more, asked for.
    if (retried > 0) {
      await scoped.execute(sql`update scheduled_task_event_settings set armed_at = now()
        where workspace_id = ${input.workspaceId} and task_id = ${input.taskId} and once`);
    }
    return retried;
  });
}

async function lockEventSettings(
  scoped: Database,
  input: { workspaceId: string; taskId: string },
): Promise<void> {
  await scoped.execute(sql`select 1 from scheduled_task_event_settings
    where workspace_id = ${input.workspaceId} and task_id = ${input.taskId} for update`);
}

/**
 * Leave an automation's held events out for good, and return how many. A cause
 * that still stops the next event is then listed, and told, again.
 */
export async function dismissHeldEvents(
  db: Database,
  input: { workspaceId: string; taskId: string },
): Promise<number> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    await lockEventSettings(scoped, input);
    const rows = await rawRows(
      scoped,
      sql`update scheduled_task_event_inbox
        set status = 'skipped', retry_at = null, requested_at = now()
        where id in (select id from scheduled_task_event_inbox
          where workspace_id = ${input.workspaceId} and task_id = ${input.taskId}
            and attempts > 0 and status = 'held'
          order by id for update)
        returning id`,
    );
    return rows.length;
  });
}

async function gaveBack(
  scoped: Database,
  workspaceId: string,
  occurrenceId: string,
): Promise<boolean> {
  const rows = await rawRows(
    scoped,
    sql`select 1 from scheduled_task_event_occurrences
      where workspace_id = ${workspaceId} and id = ${occurrenceId} and returned_at is not null`,
  );
  return rows.length > 0;
}
