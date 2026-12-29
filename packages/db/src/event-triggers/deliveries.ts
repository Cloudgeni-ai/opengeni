import {
  type BillingOrigin,
  type EventActor,
  EventCondition,
  type EventDelivery,
  type EventDeliveryStatus,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import * as schema from "../schema";
import {
  agentTriggerRepositoriesOff,
  agentTriggerRepositoryIds,
  eventAboutRepositories,
  eventInRepositories,
} from "../agent-trigger-repositories";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { triggerHearsSource } from "../event-trigger-listening";
import { afterEventCursor, encodeEventCursor, eventCursorTime } from "./inbound-events";
import {
  EVENT_DUPLICATE_AGENT_RUN_REASON,
  eventDuplicateAgentRunProducerKey,
  recordSkippedEventRun,
  type SkippedEventRunInput,
} from "./occurrences";
import { asDate } from "./rows";
import { githubInstallationRouteKey } from "./sources";

type DeliveryRow = typeof schema.eventDeliveries.$inferSelect;

/** Every workspace GitHub source one GitHub App installation delivers to. */
export async function listGitHubEventRoutes(
  db: Database,
  routeSecret: Uint8Array,
  installationId: number,
): Promise<Array<{ accountId: string; workspaceId: string; sourceId: string }>> {
  return await db
    .select({
      accountId: schema.eventIngressRoutes.accountId,
      workspaceId: schema.eventIngressRoutes.workspaceId,
      sourceId: schema.eventIngressRoutes.sourceId,
    })
    .from(schema.eventIngressRoutes)
    .where(
      and(
        eq(schema.eventIngressRoutes.kind, "github"),
        eq(
          schema.eventIngressRoutes.externalKey,
          githubInstallationRouteKey(routeSecret, installationId),
        ),
      ),
    )
    .limit(100);
}

/**
 * Whether a workspace's source has recorded a delivery with this dedupe key
 * (on the source's own stream when it has none): recording it again would
 * only count a repeat. One probe of the source's dedupe index.
 */
export async function hasEventDelivery(
  db: Database,
  input: { workspaceId: string; sourceId: string; dedupeKey: string },
): Promise<boolean> {
  const dedupeKey = eventDeliveryDedupeKey("", input.dedupeKey);
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    const rows = await rawRows<{ found: number }>(
      scoped,
      sql`select 1 as found from event_deliveries
        where source_id = ${input.sourceId}::uuid and dedupe_key = ${dedupeKey}
          and replay_of_delivery_id is null
        limit 1`,
    );
    return rows.length > 0;
  });
}

/** One normalized event, bounded to its columns. */
export type StoredEventInput = {
  externalId: string | null;
  streamKey: string;
  type: string;
  occurredAt: Date;
  subject: string | null;
  summary: string;
  url: string | null;
  actor: EventActor;
  data: Record<string, unknown>;
  dataTruncated: boolean;
  gapBefore: boolean;
  /**
   * The chain depth of the automation run that caused the event, or 0 when
   * none did (every event from another app). Migration 1105.
   */
  chainDepth?: number;
  /** A credential limited to selected workspaces caused it. Migration 2313. */
  limitedCredential?: boolean;
};

/** The parts of a stored trigger a matcher reads. */
export type EventTriggerMatchInput = {
  eventTypes: readonly string[];
  conditions: readonly EventCondition[];
  includeOwnEvents: boolean;
};

/** Decides whether an event fires a trigger; supplied by the caller (core matching). */
export type EventTriggerMatcher = (
  event: Pick<StoredEventInput, "type" | "subject" | "summary" | "url" | "actor" | "data">,
  trigger: EventTriggerMatchInput,
) => boolean;

