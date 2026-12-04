import { and, eq, sql } from "drizzle-orm";
import { rawRows, withWorkspaceRls, withWorkspaceSubjectRls, type Database } from "./database";
import { automationsListenTo, triggerHearsSource } from "./event-trigger-listening";
import {
  recordEventDeliveryInTransaction,
  type RecordEventDeliveryInput,
  type RecordEventDeliveryResult,
} from "./event-triggers";
import * as schema from "./schema";

// Migration 0935. A source whose events Opengeni reads from the app's change
// history (Gmail) has one feed: its reading position. The feed pump claims due
// feeds, reads what changed as the source's owner while an automation listens,
// and records it through the ordinary event intake, advancing the position in
// the same transaction.

type FeedRow = typeof schema.eventSourceFeeds.$inferSelect;

export type EventSourceFeedRecord = {
  sourceId: string;
  accountId: string;
  workspaceId: string;
  cursor: string | null;
  gapPending: boolean;
  nextActionAt: Date;
  failures: number;
  failingSince: Date | null;
  lastError: string | null;
  lastSuccessAt: Date | null;
};

function mapFeed(row: FeedRow): EventSourceFeedRecord {
  return {
    sourceId: row.sourceId,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    cursor: row.cursor,
    gapPending: row.gapPending,
    nextActionAt: row.nextActionAt,
    failures: row.failures,
    failingSince: row.failingSince,
    lastError: row.lastError,
    lastSuccessAt: row.lastSuccessAt,
  };
}

function feedIs(workspaceId: string, sourceId: string) {
  return and(
    eq(schema.eventSourceFeeds.workspaceId, workspaceId),
    eq(schema.eventSourceFeeds.sourceId, sourceId),
  );
}

/** Identity-only inventory of feeds whose next read is due; every read after it is workspace-scoped. */
export async function listDueEventSourceFeeds(
  db: Database,
  limit = 32,
): Promise<Array<{ sourceId: string; workspaceId: string }>> {
  const rows = await rawRows<{ source_id: string; workspace_id: string }>(
    db,
    sql`select * from opengeni_private.list_due_event_source_feeds_v1(${limit})`,
  );
  return rows.map((row) => ({ sourceId: row.source_id, workspaceId: row.workspace_id }));
}

export type ClaimedEventSourceFeed = {
  feed: EventSourceFeedRecord;
  /** False when no runnable automation listens to the source: do not read it. */
  wanted: boolean;
};

/**
 * Lease a due feed for one read. Another pump holding the lease, or a read
 * that is no longer due, makes this a no-op (null).
 */
export async function claimEventSourceFeed(
  db: Database,
  workspaceId: string,
  sourceId: string,
  leaseMs: number,
): Promise<ClaimedEventSourceFeed | null> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) =>
    scoped.transaction(async (tx) => {
      // The next read moves to the lease's end, so a crashed read is retried
      // then; a wake during the read moves it earlier (see finish).
      const leaseEnd = sql`now() + make_interval(secs => ${Math.max(1, leaseMs) / 1000}::double precision)`;
      const [row] = await tx
        .update(schema.eventSourceFeeds)
        .set({ leaseUntil: leaseEnd, nextActionAt: leaseEnd })
        .where(
          and(
            feedIs(workspaceId, sourceId),
            sql`${schema.eventSourceFeeds.nextActionAt} <= now()`,
            sql`(${schema.eventSourceFeeds.leaseUntil} is null or ${schema.eventSourceFeeds.leaseUntil} <= now())`,
          ),
        )
        .returning();
      if (!row) return null;
      const [wanted] = await rawRows<{ wanted: boolean }>(
        tx,
        sql`select ${automationsListenTo(workspaceId, sql`${row.sourceId}::uuid`)} as wanted`,
      );
      return { feed: mapFeed(row), wanted: wanted?.wanted === true };
    }),
  );
}

/**
 * The event types and conditions of the runnable triggers listening to a
 * source (see automationsListenTo), for a feed that reads only what its
 * triggers name: "GitHub (your connection)" polls just the pull requests and
 * repositories they ask about.
 */
