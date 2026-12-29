import {
  type InboundEvent,
  InboundEventSummary,
  type ScheduledTaskRunEventOccurrence,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { PrivateSubjectId } from "../private-subject";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { getInboundEvents } from "./inbound-events";
import { UUID_PATTERN } from "../column-values";
import { turnHasLimitedCredential } from "../turn-initiator";

/** Why an automation's run was skipped: another automation of its agent took the same delivery. */
export const EVENT_DUPLICATE_AGENT_RUN_REASON = "duplicate_agent_run";

/** The producer key of the skipped run that records one delivery left to another automation of the agent. */
export function eventDuplicateAgentRunProducerKey(deliveryId: string, taskId: string): string {
  return `scheduled-task-event-duplicate:${deliveryId}:${taskId}`;
}

export type SkippedEventRunInput = {
  accountId: string;
  workspaceId: string;
  taskId: string;
  authorityRevision: number;
  executionDigest: string | null;
  producerKey: string;
  reason: string;
  /** Not when the automation's latest run is already this skip. */
  oncePerStreak?: boolean;
};

/**
 * A run history record of events an automation did not run on: a skipped
 * run with a retryable admission refusal, never started. Reasons:
 * `chain_limit` and `duplicate_agent_run` (another automation of the same
 * agent took the delivery; migration 1565). Recorded in a savepoint, so an
 * automation the refusal guard won't take (one that changed meanwhile)
 * still dispatches; returns whether it was recorded.
 */
export async function recordSkippedEventRun(
  tx: Database,
  input: SkippedEventRunInput,
): Promise<boolean> {
  const refusal = JSON.stringify({ version: 1, reason: input.reason, retryable: true });
  if (input.oncePerStreak) {
    const [latest] = await rawRows<{ error: string | null }>(
      tx,
      sql`select error from scheduled_task_runs
        where workspace_id = ${input.workspaceId} and task_id = ${input.taskId}
        order by created_at desc, id desc limit 1`,
    );
    if (latest?.error === input.reason) return false;
  }
  try {
    return await tx.transaction(async (savepoint) => {
      const rows = await rawRows<{ id: string }>(
        savepoint,
        sql`insert into scheduled_task_runs (account_id, workspace_id, task_id,
            task_authority_revision, task_execution_digest, trigger_type, producer_key,
            fired_at, completed_at, action_kind, status, error, admission_refusal)
          values (${input.accountId}, ${input.workspaceId}, ${input.taskId},
            ${input.authorityRevision}, ${input.executionDigest}, 'event', ${input.producerKey},
            now(), now(), 'agent_turn', 'skipped', ${input.reason}, ${refusal}::jsonb)
          on conflict do nothing
          returning id`,
      );
      return rows.length > 0;
    });
  } catch {
    return false;
  }
}

/** A failed start is retried by the dispatcher with a growing delay, up to ten minutes. */
export async function recordEventOccurrenceStartFailure(
  db: Database,
  workspaceId: string,
  occurrenceId: string,
  error: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scoped) =>
    scoped.execute(
      sql`with failed as (
          update scheduled_task_event_occurrences
          set start_attempts = start_attempts + 1, last_error = left(${error}, 1000)
          where workspace_id = ${workspaceId} and id = ${occurrenceId} and status = 'pending'
          returning task_id, start_attempts
        )
        update scheduled_task_event_settings settings
        set dispatch_due_at = case
            -- A due time that is only the claim's start deadline gives way
            -- to the backoff, unless new events wait for it.
            when settings.dispatch_due_at = settings.dispatch_start_deadline_at
              and not exists (select 1 from scheduled_task_event_inbox inbox
                where inbox.workspace_id = settings.workspace_id
                  and inbox.task_id = settings.task_id and inbox.status = 'pending')
            then retry.at
            else least(coalesce(settings.dispatch_due_at, 'infinity'::timestamptz), retry.at) end,
          dispatch_start_deadline_at = null,
          updated_at = now()
        from failed
        cross join lateral (select now() + make_interval(
          secs => least(600, 5 * power(2, least(failed.start_attempts, 8)))::double precision) as at) retry
        where settings.workspace_id = ${workspaceId} and settings.task_id = failed.task_id`,
    ),
  );
}

/** The occurrence an event run carries, with full event data while the events are kept. */
export type EventOccurrenceForRun = {
  id: string;
  taskId: string;
  triggerIds: string[];
  eventCount: number;
  gapBefore: boolean;
  summaries: InboundEventSummary[];
  events: InboundEvent[];
};

const storedSummaries = z.array(InboundEventSummary);

/** What a run history keeps of an event its reader may not see: which event it was, never its content. */
export const REDACTED_EVENT_SUMMARY = {
  subject: null,
  summary: "",
  url: null,
  actor: { kind: "unknown", name: null },
} as const;