export type RecordEventDeliveryInput = {
  accountId: string;
  workspaceId: string;
  sourceId: string;
  /** The MCP subscription stream the delivery arrived on; empty for other sources. */
  streamKey?: string;
  status: EventDeliveryStatus;
  reason: string | null;
  /**
   * The sender's delivery identity, or a digest of the body. It repeats only
   * within one stream: see `eventDeliveryDedupeKey`.
   */
  dedupeKey: string;
  /**
   * How long the dedupe key means "the same delivery". Set for a key that is
   * only a digest of the body (see BODY_HASH_DEDUPE_WINDOW_MS): a sender's
   * retry repeats the body soon after, while the same body much later is a
   * new event. Unset, a key is the same delivery for as long as it is kept.
   */
  dedupeWindowMs?: number;
  /**
   * How long before a blocked trigger was created an event still counts, for
   * a source that reads its events and whose times are that rough. It doesn't
   * reach back past a resume.
   */
  createdGraceMs?: number;
  /** The verified raw body, kept for replay; null for rejected deliveries. */
  body: Uint8Array | null;
  bodyBytes: number;
  bodySha256: string;
  headers: Record<string, string>;
  events: StoredEventInput[];
  replayOfDeliveryId?: string | null;
  match: EventTriggerMatcher;
  /** How long the dispatcher waits for more events before starting a run. */
  settleMs?: number;
  /**
   * Who is behind this delivery: the caller of a test event or a replay, or
   * for a webhook, whoever holds its signing secret (see
   * `EventSourceRecord.secretBillingOrigin`). API marks the automations it
   * fires API use in this delivery's own transaction, before any of their
   * runs can start, so those runs never pay from plan credit.
   */
  billingOrigin?: BillingOrigin;
  /**
   * A credential limited to selected workspaces is behind this delivery, so
   * the runs it starts keep that limit. Never marks the automation itself.
   */
  limitedCredential?: boolean;
};

export type RecordEventDeliveryResult = {
  delivery: EventDelivery;
  /** The sender delivered this same delivery before; nothing new was stored. */
  duplicate: boolean;
  /** Events stored now; events the source already delivered are skipped. */
  eventIds: string[];
  /** Automations that queued at least one of the events. */
  matchedTaskIds: string[];
};

export const EVENT_DISPATCH_SETTLE_MS = 3_000;

/**
 * How stale a source's `last_delivery_at` may get. People see it as "last
 * event 3 minutes ago"; it is not used to decide anything. Rewriting it on
 * every delivery made the source's row a hot row: each delivery's
 * transaction held the row's lock until it committed, so deliveries to one
 * source ran one at a time and a burst queued up on it.
 */
export const EVENT_SOURCE_LAST_DELIVERY_REFRESH_MS = 60_000;

/**
 * How long a delivery identified only by its body's digest counts as a
 * retry of an earlier one with the same body. Senders retry within hours
 * (GitHub and Slack within minutes); an identical body a day later, such as
 * the same heartbeat or the same status posted again, is a new event.
 */
export const BODY_HASH_DEDUPE_WINDOW_MS = 24 * 60 * 60_000;

/**
 * How long a dispatcher has to start the runs it claimed before another
 * claim returns them again (see claimEventTriggerDispatch).
 */
export const EVENT_DISPATCH_VISIBILITY_MS = 60_000;

/**
 * The key a delivery is deduplicated on, per stream like the events it
 * carries (`inbound_events_external_uq`). A source without streams keeps
 * its sender's key. Each MCP subscription stream is its own sender: a
 * server may send one delivery id (often the event's id) to every
 * subscription an event matches, and each of those deliveries is new to its
 * own stream, not a repeat of another stream's.
 */
function eventDeliveryDedupeKey(streamKey: string, dedupeKey: string): string {
  return streamKey === "" ? dedupeKey : `stream:${streamKey}:${dedupeKey}`;
}

/** The events one delivery became: their ids, and their types each once, in order. */
type DeliveryEvents = { ids: string[]; types: string[] };

const NO_DELIVERY_EVENTS: DeliveryEvents = { ids: [], types: [] };

function deliveryEventsOf(events: ReadonlyArray<{ id: string; type: string }>): DeliveryEvents {
  return {
    ids: events.map((event) => event.id),
    types: [...new Set(events.map((event) => event.type))],
  };
}

function mapDelivery(row: DeliveryRow, events: DeliveryEvents): EventDelivery {
  return {
    id: row.id,
    sourceId: row.sourceId,
    receivedAt: row.receivedAt.toISOString(),
    status: row.status as EventDeliveryStatus,
    reason: row.reason,
    eventIds: events.ids,
    eventTypes: events.types,
    bodyBytes: row.bodyBytes,
    bodyRetained: row.body !== null,
    duplicateCount: row.duplicateCount,
    replayOfDeliveryId: row.replayOfDeliveryId,
  };
}

export const storedConditions = z.array(EventCondition);

