import { sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { EVENT_OWNER_ONLY_REASON } from "./dispatch";
import { eventOccurrenceIdFromProducerKey } from "./occurrences";

/**
 * Before an event run is refused: when the automation's run history already
 * shows this cause, and since then nothing has started, nobody edited the
 * automation and nobody asked to run the event, give the attempt's events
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
              and asked.occurrence_id = ${occurrenceId} and asked.requested_at > listed.created_at)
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
 * would drop events that are to be tried.
 */
export async function runHeldEvents(
  db: Database,
  input: { workspaceId: string; taskId: string },
): Promise<number | null> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    // A share lock: the dispatcher may write a run of this automation while it
    // holds the events this waits for.
    const active = await rawRows(
      scoped,
      sql`select 1 from scheduled_tasks where workspace_id = ${input.workspaceId}
        and id = ${input.taskId} and status = 'active' and deleted_at is null for share`,
    );
    return active.length === 0
      ? null
      : await retryHeldEvents(scoped, { ...input, requested: true });
  });
}

/** Leave an automation's held events out for good, and return how many. */
export async function dismissHeldEvents(
  db: Database,
  input: { workspaceId: string; taskId: string },
): Promise<number> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    const rows = await rawRows(
      scoped,
      sql`update scheduled_task_event_inbox set status = 'skipped', retry_at = null
        where workspace_id = ${input.workspaceId} and task_id = ${input.taskId}
          and attempts > 0 and status = 'held'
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