export async function listListeningEventTriggers(
  db: Database,
  workspaceId: string,
  sourceId: string,
): Promise<Array<{ eventTypes: string[]; conditions: unknown[]; createdAt: Date }>> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await rawRows<{
      event_types: string[];
      conditions: unknown[];
      created_at: Date | string;
    }>(
      scoped,
      sql`select trigger.event_types, trigger.conditions, trigger.created_at
        from event_triggers trigger
        join scheduled_tasks task
          on task.id = trigger.task_id and task.workspace_id = trigger.workspace_id
        join scheduled_task_event_settings settings
          on settings.task_id = trigger.task_id and settings.workspace_id = trigger.workspace_id
        join event_sources source
          on source.id = trigger.source_id and source.workspace_id = trigger.workspace_id
        where trigger.workspace_id = ${workspaceId}
          and trigger.status in ('active', 'blocked')
          and task.status = 'active' and task.deleted_at is null and settings.completed_at is null
          and ${triggerHearsSource(sql`${sourceId}::uuid`, { activeOnly: true })}
        order by trigger.created_at
        limit 500`,
    );
    return rows.map((row) => ({
      eventTypes: Array.isArray(row.event_types) ? row.event_types : [],
      conditions: Array.isArray(row.conditions) ? row.conditions : [],
      createdAt: new Date(row.created_at),
    }));
  });
}

export type EventSourceFeedStepResult = {
  /** Undefined keeps the stored value. */
  cursor?: string | null;
  gapPending?: boolean;
  nextActionAt: Date;
  outcome: { kind: "success" } | { kind: "failure"; error: string };
};

/** Store a read's result and release the lease. */
export async function finishEventSourceFeedStep(
  db: Database,
  workspaceId: string,
  sourceId: string,
  result: EventSourceFeedStepResult,
): Promise<EventSourceFeedRecord | null> {
  const success = result.outcome.kind === "success";
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const [row] = await scoped
      .update(schema.eventSourceFeeds)
      .set({
        ...(result.cursor !== undefined ? { cursor: result.cursor } : {}),
        ...(result.gapPending !== undefined ? { gapPending: result.gapPending } : {}),
        // The claim set the next read to the lease's end; a wake since then
        // set it earlier. After a good read, a woken feed stays due, so a
        // fact written during the read is read at once.
        nextActionAt: success
          ? sql`case when ${schema.eventSourceFeeds.leaseUntil} is not null
              and ${schema.eventSourceFeeds.nextActionAt} < ${schema.eventSourceFeeds.leaseUntil}
              then least(${result.nextActionAt.toISOString()}::timestamptz, now())
              else ${result.nextActionAt.toISOString()}::timestamptz end`
          : result.nextActionAt,
        leaseUntil: null,
        ...(success
          ? { failures: 0, failingSince: null, lastError: null, lastSuccessAt: sql`now()` }
          : {
              failures: sql`${schema.eventSourceFeeds.failures} + 1`,
              failingSince: sql`coalesce(${schema.eventSourceFeeds.failingSince}, now())`,
              lastError:
                result.outcome.kind === "failure"
                  ? result.outcome.error.slice(0, 500) || "The read failed"
                  : null,
            }),
        updatedAt: sql`now()`,
      })
      .where(feedIs(workspaceId, sourceId))
      .returning();
    return row ? mapFeed(row) : null;
  });
}

/**
 * A workspace's facts were committed: make its "This workspace" feeds that an
 * automation listens to due now; one being read is read again when it
 * finishes. A failing feed keeps its retry wait. Returns the sources to read.
 */
export async function wakeWorkspaceEventSourceFeeds(
  db: Database,
  workspaceId: string,
): Promise<string[]> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await rawRows<{ source_id: string }>(
      scoped,
      sql`update event_source_feeds feed set next_action_at = now(), updated_at = now()
        from event_sources source
        where feed.workspace_id = ${workspaceId}
          and source.workspace_id = feed.workspace_id and source.id = feed.source_id
          and source.kind = 'workspace' and source.status = 'active'
          and feed.failures = 0
          and ${automationsListenTo(workspaceId, sql`feed.source_id`)}
        returning feed.source_id`,
    );
    return rows.map((row) => row.source_id);
  });
}

export type RecordEventSourceFeedDeliveryInput = {
  workspaceId: string;
  sourceId: string;
  delivery: Omit<RecordEventDeliveryInput, "streamKey" | "accountId" | "workspaceId" | "sourceId">;
  /** The position after this delivery. */
  cursor: string;
};

/**
 * Record what a read found and advance the feed's position in one
 * transaction, so a crash never stores events without their position or the
 * reverse. A pending gap marks the first newly stored event.
 */
export async function recordEventSourceFeedDelivery(
  db: Database,
  input: RecordEventSourceFeedDeliveryInput,
): Promise<(RecordEventDeliveryResult & { feed: EventSourceFeedRecord }) | null> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) =>
    scoped.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.eventSourceFeeds)
        .where(feedIs(input.workspaceId, input.sourceId))
        .for("update")
        .limit(1);
      if (!row) return null;
      const events = input.delivery.events.map((event, index) => ({
        ...event,
        gapBefore: event.gapBefore || (row.gapPending && index === 0),
      }));
      const recorded = await recordEventDeliveryInTransaction(tx, {
        ...input.delivery,
        accountId: row.accountId,
        workspaceId: row.workspaceId,
        sourceId: row.sourceId,
        events,
      });
      const [updated] = await tx
        .update(schema.eventSourceFeeds)
        .set({
          cursor: input.cursor,
          gapPending: row.gapPending && recorded.eventIds.length === 0,
          updatedAt: sql`now()`,
        })
        .where(feedIs(input.workspaceId, input.sourceId))
        .returning();
      return { ...recorded, feed: mapFeed(updated ?? row) };
    }),
  );
}