/**
 * Store one delivery and its events, and queue matching events in their
 * automations' inboxes, all in one transaction. A repeated delivery (same
 * dedupe key on the same stream) only counts the repeat. Events the source
 * already delivered (same external id on the same stream) are skipped.
 */
export async function recordEventDelivery(
  db: Database,
  input: RecordEventDeliveryInput,
): Promise<RecordEventDeliveryResult> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) =>
    scoped.transaction((tx) => recordEventDeliveryInTransaction(tx, input)),
  );
}

/**
 * `recordEventDelivery` inside a caller's workspace-scoped transaction, so a
 * caller can commit its own state (an MCP subscription's cursor) atomically
 * with the delivery.
 */
export async function recordEventDeliveryInTransaction(
  tx: Database,
  input: RecordEventDeliveryInput,
): Promise<RecordEventDeliveryResult> {
  const settleMs = Math.max(0, Math.floor(input.settleMs ?? EVENT_DISPATCH_SETTLE_MS));
  const dedupeKey = eventDeliveryDedupeKey(input.streamKey ?? "", input.dedupeKey);
  if (input.dedupeWindowMs !== undefined && input.replayOfDeliveryId == null) {
    // An earlier delivery with this key outside the window is history, not
    // this delivery's first attempt: retire its key (kept unique by its id)
    // so this one is stored as new.
    await tx.execute(
      sql`update event_deliveries
        set dedupe_key = dedupe_key || ':expired:' || id::text
        where source_id = ${input.sourceId}::uuid and dedupe_key = ${dedupeKey}
          and replay_of_delivery_id is null
          and received_at < now() - make_interval(
            secs => ${Math.max(0, input.dedupeWindowMs) / 1000}::double precision)`,
    );
  }
  const [stored] = await rawRows<DeliveryRowRaw & { duplicate: boolean }>(
    tx,
    sql`insert into event_deliveries (
        account_id, workspace_id, source_id, stream_key, status, reason, dedupe_key, body,
        body_bytes, body_sha256, headers, replay_of_delivery_id, limited_credential
      ) values (
        ${input.accountId}, ${input.workspaceId}, ${input.sourceId}, ${input.streamKey ?? ""},
        ${input.status}, ${input.reason}, ${dedupeKey},
        ${input.body ? Buffer.from(input.body) : null}, ${input.bodyBytes}, ${input.bodySha256},
        ${JSON.stringify(input.headers)}::jsonb, ${input.replayOfDeliveryId ?? null},
        ${input.limitedCredential ? true : null}
      )
      on conflict (source_id, dedupe_key) where replay_of_delivery_id is null
      do update set duplicate_count = event_deliveries.duplicate_count + 1,
        last_duplicate_at = now()
      returning *, (xmax <> 0) as duplicate`,
  );
  if (!stored) throw new Error("event delivery was not stored");
  const deliveryRow = deliveryRowFromRaw(stored);
  if (stored.duplicate) {
    const events = await deliveryEvents(tx, input.workspaceId, [deliveryRow.id]);
    return {
      delivery: mapDelivery(deliveryRow, events.get(deliveryRow.id) ?? NO_DELIVERY_EVENTS),
      duplicate: true,
      eventIds: [],
      matchedTaskIds: [],
    };
  }
  const inserted: Array<{ id: string; event: StoredEventInput }> = [];
  for (const event of input.events) {
    const [row] = await tx
      .insert(schema.inboundEvents)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sourceId: input.sourceId,
        deliveryId: deliveryRow.id,
        externalId: event.externalId,
        streamKey: event.streamKey,
        type: event.type,
        occurredAt: event.occurredAt,
        subject: event.subject,
        summary: event.summary,
        url: event.url,
        actorKind: event.actor.kind,
        actorName: event.actor.name,
        data: event.data,
        dataTruncated: event.dataTruncated,
        gapBefore: event.gapBefore,
        chainDepth: Math.max(0, Math.min(32_767, Math.floor(event.chainDepth ?? 0))),
        limitedCredential: event.limitedCredential === true ? true : null,
        // The write time, not the transaction's: events of one delivery
        // then list in the order the source sent them.
        receivedAt: sql`clock_timestamp()`,
      })
      .onConflictDoNothing()
      .returning({ id: schema.inboundEvents.id });
    if (row) inserted.push({ id: row.id, event });
  }
  const { matched, refusals } = await queueMatchingEvents(tx, input, deliveryRow.id, inserted);
  const unrecorded = await unrecordedRefusals(tx, input.workspaceId, refusals);
  const [updated] = await tx
    .update(schema.eventDeliveries)
    .set({ eventCount: inserted.length })
    .where(eq(schema.eventDeliveries.id, deliveryRow.id))
    .returning();
  // Near the end, so the automations' settings rows stay locked against a
  // dispatcher's claim only from here to the commit.
  await moveEventDispatchDue(tx, input.workspaceId, matched, settleMs);
  // After the settings rows: a claim that refuses a run holds the automation's
  // settings row and then locks its task row (guard_scheduled_admission_refusal),
  // so marking the task rows first here could deadlock with it.
  if (input.billingOrigin === "api" && matched.length > 0) {
    // Every delivery that matched the task already shares a lock on its row
    // (the inbox row's foreign key). NO KEY UPDATE, all this write needs,
    // doesn't wait for those shares; FOR UPDATE did, so two first deliveries
    // deadlocked. Rows lock in id order, so the marks can't deadlock either.
    await tx.execute(
      sql`UPDATE scheduled_tasks SET billing_origin = 'api'
        WHERE workspace_id = ${input.workspaceId}::uuid AND id IN (
          SELECT id FROM scheduled_tasks
          WHERE account_id = ${input.accountId}::uuid AND workspace_id = ${input.workspaceId}::uuid
            AND id = ANY(${`{${matched.join(",")}}`}::uuid[])
            AND billing_origin IS DISTINCT FROM 'api'
          ORDER BY id FOR NO KEY UPDATE)`,
    );
  }
  await recordRefusedRuns(tx, input.workspaceId, unrecorded);
  // Last: earlier releases update the settings rows before the source row, so
  // holding the source row while waiting for a settings row could deadlock
  // with one of their deliveries during a rolling deploy.
  await touchEventSourceLastDelivery(tx, input.workspaceId, input.sourceId);
  return {
    delivery: mapDelivery(
      updated ?? deliveryRow,
      deliveryEventsOf(inserted.map((entry) => ({ id: entry.id, type: entry.event.type }))),
    ),
    duplicate: false,
    eventIds: inserted.map((entry) => entry.id),
    matchedTaskIds: matched,
  };
}