/**
 * A "This workspace" event (one person's view of Opengeni itself) whose
 * `data.visibility` is not `workspace`: about their private meeting or chat,
 * an Only me App or a member's usage, so only the automation's owner may see
 * it. Its run is an Only me chat whatever the automation's visibility, and
 * other readers of the run history get it redacted. A missing value (data
 * cut down, or stored before the field existed) counts as private.
 */
export function workspaceEventOwnerOnly(sourceKind: string, visibility: unknown): boolean {
  return sourceKind === "workspace" && visibility !== "workspace";
}

/** Whether an occurrence's stored events include one only the automation's owner may see. */
function storedEventsOwnerOnly(events: unknown): boolean {
  // Exactly the database fences' rule (any stored event with ownerOnly
  // true), read from the raw JSON: the prompt loads events by id, so a
  // summary this release can't parse must still count.
  return (
    Array.isArray(events) &&
    events.some(
      (event) =>
        typeof event === "object" &&
        event !== null &&
        (event as { ownerOnly?: unknown }).ownerOnly === true,
    )
  );
}

/**
 * Whether the event run a producer key names carries an event only the
 * automation's owner may see. Such a run runs in an Only me chat of the
 * owner, or not at all (an automation that continues a shared chat).
 */
export async function eventProducerOwnerOnly(
  db: Database,
  workspaceId: string,
  producerKey: string | null | undefined,
): Promise<boolean> {
  const occurrenceId = eventOccurrenceIdFromProducerKey(producerKey);
  if (!occurrenceId) return false;
  const [row] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ events: unknown }>(
      scoped,
      sql`select events from scheduled_task_event_occurrences
        where workspace_id = ${workspaceId} and id = ${occurrenceId}::uuid`,
    ),
  );
  return row ? storedEventsOwnerOnly(row.events) : false;
}

/** Whether the event run a producer key names carries an event a limited credential sent or caused. */
export async function eventProducerLimited(
  db: Database,
  workspaceId: string,
  producerKey: string | null | undefined,
): Promise<boolean> {
  const occurrenceId = eventOccurrenceIdFromProducerKey(producerKey);
  if (!occurrenceId) return false;
  const events = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ limited: boolean | null; turn_id: string | null }>(
      scoped,
      sql`select distinct
          (delivery.limited_credential is true or event.limited_credential is true) as limited,
          case when source.kind = 'workspace' then event.data ->> 'turnId' end as turn_id
        from scheduled_task_event_occurrences occurrence
        join inbound_events event
          on event.workspace_id = occurrence.workspace_id and event.id = any(occurrence.event_ids)
        join event_sources source on source.id = event.source_id
        left join event_deliveries delivery on delivery.id = event.delivery_id
        where occurrence.workspace_id = ${workspaceId} and occurrence.id = ${occurrenceId}::uuid`,
    ),
  );
  if (events.some((event) => event.limited === true)) return true;
  for (const { turn_id: turnId } of events) {
    if (turnId && UUID_PATTERN.test(turnId)) {
      if (await turnHasLimitedCredential(db, workspaceId, turnId)) return true;
    }
  }
  return false;
}

/** Whether an automation run is an event run carrying an event only its owner may see. */
export async function scheduledTaskRunOwnerOnly(
  db: Database,
  workspaceId: string,
  runId: string,
): Promise<boolean> {
  const [run] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ producer_key: string | null }>(
      scoped,
      sql`select producer_key from scheduled_task_runs
        where workspace_id = ${workspaceId} and id = ${runId}::uuid and trigger_type = 'event'`,
    ),
  );
  return run ? await eventProducerOwnerOnly(db, workspaceId, run.producer_key) : false;
}

/**
 * A run's events as one reader may see them: an event only the automation's
 * owner may see keeps only which event it was for anyone else. A This
 * workspace event stored before `ownerOnly` was stated counts as one.
 */
export function eventSummariesForReader(
  events: readonly InboundEventSummary[],
  reader: { ownerSubjectId: string | null; readerSubjectId: PrivateSubjectId | null },
): InboundEventSummary[] {
  const owner = reader.ownerSubjectId !== null && reader.readerSubjectId === reader.ownerSubjectId;
  if (owner) return [...events];
  return events.map((event) =>
    event.ownerOnly === true || (event.sourceKind === "workspace" && event.ownerOnly !== false)
      ? { ...event, ...REDACTED_EVENT_SUMMARY }
      : event,
  );
}