/** A source's feed, for its owner's view of how reading it goes. */
export async function getEventSourceFeed(
  db: Database,
  workspaceId: string,
  sourceId: string,
): Promise<EventSourceFeedRecord | null> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const [row] = await scoped
      .select()
      .from(schema.eventSourceFeeds)
      .where(feedIs(workspaceId, sourceId))
      .limit(1);
    return row ? mapFeed(row) : null;
  });
}

/** One recording fact as a "This workspace" source reads it. */
export type WorkspaceRecordingEvent = {
  id: string;
  recordingId: string;
  type: string;
  /** What workspace webhooks send as `data`: ids, states and counts. */
  data: Record<string, unknown>;
  occurredAt: Date;
  /** The recording's title and purpose; null once the recording is deleted. */
  title: string | null;
  purpose: string | null;
  /**
   * Everyone in the workspace may see the recording: shared with the
   * workspace when the event happened and still (or since deleted). Anything
   * else only its owner sees, and a run it causes is an Only me chat.
   */
  sharedWithWorkspace: boolean;
};

export type WorkspaceRecordingEventsRead = {
  events: WorkspaceRecordingEvent[];
  /** The database clock when it read, the next read's position. */
  readAt: Date;
};

/**
 * The recording events a person may see that a source has not stored yet,
 * oldest first, written after `since`. It reads as that person, so their own
 * recordings and those shared with the workspace are all it ever sees.
 * Events are stamped when they are written rather than when they commit, so
 * callers pass a `since` well before their last read and rely on the
 * "not stored yet" filter for what they already have.
 */
export async function listWorkspaceRecordingEventsForSource(
  db: Database,
  input: {
    workspaceId: string;
    sourceId: string;
    subjectId: string;
    since: Date;
    limit: number;
  },
): Promise<WorkspaceRecordingEventsRead> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const rows = await rawRows<{
      id: string;
      recording_id: string;
      type: string;
      data: Record<string, unknown>;
      occurred_at: Date | string;
      title: string | null;
      purpose: string | null;
      shared: boolean;
    }>(
      tx,
      sql`select event.id, event.recording_id, event.type, event.data, event.occurred_at,
          recording.title, recording.purpose,
          (event.visibility = 'workspace_shared'
            and coalesce(recording.visibility, event.visibility) = 'workspace_shared') as shared
        from recording_events event
        left join recordings recording
          on recording.workspace_id = event.workspace_id and recording.id = event.recording_id
        where event.workspace_id = ${input.workspaceId}
          and event.occurred_at > ${input.since.toISOString()}::timestamptz
          and not exists (
            select 1 from inbound_events stored
            where stored.source_id = ${input.sourceId}::uuid and stored.stream_key = ''
              and stored.external_id = event.id::text)
        order by event.occurred_at, event.id
        limit ${Math.max(1, Math.min(input.limit, 500))}`,
    );
    const [clock] = await rawRows<{ now: Date | string }>(tx, sql`select clock_timestamp() as now`);
    const asDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));
    return {
      events: rows.map((row) => ({
        id: row.id,
        recordingId: row.recording_id,
        type: row.type,
        data: row.data,
        occurredAt: asDate(row.occurred_at),
        title: row.title,
        purpose: row.purpose,
        sharedWithWorkspace: row.shared === true,
      })),
      readAt: asDate(clock!.now),
    };
  });
}

/** One fact about what happened in Opengeni itself, as the reading person may see it. */
export type WorkspaceActivityEvent = {
  id: string;
  type: string;
  occurredAt: Date;
  createdAt: Date;
  sessionId: string | null;
  turnId: string | null;
  subjectId: string | null;
  automationId: string | null;
  automationRunId: string | null;
  chainDepth: number;
  data: Record<string, unknown>;
  /** The chat's title, when the reader may see the chat and it has one. */
  chatTitle: string | null;
  /** The causing automation's name, when the reader may see it. */
  automationName: string | null;
  /** How the workspace names the person the turn ran for. */
  subjectLabel: string | null;
  /** The App an app.* fact is about (migration 1519), and its title. */
  appId: string | null;
  appTitle: string | null;
  /**
   * Everyone in the workspace may see what the fact is about: a chat shared
   * with the workspace, or a record of an App shared with it that every
   * member may read. Usage facts are a member's own or for administrators,
   * so never. Anything else only the reader may see, and a run it causes is
   * an Only me chat.
   */
  sharedWithWorkspace: boolean;
};