/**
 * The refused runs that start a streak: those whose automation's latest run
 * isn't already the same skip. Read before the delivery locks any settings
 * row, so a busy source's steady streaks add nothing to the time a
 * dispatcher's claim finds that row locked.
 */
async function unrecordedRefusals(
  tx: Database,
  workspaceId: string,
  refusals: ReadonlyArray<SkippedEventRunInput>,
): Promise<SkippedEventRunInput[]> {
  if (refusals.length === 0) return [];
  const latest = await rawRows<{ task_id: string; error: string | null }>(
    tx,
    sql`select task.id as task_id, run.error
      from unnest(${`{${refusals.map((refusal) => refusal.taskId).join(",")}}`}::uuid[]) as task(id)
      cross join lateral (select error from scheduled_task_runs
        where workspace_id = ${workspaceId}::uuid and task_id = task.id
        order by created_at desc, id desc limit 1) run`,
  );
  const reasons = new Map(latest.map((run) => [run.task_id, run.error]));
  return refusals.filter((refusal) => reasons.get(refusal.taskId) !== refusal.reason);
}

/**
 * Record the runs a delivery refused, after every other task and settings row
 * it locks. Recording one locks its automation's row until the commit, and a
 * delivery from another source may mark that automation as API use while it
 * holds settings rows this one needs.
 *
 * An automation another transaction holds is skipped, not waited for, so with
 * migration 2187 this can't deadlock, also not with an earlier release's
 * delivery, which records its refusals first. The holder is usually a delivery
 * recording the same streak; otherwise a later delivery in the streak records
 * it, if there is one.
 */
async function recordRefusedRuns(
  tx: Database,
  workspaceId: string,
  refusals: ReadonlyArray<SkippedEventRunInput>,
): Promise<void> {
  if (refusals.length === 0) return;
  const free = await rawRows<{ id: string }>(
    tx,
    sql`select id from scheduled_tasks
      where workspace_id = ${workspaceId}::uuid
        and id = any(${`{${refusals.map((refusal) => refusal.taskId).join(",")}}`}::uuid[])
      for no key update skip locked`,
  );
  const ids = new Set(free.map((row) => row.id));
  for (const refusal of refusals) {
    if (ids.has(refusal.taskId)) await recordSkippedEventRun(tx, refusal);
  }
}

