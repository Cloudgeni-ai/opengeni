import { sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { EVENT_OWNER_ONLY_REASON } from "./dispatch";
import { eventOccurrenceIdFromProducerKey } from "./occurrences";

/**
 * Before an event run is refused: when the automation's run history already
 * shows this cause and nothing has started since, give the attempt's events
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