export type WorkspaceActivityEventsRead = {
  events: WorkspaceActivityEvent[];
  /** The database clock when it read, the next read's position. */
  readAt: Date;
};

/**
 * Migration 1105. The activity facts (chats finishing, failing, waiting;
 * usage thresholds; App data changes since 1519) a person may see that a source has not stored yet,
 * oldest first, written after `since`. It reads as that person, so row
 * security keeps out other people's private chats and usage, exactly as
 * chat history does. Like recording events, facts are stamped when written,
 * so callers look back and rely on the "not stored yet" filter.
 */
export async function listWorkspaceActivityEventsForSource(
  db: Database,
  input: {
    workspaceId: string;
    sourceId: string;
    subjectId: string;
    since: Date;
    limit: number;
  },
): Promise<WorkspaceActivityEventsRead> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const rows = await rawRows<{
      id: string;
      type: string;
      occurred_at: Date | string;
      created_at: Date | string;
      session_id: string | null;
      turn_id: string | null;
      subject_id: string | null;
      automation_id: string | null;
      automation_run_id: string | null;
      chain_depth: number;
      data: Record<string, unknown>;
      chat_title: string | null;
      automation_name: string | null;
      subject_label: string | null;
      site_id: string | null;
      app_title: string | null;
      shared: boolean;
    }>(
      tx,
      sql`select fact.id, fact.type, fact.occurred_at, fact.created_at, fact.session_id,
          fact.turn_id, fact.subject_id, fact.automation_id, fact.automation_run_id,
          fact.chain_depth, fact.data, chat.title as chat_title, task.name as automation_name,
          member.subject_label, fact.site_id, app.title as app_title,
          (case
            when fact.site_id is not null then coalesce(app.visibility = 'workspace_shared', false)
              and fact.reader_subject_id is null
            -- A chat of a private Slack thread is its owner's alone, even
            -- when its row is shared (as getSessionForSubject).
            when fact.session_id is not null then coalesce(chat.visibility = 'workspace_shared', false)
              and not exists (
                select 1 from slack_interactions private_slack
                where private_slack.workspace_id = chat.workspace_id
                  and private_slack.session_reservation_id = chat.root_session_id
                  and private_slack.visibility = 'private')
            else false
          end) as shared
        from workspace_activity_events fact
        left join sessions chat
          on chat.workspace_id = fact.workspace_id and chat.id = fact.session_id
        left join scheduled_tasks task
          on task.workspace_id = fact.workspace_id and task.id = fact.automation_id
        left join workspace_memberships member
          on member.workspace_id = fact.workspace_id and member.subject_id = fact.subject_id
        left join workspace_artifacts app
          on app.workspace_id = fact.workspace_id and app.id = fact.site_id
        where fact.workspace_id = ${input.workspaceId}
          and fact.created_at > ${input.since.toISOString()}::timestamptz
          and not exists (
            select 1 from inbound_events stored
            where stored.source_id = ${input.sourceId}::uuid and stored.stream_key = ''
              and stored.external_id = fact.id::text)
          -- Someone else's private Slack thread is theirs alone, as in chat history.
          and not exists (
            select 1 from slack_interactions private_slack
            where private_slack.workspace_id = chat.workspace_id
              and private_slack.session_reservation_id = chat.root_session_id
              and private_slack.visibility = 'private'
              and private_slack.owning_subject_id <> ${input.subjectId})
        order by fact.created_at, fact.id
        limit ${Math.max(1, Math.min(input.limit, 500))}`,
    );
    const [clock] = await rawRows<{ now: Date | string }>(tx, sql`select clock_timestamp() as now`);
    const asDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));
    return {
      events: rows.map((row) => ({
        id: row.id,
        type: row.type,
        occurredAt: asDate(row.occurred_at),
        createdAt: asDate(row.created_at),
        sessionId: row.session_id,
        turnId: row.turn_id,
        subjectId: row.subject_id,
        automationId: row.automation_id,
        automationRunId: row.automation_run_id,
        chainDepth: Number(row.chain_depth),
        data: row.data,
        chatTitle: row.chat_title,
        automationName: row.automation_name,
        subjectLabel: row.subject_label,
        appId: row.site_id,
        appTitle: row.app_title,
        sharedWithWorkspace: row.shared === true,
      })),
      readAt: asDate(clock!.now),
    };
  });
}
