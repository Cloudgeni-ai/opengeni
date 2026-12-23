import {
  DEFAULT_EVENT_RUNS_PER_HOUR,
  type EventSourceKind,
  type EventTrigger,
  type ParsedEventTriggerInput,
  type ScheduledTaskEvents,
} from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceRls } from "../database";
import { storedConditions } from "./deliveries";
import { heldEventCounts } from "./held-events";
import { statusReasonFields } from "./status";

type TriggerRow = typeof schema.eventTriggers.$inferSelect;

function mapTrigger(row: TriggerRow, sourceKind: EventSourceKind): EventTrigger {
  const conditions = storedConditions.safeParse(row.conditions);
  return {
    id: row.id,
    sourceId: row.sourceId,
    sourceKind,
    eventTypes: row.eventTypes,
    conditions: conditions.success ? conditions.data : [],
    includeOwnEvents: row.includeOwnEvents,
    arguments: row.arguments ?? null,
    status: row.status as EventTrigger["status"],
    ...statusReasonFields(row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The event triggers and event run policy of automations that have them. */
export async function getScheduledTaskEvents(
  db: Database,
  workspaceId: string,
  taskIds: string[],
): Promise<Map<string, ScheduledTaskEvents>> {
  const result = new Map<string, ScheduledTaskEvents>();
  if (taskIds.length === 0) return result;
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const settings = await scoped
      .select()
      .from(schema.scheduledTaskEventSettings)
      .where(
        and(
          eq(schema.scheduledTaskEventSettings.workspaceId, workspaceId),
          inArray(schema.scheduledTaskEventSettings.taskId, taskIds),
        ),
      );
    if (settings.length === 0) return result;
    const triggers = await scoped
      .select({ trigger: schema.eventTriggers, sourceKind: schema.eventSources.kind })
      .from(schema.eventTriggers)
      .innerJoin(schema.eventSources, eq(schema.eventSources.id, schema.eventTriggers.sourceId))
      .where(
        and(
          eq(schema.eventTriggers.workspaceId, workspaceId),
          inArray(
            schema.eventTriggers.taskId,
            settings.map((row) => row.taskId),
          ),
        ),
      )
      .orderBy(schema.eventTriggers.taskId, schema.eventTriggers.position);
    const heldByTask = await heldEventCounts(
      scoped,
      workspaceId,
      settings.map((row) => row.taskId),
    );
    for (const row of settings) {
      const held = heldByTask.get(row.taskId);
      result.set(row.taskId, {
        triggers: triggers
          .filter((entry) => entry.trigger.taskId === row.taskId)
          .map((entry) => mapTrigger(entry.trigger, entry.sourceKind as EventSourceKind)),
        maxRunsPerHour: row.maxRunsPerHour,
        once: row.once,
        runPerSubject: row.runPerSubject,
        quietSeconds: row.quietSeconds,
        completedAt: row.completedAt?.toISOString() ?? null,
        throttledSince: row.throttledSince?.toISOString() ?? null,
        ...(held
          ? { held: { ...held, nextRetryAt: held.nextRetryAt?.toISOString() ?? null } }
          : {}),
      });
    }
    return result;
  });
}

/**
 * Replace an automation's event triggers and set its event run policy. A
 * trigger keeps its id while its position stays, so runs keep pointing at it.
 * No triggers removes the policy too; the automation is a plain schedule
 * again. `once` re-arms whenever it is set. MCP triggers carry the stream key
 * of their subscription, which is created here when missing.
 */
export async function setScheduledTaskEvents(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    taskId: string;
    triggers: Array<ParsedEventTriggerInput & { streamKey?: string }>;
    maxRunsPerHour?: number | undefined;
    once?: boolean | undefined;
    runPerSubject?: boolean | undefined;
    /** Null goes back to the default settle delay; undefined keeps what is stored. */
    quietSeconds?: number | null | undefined;
  },
): Promise<ScheduledTaskEvents | null> {
  await withWorkspaceRls(db, input.workspaceId, async (scoped) =>
    scoped.transaction(async (tx) => {
      await tx.execute(
        sql`select id from scheduled_tasks where workspace_id = ${input.workspaceId} and id = ${input.taskId} for update`,
      );
      const previous = await tx
        .select({
          sourceId: schema.eventTriggers.sourceId,
          streamKey: schema.eventTriggers.streamKey,
        })
        .from(schema.eventTriggers)
        .where(
          and(
            eq(schema.eventTriggers.workspaceId, input.workspaceId),
            eq(schema.eventTriggers.taskId, input.taskId),
          ),
        );
      if (input.triggers.length === 0) {
        await tx
          .delete(schema.eventTriggers)
          .where(
            and(
              eq(schema.eventTriggers.workspaceId, input.workspaceId),
              eq(schema.eventTriggers.taskId, input.taskId),
            ),
          );
        await tx
          .delete(schema.scheduledTaskEventSettings)
          .where(
            and(
              eq(schema.scheduledTaskEventSettings.workspaceId, input.workspaceId),
              eq(schema.scheduledTaskEventSettings.taskId, input.taskId),
            ),
          );
        await tx.execute(
          sql`update scheduled_task_event_inbox set status = 'skipped', retry_at = null
            where workspace_id = ${input.workspaceId} and task_id = ${input.taskId}
              and status in ('pending', 'held')`,
        );
        await syncEventSubscriptions(tx, input.workspaceId, input.taskId, previous);
        return;
      }
      await tx
        .insert(schema.scheduledTaskEventSettings)
        .values({
          taskId: input.taskId,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          maxRunsPerHour: input.maxRunsPerHour ?? DEFAULT_EVENT_RUNS_PER_HOUR,
          once: input.once ?? false,
          runPerSubject: input.runPerSubject ?? false,
          quietSeconds: input.quietSeconds ?? null,
        })
        .onConflictDoUpdate({
          target: schema.scheduledTaskEventSettings.taskId,
          set: {
            ...(input.maxRunsPerHour !== undefined ? { maxRunsPerHour: input.maxRunsPerHour } : {}),
            ...(input.runPerSubject !== undefined ? { runPerSubject: input.runPerSubject } : {}),
            ...(input.quietSeconds !== undefined ? { quietSeconds: input.quietSeconds } : {}),
            ...(input.once !== undefined
              ? input.once
                ? { once: true, completedAt: null, armedAt: sql`now()` }
                : { once: false, completedAt: null }
              : {}),
            updatedAt: sql`now()`,
          },
        });
      const existing = await tx
        .select()
        .from(schema.eventTriggers)
        .where(
          and(
            eq(schema.eventTriggers.workspaceId, input.workspaceId),
            eq(schema.eventTriggers.taskId, input.taskId),
          ),
        );
      const byPosition = new Map(existing.map((row) => [row.position, row]));
      for (const [position, trigger] of input.triggers.entries()) {
        const values = {
          sourceId: trigger.sourceId,
          eventTypes: trigger.eventTypes,
          conditions: trigger.conditions,
          includeOwnEvents: trigger.includeOwnEvents,
          arguments: trigger.arguments ?? null,
          streamKey: trigger.streamKey ?? "",
          status: "active",
          statusReason: null,
          statusReasonCode: null,
          statusReasonDetail: null,
        };
        const current = byPosition.get(position);
        if (current) {
          await tx
            .update(schema.eventTriggers)
            .set({ ...values, updatedAt: sql`now()` })
            .where(eq(schema.eventTriggers.id, current.id));
        } else {
          await tx.insert(schema.eventTriggers).values({
            ...values,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            taskId: input.taskId,
            position,
          });
        }
      }
      const stale = existing.filter((row) => row.position >= input.triggers.length);
      if (stale.length > 0) {
        await tx.delete(schema.eventTriggers).where(
          inArray(
            schema.eventTriggers.id,
            stale.map((row) => row.id),
          ),
        );
      }
      await syncEventSubscriptions(tx, input.workspaceId, input.taskId, previous);
    }),
  );
  return (
    (await getScheduledTaskEvents(db, input.workspaceId, [input.taskId])).get(input.taskId) ?? null
  );
}