/**
 * Refresh the source's last-delivery time when it is older than
 * EVENT_SOURCE_LAST_DELIVERY_REFRESH_MS. Only one delivery a minute writes the
 * row, and a delivery that finds it locked (by another delivery refreshing it,
 * or an edit of the source) skips it instead of waiting, so concurrent
 * deliveries to one source never queue behind each other here. It is the last
 * statement of the delivery, so the row stays locked only until the commit.
 */
async function touchEventSourceLastDelivery(
  tx: Database,
  workspaceId: string,
  sourceId: string,
): Promise<void> {
  await tx.execute(
    sql`update event_sources set last_delivery_at = now()
      where workspace_id = ${workspaceId}::uuid and id = (
        select id from event_sources
        where workspace_id = ${workspaceId}::uuid and id = ${sourceId}::uuid
          and (last_delivery_at is null or last_delivery_at < now() - make_interval(
            secs => ${EVENT_SOURCE_LAST_DELIVERY_REFRESH_MS / 1000}::double precision))
        for no key update skip locked)`,
  );
}

type DeliveryRowRaw = {
  id: string;
  account_id: string;
  workspace_id: string;
  source_id: string;
  stream_key: string;
  received_at: Date | string;
  status: string;
  reason: string | null;
  dedupe_key: string;
  body: Uint8Array | null;
  body_bytes: number;
  body_sha256: string;
  headers: Record<string, string>;
  event_count: number;
  duplicate_count: number;
  last_duplicate_at: Date | string | null;
  replay_of_delivery_id: string | null;
  limited_credential: boolean | null;
};

function deliveryRowFromRaw(raw: DeliveryRowRaw): DeliveryRow {
  return {
    id: raw.id,
    accountId: raw.account_id,
    workspaceId: raw.workspace_id,
    sourceId: raw.source_id,
    streamKey: raw.stream_key,
    receivedAt: asDate(raw.received_at),
    status: raw.status,
    reason: raw.reason,
    dedupeKey: raw.dedupe_key,
    body: raw.body,
    bodyBytes: raw.body_bytes,
    bodySha256: raw.body_sha256,
    headers: raw.headers,
    eventCount: raw.event_count,
    duplicateCount: raw.duplicate_count,
    lastDuplicateAt: raw.last_duplicate_at === null ? null : asDate(raw.last_duplicate_at),
    replayOfDeliveryId: raw.replay_of_delivery_id,
    limitedCredential: raw.limited_credential,
  };
}

async function deliveryEvents(
  db: Database,
  workspaceId: string,
  deliveryIds: string[],
): Promise<Map<string, DeliveryEvents>> {
  const result = new Map<string, DeliveryEvents>();
  if (deliveryIds.length === 0) return result;
  const rows = await db
    .select({
      id: schema.inboundEvents.id,
      type: schema.inboundEvents.type,
      deliveryId: schema.inboundEvents.deliveryId,
    })
    .from(schema.inboundEvents)
    .where(
      and(
        eq(schema.inboundEvents.workspaceId, workspaceId),
        inArray(schema.inboundEvents.deliveryId, deliveryIds),
      ),
    )
    .orderBy(schema.inboundEvents.occurredAt, schema.inboundEvents.id);
  const byDelivery = new Map<string, Array<{ id: string; type: string }>>();
  for (const row of rows) {
    if (!row.deliveryId) continue;
    const group = byDelivery.get(row.deliveryId);
    if (group) group.push(row);
    else byDelivery.set(row.deliveryId, [row]);
  }
  for (const [deliveryId, events] of byDelivery) result.set(deliveryId, deliveryEventsOf(events));
  return result;
}

