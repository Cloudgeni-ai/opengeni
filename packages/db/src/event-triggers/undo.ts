import type { EventActor } from "@opengeni/contracts";
import { type SQL, eq, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import * as schema from "../schema";
import { type EventTriggerMatcher, storedConditions } from "./deliveries";
import { syncEventSubscriptions } from "./subscriptions";

/**
 * An automation's event triggers and their run policy, as they were stored.
 * The rows are kept as the database wrote them (`to_jsonb`), so a column added
 * later is put back too, and times keep their microseconds: what a run-once
 * automation already used is counted from `armed_at`.
 */
type StoredEvents = { settings: string | null; triggers: string };

/** What puts an automation's event triggers back after its edit is undone. */
export type ScheduledTaskEventsUndo = {
  accountId: string;
  workspaceId: string;
  taskId: string;
  before: StoredEvents;
  after: StoredEvents;
  /** Events that waited for a run when the edit was saved. */
  waitingIds: string[];
};

async function readStoredEvents(
  tx: Database,
  workspaceId: string,
  taskId: string,
): Promise<StoredEvents> {
  const [row] = await rawRows<StoredEvents>(
    tx,
    sql`select
        (select to_jsonb(settings)::text from scheduled_task_event_settings settings
          where settings.workspace_id = ${workspaceId} and settings.task_id = ${taskId}) as settings,
        (select coalesce(jsonb_agg(to_jsonb(trigger) order by trigger.position), '[]')::text
          from event_triggers trigger
          where trigger.workspace_id = ${workspaceId} and trigger.task_id = ${taskId}) as triggers`,
  );
  return row!;
}

/**
 * Run `write` inside an edit's transaction and return what undoes its changes
 * to the automation's event triggers, or null when it changed none.
 */
export async function withScheduledTaskEventsUndo(
  db: Database,
  task: { accountId: string; workspaceId: string; id: string },
  write: (tx: Database) => Promise<void>,
): Promise<ScheduledTaskEventsUndo | null> {
  const { accountId, workspaceId, id: taskId } = task;
  return await withWorkspaceRls(db, workspaceId, async (tx) => {
    // A delivery that queued an event before this lock is committed and read
    // below; a later one waits for the edit.
    await tx.execute(
      sql`select 1 from scheduled_task_event_settings
        where workspace_id = ${workspaceId} and task_id = ${taskId} for update`,
    );
    const before = await readStoredEvents(tx, workspaceId, taskId);
    const waiting = await rawRows<{ id: string }>(
      tx,
      sql`select id from scheduled_task_event_inbox
        where workspace_id = ${workspaceId} and task_id = ${taskId} and status = 'pending'`,
    );
    await write(tx);
    const after = await readStoredEvents(tx, workspaceId, taskId);
    if (after.settings === before.settings && after.triggers === before.triggers) return null;
    return {
      accountId,
      workspaceId,
      taskId,
      before,
      after,
      waitingIds: waiting.map((row) => row.id),
    };
  });
}

type StoredTrigger = {
  id: string;
  source_id: string;
  stream_key: string;
  event_types: string[];
  conditions: unknown;
  include_own_events: boolean;
};

/** What decides which events a trigger hears. */
const heard = (trigger: StoredTrigger) =>
  JSON.stringify([
    trigger.source_id,
    trigger.stream_key,
    trigger.event_types,
    trigger.conditions,
    trigger.include_own_events,
  ]);

/**
 * Put an automation's event triggers back as they were before an edit that
 * was undone, in the transaction that undoes it. Its caller has checked that
 * nobody has changed the automation since.
 *
 * Events that waited when the edit removed the triggers wait again. Of the
 * events that arrived since, the ones only the undone edit asked for start
 * nothing. One that only the earlier triggers would have heard was never
 * queued and is not looked for.
 */
export async function restoreScheduledTaskEvents(
  db: Database,
  undo: ScheduledTaskEventsUndo,
  match: EventTriggerMatcher,
): Promise<void> {
  const { workspaceId, taskId, before } = undo;
  const triggers = JSON.parse(before.triggers) as StoredTrigger[];
  const ofTask: SQL = sql`workspace_id = ${workspaceId} and task_id = ${taskId}`;
  await withWorkspaceRls(db, workspaceId, async (tx) => {
    // No dispatcher claims a run while this decides which events stay.
    await tx.execute(sql`select 1 from scheduled_task_event_settings where ${ofTask} for update`);
    const edited = await rawRows<{ sourceId: string; streamKey: string }>(
      tx,
      sql`delete from event_triggers where ${ofTask}
        returning source_id as "sourceId", stream_key as "streamKey"`,
    );
    // A source deleted since took its triggers with it.
    await tx.execute(
      sql`insert into event_triggers
        select stored.* from jsonb_populate_recordset(
          null::event_triggers, ${before.triggers}::text::jsonb) stored
        where exists (select 1 from event_sources source
          where source.workspace_id = stored.workspace_id and source.id = stored.source_id)`,
    );
    if (before.settings === null) {
      await tx.execute(sql`delete from scheduled_task_event_settings where ${ofTask}`);
    } else {
      // The dispatcher's own columns stay as they are now, and a run-once
      // automation that ran since stays finished.
      await tx.execute(
        sql`insert into scheduled_task_event_settings as settings
          select stored.* from jsonb_populate_record(
            null::scheduled_task_event_settings, ${before.settings}::text::jsonb) stored
          on conflict (task_id) do update set
            max_runs_per_hour = excluded.max_runs_per_hour,
            once = excluded.once,
            completed_at = case when excluded.once
              then coalesce(excluded.completed_at, settings.completed_at) end,
            armed_at = excluded.armed_at,
            throttle_notified = excluded.throttle_notified,
            run_per_subject = excluded.run_per_subject,
            quiet_seconds = excluded.quiet_seconds,
            updated_at = now()`,
      );
    }
    const removed = undo.after.settings === null;
    if (removed && undo.waitingIds.length > 0) {
      await tx.execute(
        sql`update scheduled_task_event_inbox set status = 'pending'
          where ${ofTask} and status = 'skipped'
            and id in (select value::uuid from jsonb_array_elements_text(
              ${JSON.stringify(undo.waitingIds)}::text::jsonb))`,
      );
    }
    await skipEventsOnlyTheEditHeard(tx, undo, triggers, match);
    await syncEventSubscriptions(tx, workspaceId, taskId, edited);
  });
}

async function skipEventsOnlyTheEditHeard(
  tx: Database,
  undo: ScheduledTaskEventsUndo,
  triggers: StoredTrigger[],
  match: EventTriggerMatcher,
): Promise<void> {
  const edited = new Map(
    (JSON.parse(undo.after.triggers) as StoredTrigger[]).map((trigger) => [
      trigger.id,
      heard(trigger),
    ]),
  );
  const unchanged = new Set(
    triggers
      .filter((trigger) => edited.get(trigger.id) === heard(trigger))
      .map((trigger) => trigger.id),
  );
  const waiting = await tx
    .select({
      id: schema.scheduledTaskEventInbox.id,
      triggerIds: schema.scheduledTaskEventInbox.triggerIds,
      event: schema.inboundEvents,
    })
    .from(schema.scheduledTaskEventInbox)
    .innerJoin(
      schema.inboundEvents,
      eq(schema.inboundEvents.id, schema.scheduledTaskEventInbox.eventId),
    )
    .where(
      sql`${schema.scheduledTaskEventInbox.workspaceId} = ${undo.workspaceId}
        and ${schema.scheduledTaskEventInbox.taskId} = ${undo.taskId}
        and ${schema.scheduledTaskEventInbox.status} = 'pending'`,
    );
  const earlier = new Set(undo.waitingIds);
  const refused = waiting.filter(({ id, triggerIds, event }) => {
    if (earlier.has(id) || triggerIds.some((trigger) => unchanged.has(trigger))) return false;
    return !triggers.some((trigger) => {
      const conditions = storedConditions.safeParse(trigger.conditions);
      return (
        conditions.success &&
        trigger.source_id === event.sourceId &&
        trigger.stream_key === event.streamKey &&
        match(
          {
            type: event.type,
            subject: event.subject,
            summary: event.summary,
            url: event.url,
            actor: { kind: event.actorKind, name: event.actorName } as EventActor,
            data: event.data,
          },
          {
            eventTypes: trigger.event_types,
            conditions: conditions.data,
            includeOwnEvents: trigger.include_own_events,
          },
        )
      );
    });
  });
  if (refused.length === 0) return;
  await tx.execute(
    sql`update scheduled_task_event_inbox set status = 'skipped'
      where workspace_id = ${undo.workspaceId} and task_id = ${undo.taskId}
        and status = 'pending'
        and id in (select value::uuid from jsonb_array_elements_text(
          ${JSON.stringify(refused.map((row) => row.id))}::text::jsonb))`,
  );
}