export async function getEventOccurrenceForRun(
  db: Database,
  workspaceId: string,
  occurrenceId: string,
): Promise<EventOccurrenceForRun | null> {
  const [row] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    scoped
      .select()
      .from(schema.scheduledTaskEventOccurrences)
      .where(
        and(
          eq(schema.scheduledTaskEventOccurrences.workspaceId, workspaceId),
          eq(schema.scheduledTaskEventOccurrences.id, occurrenceId),
        ),
      )
      .limit(1),
  );
  if (!row) return null;
  const summaries = storedSummaries.safeParse(row.events);
  return {
    id: row.id,
    taskId: row.taskId,
    triggerIds: row.triggerIds,
    eventCount: row.eventCount,
    gapBefore: row.gapBefore,
    summaries: summaries.success ? summaries.data : [],
    events: await getInboundEvents(db, workspaceId, row.eventIds),
  };
}

const OCCURRENCE_PRODUCER_KEY = /^scheduled-task-event:([0-9a-f-]{36})$/u;

/** The occurrence id an event run's producer key names. */
export function eventOccurrenceIdFromProducerKey(
  producerKey: string | null | undefined,
): string | null {
  return producerKey ? (OCCURRENCE_PRODUCER_KEY.exec(producerKey)?.[1] ?? null) : null;
}

/** The occurrence an event run was started for, found through the run's producer key. */
export async function getEventOccurrenceForScheduledTaskRun(
  db: Database,
  workspaceId: string,
  runId: string,
): Promise<EventOccurrenceForRun | null> {
  const [run] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ producer_key: string | null }>(
      scoped,
      sql`select producer_key from scheduled_task_runs
        where workspace_id = ${workspaceId} and id = ${runId} and trigger_type = 'event'`,
    ),
  );
  const occurrenceId = eventOccurrenceIdFromProducerKey(run?.producer_key);
  return occurrenceId ? await getEventOccurrenceForRun(db, workspaceId, occurrenceId) : null;
}

/** The events each event run carried, keyed by run id. */
export async function getScheduledTaskRunEventOccurrences(
  db: Database,
  workspaceId: string,
  runIds: string[],
): Promise<Map<string, ScheduledTaskRunEventOccurrence>> {
  const result = new Map<string, ScheduledTaskRunEventOccurrence>();
  if (runIds.length === 0) return result;
  const rows = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ run_id: string; trigger_ids: string[]; event_count: number; events: unknown }>(
      scoped,
      sql`select run.id as run_id, occurrence.trigger_ids, occurrence.event_count, occurrence.events
        from scheduled_task_runs run
        join scheduled_task_event_occurrences occurrence
          on occurrence.workspace_id = run.workspace_id and occurrence.task_id = run.task_id
          and run.producer_key = 'scheduled-task-event:' || occurrence.id::text
        where run.workspace_id = ${workspaceId} and run.trigger_type = 'event'
          and run.id in (${sql.join(
            runIds.map((runId) => sql`${runId}::uuid`),
            sql`, `,
          )})`,
    ),
  );
  for (const row of rows) {
    const summaries = storedSummaries.safeParse(row.events);
    result.set(row.run_id, {
      triggerIds: row.trigger_ids,
      eventCount: row.event_count,
      events: summaries.success ? summaries.data : [],
    });
  }
  return result;
}

/** One event run's automation and the events it carried; null for any other run. */
export async function getEventRunOccurrence(
  db: Database,
  workspaceId: string,
  runId: string,
): Promise<{ taskId: string; occurrence: ScheduledTaskRunEventOccurrence } | null> {
  const [row] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ task_id: string; trigger_ids: string[]; event_count: number; events: unknown }>(
      scoped,
      sql`select run.task_id, occurrence.trigger_ids, occurrence.event_count, occurrence.events
        from scheduled_task_runs run
        join scheduled_task_event_occurrences occurrence
          on occurrence.workspace_id = run.workspace_id and occurrence.task_id = run.task_id
          and run.producer_key = 'scheduled-task-event:' || occurrence.id::text
        where run.workspace_id = ${workspaceId} and run.trigger_type = 'event'
          and run.id = ${runId}::uuid`,
    ),
  );
  if (!row) return null;
  const summaries = storedSummaries.safeParse(row.events);
  return {
    taskId: row.task_id,
    occurrence: {
      triggerIds: row.trigger_ids,
      eventCount: row.event_count,
      events: summaries.success ? summaries.data : [],
    },
  };
}

/** Retention: one bounded pass; returns how many rows changed so callers can repeat. */
export async function pruneEventIntake(
  db: Database,
  input: { bodyRetentionSeconds: number; eventRetentionSeconds: number; limit?: number },
): Promise<number> {
  const [row] = await rawRows<{ changed: number }>(
    db,
    sql`select opengeni_private.prune_event_intake_v1(
      ${Math.floor(input.bodyRetentionSeconds)}, ${Math.floor(input.eventRetentionSeconds)},
      ${Math.floor(input.limit ?? 500)}) as changed`,
  );
  return Number(row?.changed ?? 0);
}