/**
 * Create the MCP subscriptions an automation's triggers want and wake every
 * subscription and source feed it uses or used, so the pumps start, keep or
 * end each one now instead of at its next poll or refresh. The pumps decide
 * from the committed triggers and automation whether a subscription or feed
 * is still wanted, so this may run before a status change in the same
 * transaction.
 */
export async function syncEventSubscriptions(
  tx: Database,
  workspaceId: string,
  taskId: string,
  previous: ReadonlyArray<{ sourceId: string; streamKey: string }> = [],
): Promise<void> {
  await tx.execute(
    sql`insert into mcp_event_subscriptions (
        account_id, workspace_id, source_id, stream_key, event_name, arguments
      )
      select distinct on (trigger.source_id, trigger.stream_key)
        trigger.account_id, trigger.workspace_id, trigger.source_id, trigger.stream_key,
        trigger.event_types[1], coalesce(trigger.arguments, '{}'::jsonb)
      from event_triggers trigger
      join scheduled_tasks task
        on task.id = trigger.task_id and task.workspace_id = trigger.workspace_id
      join event_sources source
        on source.id = trigger.source_id and source.workspace_id = trigger.workspace_id
      where trigger.workspace_id = ${workspaceId} and trigger.task_id = ${taskId}
        and trigger.stream_key <> '' and trigger.status <> 'disabled'
        and source.kind = 'mcp' and task.deleted_at is null
      order by trigger.source_id, trigger.stream_key
      on conflict (source_id, stream_key) do nothing`,
  );
  const earlier = previous.filter((entry) => entry.streamKey !== "");
  await tx.execute(
    sql`update mcp_event_subscriptions subscription
      set next_action_at = now(), updated_at = now()
      where subscription.workspace_id = ${workspaceId} and subscription.next_action_at > now()
        and (
          (subscription.source_id, subscription.stream_key) in (
            select trigger.source_id, trigger.stream_key from event_triggers trigger
            where trigger.workspace_id = ${workspaceId} and trigger.task_id = ${taskId}
              and trigger.stream_key <> '')
          ${
            earlier.length > 0
              ? sql`or (subscription.source_id, subscription.stream_key) in (${sql.join(
                  earlier.map((entry) => sql`(${entry.sourceId}::uuid, ${entry.streamKey})`),
                  sql`, `,
                )})`
              : sql``
          }
        )`,
  );
  await tx.execute(
    sql`update event_source_feeds feed
      set next_action_at = now(), updated_at = now()
      where feed.workspace_id = ${workspaceId} and feed.next_action_at > now()
        and (
          feed.source_id in (
            select trigger.source_id from event_triggers trigger
            where trigger.workspace_id = ${workspaceId} and trigger.task_id = ${taskId})
          ${
            previous.length > 0
              ? sql`or feed.source_id in (${sql.join(
                  previous.map((entry) => sql`${entry.sourceId}::uuid`),
                  sql`, `,
                )})`
              : sql``
          }
        )`,
  );
}

/** A resumed automation starts over: `once` can fire again and the guard forgets the past episode. */
export async function rearmScheduledTaskEvents(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, async (scoped) => {
    await scoped.execute(
      sql`update scheduled_task_event_settings
        set armed_at = now(), completed_at = null, throttle_notified = false, updated_at = now()
        where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    );
    await syncEventSubscriptions(scoped, workspaceId, taskId);
  });
}

/**
 * Have the pumps look at an automation's MCP streams and source feeds now,
 * after it was paused, resumed or deleted, so a stream nothing wants is ended
 * at once and a feed starts reading as soon as an automation listens again.
 */
export async function wakeScheduledTaskEventSubscriptions(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scoped) =>
    syncEventSubscriptions(scoped, workspaceId, taskId),
  );
}