/**
 * Evaluate the source's active triggers on runnable automations and queue
 * each matching event once per automation. A trigger only sees a private
 * source when its automation belongs to the source's owner (or, for a
 * personal app sync, the source is an opted-in person's own Gmail or GitHub
 * like the owner's one its trigger names; see triggerHearsSource), and an
 * event only fires the triggers of the stream it arrived on (an MCP
 * subscription).
 *
 * A blocked trigger still listens: its source or subscription stopped working
 * for a while, and an event that arrives shows it works again. The feed that
 * reads the missed events marks the trigger active only after storing them,
 * so leaving blocked triggers out would drop exactly those events.
 * It only hears what happened while its automation was listening: an
 * automation created or resumed during the outage doesn't start on older events.
 *
 * One event starts at most one run per agent and owner: when several
 * automations of the same agent (`agentConfig.agentId`) and owner match an
 * event, only one queues it: one that isn't held back by the storm guard or
 * a blocker its owner was told about, then the oldest. An automation left
 * with none of the delivery's events gets a skipped run (reason
 * `duplicate_agent_run`) in its run history, once per streak of them. Those
 * are returned as `refusals`, for the caller to record.
 * Automations of different agents or owners, and ones without an agent,
 * each run.
 */
async function queueMatchingEvents(
  tx: Database,
  input: RecordEventDeliveryInput,
  deliveryId: string,
  events: Array<{ id: string; event: StoredEventInput }>,
): Promise<{ matched: string[]; refusals: SkippedEventRunInput[] }> {
  if (events.length === 0) return { matched: [], refusals: [] };
  const triggers = await rawRows<{
    id: string;
    task_id: string;
    status: string;
    listening_since: Date | string;
    event_types: string[];
    conditions: unknown;
    include_own_events: boolean;
    stream_key: string;
    agent_id: string | null;
    task_created_at: Date | string;
    task_account_id: string;
    authority_revision: number;
    execution_digest: string | null;
    owner_subject_id: string | null;
    held: boolean;
    source_kind: string;
    agent_repositories: unknown;
  }>(
    tx,
    sql`select trigger.id, trigger.task_id, trigger.event_types, trigger.conditions,
        trigger.status,
        case when settings.armed_at > trigger.created_at then settings.armed_at
          else trigger.created_at - make_interval(secs => ${(input.createdGraceMs ?? 0) / 1000})
        end as listening_since,
        trigger.include_own_events, trigger.stream_key,
        nullif(task.agent_config ->> 'agentId', '') as agent_id,
        task.created_at as task_created_at, task.account_id as task_account_id,
        task.authority_revision, task.execution_digest, task.owner_subject_id,
        (settings.throttled_since is not null or exists (
          select 1 from scheduled_task_blocker_reviews review
          where review.workspace_id = task.workspace_id and review.task_id = task.id
            and review.state = 'notified')) as held,
        source.kind as source_kind, agent.repositories as agent_repositories
      from event_triggers trigger
      join scheduled_tasks task
        on task.id = trigger.task_id and task.workspace_id = trigger.workspace_id
      join scheduled_task_event_settings settings
        on settings.task_id = trigger.task_id and settings.workspace_id = trigger.workspace_id
      join event_sources source
        on source.id = trigger.source_id and source.workspace_id = trigger.workspace_id
      left join agents agent
        on agent.workspace_id = task.workspace_id
          and agent.id::text = task.agent_config ->> 'agentId'
      where trigger.workspace_id = ${input.workspaceId}
        and trigger.status in ('active', 'blocked')
        and task.status = 'active' and task.deleted_at is null
        and settings.completed_at is null
        and ${triggerHearsSource(sql`${input.sourceId}::uuid`)}
      order by trigger.task_id, trigger.position`,
  );
  const queued = new Map<string, Map<string, { triggerIds: string[]; occurredAt: Date }>>();
  for (const trigger of triggers) {
    const conditions = storedConditions.safeParse(trigger.conditions);
    if (!conditions.success) continue;
    const repositoryIds = agentTriggerRepositoryIds(
      trigger.source_kind,
      trigger.agent_repositories,
      conditions.data,
    );
    // Even one that names its own repositories doesn't start for the agent's that are off.
    const repositoriesOff = agentTriggerRepositoriesOff(
      trigger.source_kind,
      trigger.agent_repositories,
    );
    const missedBefore =
      trigger.status === "blocked" ? asDate(trigger.listening_since).getTime() : null;
    for (const { id, event } of events) {
      if (
        trigger.stream_key !== event.streamKey ||
        (missedBefore !== null && event.occurredAt.getTime() < missedBefore) ||
        (repositoryIds !== null && !eventInRepositories(event.data, repositoryIds)) ||
        eventAboutRepositories(event.data, repositoriesOff) ||
        !input.match(event, {
          eventTypes: trigger.event_types,
          conditions: conditions.data,
          includeOwnEvents: trigger.include_own_events,
        })
      ) {
        continue;
      }
      const forTask = queued.get(trigger.task_id) ?? new Map();
      const entry = forTask.get(id) ?? { triggerIds: [], occurredAt: event.occurredAt };
      entry.triggerIds.push(trigger.id);
      forTask.set(id, entry);
      queued.set(trigger.task_id, forTask);
    }
  }
  if (queued.size === 0) return { matched: [], refusals: [] };
  // At most one run per agent and owner for each event.
  const tasks = new Map(triggers.map((trigger) => [trigger.task_id, trigger]));
  const byAgent = new Map<string, (typeof triggers)[number][]>();
  for (const taskId of queued.keys()) {
    const task = tasks.get(taskId);
    if (!task?.agent_id) continue;
    const key = JSON.stringify([task.agent_id, task.owner_subject_id]);
    const group = byAgent.get(key);
    if (group) group.push(task);
    else byAgent.set(key, [task]);
  }
  const refusals: SkippedEventRunInput[] = [];
  for (const agentTasks of byAgent.values()) {
    if (agentTasks.length < 2) continue;
    const ranked = [...agentTasks].sort(
      (a, b) =>
        Number(a.held) - Number(b.held) ||
        asDate(a.task_created_at).getTime() - asDate(b.task_created_at).getTime() ||
        (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0),
    );
    const taken = new Set<string>();
    for (const task of ranked) {
      const forTask = queued.get(task.task_id)!;
      for (const eventId of [...forTask.keys()]) {
        if (taken.has(eventId)) forTask.delete(eventId);
        else taken.add(eventId);
      }
    }
    for (const duplicate of ranked) {
      if (queued.get(duplicate.task_id)!.size > 0) continue;
      queued.delete(duplicate.task_id);
      refusals.push({
        accountId: duplicate.task_account_id,
        workspaceId: input.workspaceId,
        taskId: duplicate.task_id,
        authorityRevision: Number(duplicate.authority_revision),
        executionDigest: duplicate.execution_digest,
        producerKey: eventDuplicateAgentRunProducerKey(deliveryId, duplicate.task_id),
        reason: EVENT_DUPLICATE_AGENT_RUN_REASON,
        oncePerStreak: true,
      });
    }
  }
  const rows = [...queued].flatMap(([taskId, forTask]) =>
    [...forTask].map(([eventId, entry]) => ({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      taskId,
      eventId,
      triggerIds: entry.triggerIds,
      occurredAt: entry.occurredAt,
    })),
  );
  await tx.insert(schema.scheduledTaskEventInbox).values(rows).onConflictDoNothing();
  return { matched: [...queued.keys()], refusals };
}

