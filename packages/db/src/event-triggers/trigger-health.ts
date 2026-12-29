import { sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { type EventStatusReason, storedStatusReason } from "./status";

/** An automation whose trigger changed state because its source or stream did. */
export type EventTriggerNotice = {
  taskId: string;
  taskName: string;
  /** The chat the owner opens from the notice; null when the automation never ran. */
  sessionId: string | null;
};

/**
 * Block (or unblock) every trigger listening on one stream of a source (the
 * empty stream key is every trigger of a source without streams), with a
 * plain-language reason. Returns the automations whose triggers changed state
 * now, so the owner is told once per episode.
 */
export async function setEventStreamTriggerStatus(
  db: Database,
  workspaceId: string,
  stream: { sourceId: string; streamKey: string },
  status: "active" | "blocked",
  reason: EventStatusReason | null,
): Promise<EventTriggerNotice[]> {
  const stored = storedStatusReason(status, reason);
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const changed = await rawRows<{ task_id: string; was: string }>(
      scoped,
      sql`with previous as (
          select id, status from event_triggers
          where workspace_id = ${workspaceId} and source_id = ${stream.sourceId}
            and stream_key = ${stream.streamKey} and status <> 'disabled'
          for update
        )
        update event_triggers trigger
        set status = ${status}, status_reason = ${stored.statusReason},
          status_reason_code = ${stored.statusReasonCode},
          status_reason_detail = ${stored.statusReasonDetail}, updated_at = now()
        from previous
        where trigger.id = previous.id
          and (trigger.status <> ${status}
            or trigger.status_reason is distinct from ${stored.statusReason}
            or trigger.status_reason_code is distinct from ${stored.statusReasonCode}
            or trigger.status_reason_detail is distinct from ${stored.statusReasonDetail})
        returning trigger.task_id, previous.status as was`,
    );
    const transitioned = [
      ...new Set(changed.filter((row) => row.was !== status).map((row) => row.task_id)),
    ];
    if (transitioned.length === 0) return [];
    const tasks = await rawRows<{ id: string; name: string; session_id: string | null }>(
      scoped,
      sql`select task.id, task.name,
          coalesce(task.reusable_session_id, (
            select run.session_id from scheduled_task_runs run
            where run.workspace_id = task.workspace_id and run.task_id = task.id
              and run.session_id is not null
            order by run.created_at desc limit 1)) as session_id
        from scheduled_tasks task
        where task.workspace_id = ${workspaceId} and task.deleted_at is null
          and task.id in (${sql.join(
            transitioned.map((taskId) => sql`${taskId}::uuid`),
            sql`, `,
          )})
        order by task.id`,
    );
    return tasks.map((task) => ({
      taskId: task.id,
      taskName: task.name,
      sessionId: task.session_id,
    }));
  });
}

/** Identity-only inventory of automations whose inbox is due; every read after it is workspace-scoped. */
export async function listDueEventTriggerTasks(
  db: Database,
  limit = 32,
): Promise<Array<{ taskId: string; workspaceId: string }>> {
  const rows = await rawRows<{ task_id: string; workspace_id: string }>(
    db,
    sql`select * from opengeni_private.list_due_event_trigger_tasks_v1(${limit})`,
  );
  return rows.map((row) => ({ taskId: row.task_id, workspaceId: row.workspace_id }));
}

/** How the triggers of running automations on one source fare. */
export type EventSourceTriggerHealth = {
  /** Triggers of active automations that still listen (a run-once one that ran doesn't) and aren't turned off. */
  live: number;
  /** Of those, the blocked ones, newest first. */
  blocked: Array<{ statusReason: string | null; code: string | null; detail: string | null }>;
};

/** Per source, its live triggers and why the blocked ones are blocked. */
export async function listEventSourceTriggerHealth(
  db: Database,
  workspaceId: string,
  sourceIds: readonly string[],
): Promise<Map<string, EventSourceTriggerHealth>> {
  const health = new Map<string, EventSourceTriggerHealth>();
  if (sourceIds.length === 0) return health;
  const rows = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{
      source_id: string;
      status: string;
      status_reason: string | null;
      status_reason_code: string | null;
      status_reason_detail: string | null;
    }>(
      scoped,
      sql`select trigger.source_id, trigger.status, trigger.status_reason,
          trigger.status_reason_code, trigger.status_reason_detail
        from event_triggers trigger
        join scheduled_tasks task
          on task.id = trigger.task_id and task.workspace_id = trigger.workspace_id
        join scheduled_task_event_settings settings
          on settings.task_id = trigger.task_id and settings.workspace_id = trigger.workspace_id
        where trigger.workspace_id = ${workspaceId} and trigger.status <> 'disabled'
          and task.status = 'active' and task.deleted_at is null
          -- A run-once automation that has run no longer listens.
          and settings.completed_at is null
          and trigger.source_id in (${sql.join(
            sourceIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
        order by trigger.updated_at desc, trigger.id`,
    ),
  );
  for (const row of rows) {
    const entry = health.get(row.source_id) ?? { live: 0, blocked: [] };
    entry.live += 1;
    if (row.status === "blocked") {
      entry.blocked.push({
        statusReason: row.status_reason,
        code: row.status_reason_code,
        detail: row.status_reason_detail,
      });
    }
    health.set(row.source_id, entry);
  }
  return health;
}

/** At most this many events are carried into one run; the rest are counted. */
export const EVENT_OCCURRENCE_CARRIED_EVENTS_MAX = 50;

export const EVENT_OCCURRENCE_SUMMARIES_MAX_BYTES = 60 * 1024;