/**
 * When an automation with newly queued events is next due, from its settings
 * row `settings`.
 *
 * Without a quiet period the run is due a few seconds after the first
 * pending event. With one, a group of events is ready once its quiet period
 * has passed; the claim works out which groups are ready, so the due time
 * only needs to be no later than the earliest a group can be. A due time
 * that is only a claim's start deadline (see claimEventTriggerDispatch)
 * never holds new events back.
 */
function eventDispatchDueAfterNewEvents(settleMs: number): SQL {
  const settle = sql`now() + make_interval(secs => ${settleMs / 1000}::double precision)`;
  return sql`case when settings.quiet_seconds is null
      then case when settings.dispatch_due_at = settings.dispatch_start_deadline_at
        then least(settings.dispatch_due_at, ${settle})
        else coalesce(settings.dispatch_due_at, ${settle}) end
      else least(settings.dispatch_due_at, now() + make_interval(secs => settings.quiet_seconds))
    end`;
}

/**
 * Make the automations that queued events due, writing each settings row only
 * when its due time moves. During a burst nearly every delivery finds the
 * automation already due, and rewriting the row anyway made every delivery
 * that matched it wait for the one before it to commit.
 *
 * The rows are locked FOR KEY SHARE, which concurrent deliveries share but a
 * dispatcher's claim (FOR UPDATE) does not: no claim can run between this
 * check and this delivery's commit, so a claim either finished before (and
 * the check sees the due time it left, cleared or not) or starts after and
 * sees this delivery's inbox rows. Other deliveries only bring a due time
 * earlier. Besides the claim, only a failed start's backoff
 * (recordEventOccurrenceStartFailure) postpones it, and its lock doesn't wait
 * for this one; the outcome is the same as when every delivery wrote the row,
 * because that write kept a later due time it found (`coalesce`) as well.
 * One statement, as the unconditional update was: `moves` is
 * judged on the row version the lock returns (the newest committed one), and
 * the update rereads the row it locks, so neither works from the statement's
 * older snapshot.
 */
async function moveEventDispatchDue(
  tx: Database,
  workspaceId: string,
  taskIds: string[],
  settleMs: number,
): Promise<void> {
  if (taskIds.length === 0) return;
  const dueAt = eventDispatchDueAfterNewEvents(settleMs);
  const ids = sql`${`{${[...taskIds].sort().join(",")}}`}::uuid[]`;
  // `locked` is read in full by the final select, so every row is locked
  // even when none moves; the moving rows are then locked for the update in
  // task order, so concurrent deliveries can't deadlock here.
  await tx.execute(
    sql`with locked as materialized (
        select settings.task_id, (${dueAt}) is distinct from settings.dispatch_due_at as moves
        from scheduled_task_event_settings settings
        where settings.workspace_id = ${workspaceId}::uuid and settings.task_id = any(${ids})
        order by settings.task_id
        for key share
      ), moved as (
        update scheduled_task_event_settings settings
        set dispatch_due_at = ${dueAt}, updated_at = now()
        where settings.workspace_id = ${workspaceId}::uuid and settings.task_id in (
          select target.task_id from scheduled_task_event_settings target
          where target.workspace_id = ${workspaceId}::uuid
            and target.task_id in (select locked.task_id from locked where locked.moves)
          order by target.task_id
          for no key update)
        returning settings.task_id
      )
      select (select count(*) from locked)::int as locked, (select count(*) from moved)::int as moved`,
  );
}

/** A stored delivery with what a replay needs. */
export type EventDeliveryForReplay = {
  delivery: EventDelivery;
  body: Uint8Array | null;
  headers: Record<string, string>;
  /** The MCP subscription stream it arrived on; empty for other sources. */
  streamKey: string;
  /** A limited credential was behind it. */
  limitedCredential: boolean;
};

export async function getEventDeliveryForReplay(
  db: Database,
  workspaceId: string,
  sourceId: string,
  deliveryId: string,
): Promise<EventDeliveryForReplay | null> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const [row] = await scoped
      .select()
      .from(schema.eventDeliveries)
      .where(
        and(
          eq(schema.eventDeliveries.workspaceId, workspaceId),
          eq(schema.eventDeliveries.sourceId, sourceId),
          eq(schema.eventDeliveries.id, deliveryId),
        ),
      )
      .limit(1);
    if (!row) return null;
    const events = await deliveryEvents(scoped, workspaceId, [row.id]);
    return {
      delivery: mapDelivery(row, events.get(row.id) ?? NO_DELIVERY_EVENTS),
      body: row.body,
      headers: row.headers,
      streamKey: row.streamKey,
      limitedCredential: row.limitedCredential === true,
    };
  });
}

export async function listEventDeliveries(
  db: Database,
  workspaceId: string,
  sourceId: string,
  options: { limit: number; cursor?: string | null },
): Promise<{ deliveries: EventDelivery[]; nextCursor: string | null }> {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await scoped
      .select({
        delivery: schema.eventDeliveries,
        cursorAt: eventCursorTime(schema.eventDeliveries.receivedAt),
      })
      .from(schema.eventDeliveries)
      .where(
        and(
          eq(schema.eventDeliveries.workspaceId, workspaceId),
          eq(schema.eventDeliveries.sourceId, sourceId),
          afterEventCursor(
            schema.eventDeliveries.receivedAt,
            schema.eventDeliveries.id,
            options.cursor,
          ),
        ),
      )
      .orderBy(desc(schema.eventDeliveries.receivedAt), desc(schema.eventDeliveries.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const events = await deliveryEvents(
      scoped,
      workspaceId,
      page.map((row) => row.delivery.id),
    );
    const last = page.at(-1);
    return {
      deliveries: page.map((row) =>
        mapDelivery(row.delivery, events.get(row.delivery.id) ?? NO_DELIVERY_EVENTS),
      ),
      nextCursor:
        rows.length > limit && last ? encodeEventCursor(last.cursorAt, last.delivery.id) : null,
    };
  });
}
