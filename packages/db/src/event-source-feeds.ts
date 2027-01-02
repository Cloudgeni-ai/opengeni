import { and, eq, sql } from "drizzle-orm";
import { rawRows, withWorkspaceRls, withWorkspaceSubjectRls, type Database } from "./database";
import { automationsListenTo, triggerHearsSource } from "./event-trigger-listening";
import {
  recordEventDeliveryInTransaction,
  type RecordEventDeliveryInput,
  type RecordEventDeliveryResult,
} from "./event-triggers/deliveries";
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
  /**
   * Counted up by every claim (migration 1909). A read records events,
   * advances the cursor and finishes only while its claim is the latest.
   */
  claimGeneration: number;
};

/**
 * The read's claim is no longer the latest: its lease ran out and another
 * pump claimed the feed, so it must not write. Nothing it did is kept.
 */
export class EventFeedLeaseLostError extends Error {
  constructor() {
    super("Another read took over this feed");
    this.name = "EventFeedLeaseLostError";
  }
}

/** The lease a claim holds; a read writes under it and each delivery renews it. */
export type EventFeedClaim = { generation: number; leaseMs: number };

function leaseEnd(leaseMs: number) {
  return sql`now() + make_interval(secs => ${Math.max(1, leaseMs) / 1000}::double precision)`;
}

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
    claimGeneration: Number(row.claimGeneration),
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
      const until = leaseEnd(leaseMs);
      const [row] = await tx
        .update(schema.eventSourceFeeds)
        .set({
          leaseUntil: until,
          nextActionAt: until,
          claimGeneration: sql`${schema.eventSourceFeeds.claimGeneration} + 1`,
        })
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
 * repositories they ask about, and "Slack (your DMs)" stores just the messages
 * one of them fires on.
 */
export async function listListeningEventTriggers(
  db: Database,
  workspaceId: string,
  sourceId: string,
): Promise<
  Array<{
    eventTypes: string[];
    conditions: unknown[];
    includeOwnEvents: boolean;
    blocked: boolean;
    createdAt: Date;
  }>
> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await rawRows<{
      event_types: string[];
      conditions: unknown[];
      include_own_events: boolean;
      status: string;
      created_at: Date | string;
    }>(
      scoped,
      sql`select trigger.event_types, trigger.conditions, trigger.include_own_events,
          trigger.status, trigger.created_at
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
      includeOwnEvents: row.include_own_events === true,
      blocked: row.status === "blocked",
      createdAt: new Date(row.created_at),
    }));
  });
}

export type EventSourceFeedStepResult = {
  /** The claim this read ran under; a later claim makes the finish a no-op. */
  claimGeneration: number;
  /** Undefined keeps the stored value. */
  cursor?: string | null;
  gapPending?: boolean;
  nextActionAt: Date;
  outcome: { kind: "success" } | { kind: "failure"; error: string };
};

/**
 * Store a read's result and release the lease, while the read's claim is the
 * latest; null when another read has claimed the feed since (or it is gone).
 */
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
                  ? // PostgreSQL text can't hold NUL.
                    result.outcome.error.replaceAll("\u0000", "").slice(0, 500) || "The read failed"
                  : null,
            }),
        updatedAt: sql`now()`,
      })
      .where(
        and(
          feedIs(workspaceId, sourceId),
          eq(schema.eventSourceFeeds.claimGeneration, result.claimGeneration),
        ),
      )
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
  /** The read's claim: a later claim makes this throw EventFeedLeaseLostError. */
  claim: EventFeedClaim;
};

/**
 * Record what a read found and advance the feed's position in one
 * transaction, so a crash never stores events without their position or the
 * reverse. A pending gap marks the first newly stored event. Only the latest
 * claim writes (otherwise EventFeedLeaseLostError, and nothing is stored), and
 * each delivery renews its lease, so a long read keeps the feed.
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
      if (Number(row.claimGeneration) !== input.claim.generation) {
        throw new EventFeedLeaseLostError();
      }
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
          // The next read stays at the lease's end unless a wake moved it
          // earlier (see finish).
          nextActionAt: sql`case
            when ${schema.eventSourceFeeds.leaseUntil} is not null
              and ${schema.eventSourceFeeds.nextActionAt} >= ${schema.eventSourceFeeds.leaseUntil}
            then greatest(${schema.eventSourceFeeds.leaseUntil}, ${leaseEnd(input.claim.leaseMs)})
            else ${schema.eventSourceFeeds.nextActionAt} end`,
          leaseUntil: sql`greatest(${schema.eventSourceFeeds.leaseUntil}, ${leaseEnd(input.claim.leaseMs)})`,
          updatedAt: sql`now()`,
        })
        .where(feedIs(input.workspaceId, input.sourceId))
        .returning();
      return { ...recorded, feed: mapFeed(updated ?? row) };
    }),
  );
}

/**
 * Where a "This workspace" read starts. Facts are stamped when they are
 * written, not when they commit, so a timestamp can't say what a reader has
 * seen. Each fact records the transaction that wrote it (migrations 1911 and
 * 1912); a reader keeps the oldest transaction still running when it read,
 * and the next read takes every fact written by that transaction or a later
 * one that it has not stored yet. A fact the earlier read could not see was
 * written by a transaction still running then, so it is always among them.
 */
export type WorkspaceFeedReadPosition = {
  /** Facts stamped at or before this are never read: when the feed started listening. */
  since: Date;
  /**
   * Read facts written by this transaction or later. Null reads by `since`
   * alone, which a feed's first read uses to learn where it starts.
   */
  afterXact: string | null;
  /**
   * Facts written before migration 1911/1912 recorded no transaction; these
   * are read when stamped after this, as the timestamp position did.
   */
  legacySince: Date | null;
};

/** What a read learned about where the next read starts. */
export type WorkspaceFeedReadMark = {
  /** The database clock when it read. */
  readAt: Date;
  /** The oldest transaction still running when it read (pg_snapshot_xmin). */
  snapshotXmin: string;
  /**
   * The writer of the last fact in transaction order, when the read filled
   * its page; null when it did not, or that fact predates the column.
   */
  lastXact: string | null;
};

function readPositionSql(
  stamp: ReturnType<typeof sql.raw>,
  writer: ReturnType<typeof sql.raw>,
  position: WorkspaceFeedReadPosition,
) {
  const since = sql`${stamp} > ${position.since.toISOString()}::timestamptz`;
  if (position.afterXact === null) return since;
  const legacy = position.legacySince
    ? sql` or (${writer} is null and ${stamp} > ${position.legacySince.toISOString()}::timestamptz)`
    : sql``;
  return sql`${since} and (${writer} >= ${position.afterXact}::bigint${legacy})`;
}

/**
 * The id a fact is stored under once delivered, as text. The cast has to happen
 * here and not in the comparison with `inbound_events.external_id`: under row
 * security Postgres looks nothing up by an expression that calls a function it
 * doesn't know to be leakproof, as this cast does, and then read every stored
 * event for each new fact.
 */
function deliveredAsSql(id: ReturnType<typeof sql.raw>) {
  return sql`(select ${id}::text as external_id offset 0) delivered`;
}

async function readFeedMark(tx: Database): Promise<{ readAt: Date; snapshotXmin: string }> {
  const [mark] = await rawRows<{ now: Date | string; xmin: string }>(
    tx,
    sql`select clock_timestamp() as now,
      (pg_snapshot_xmin(pg_current_snapshot())::text) as xmin`,
  );
  return {
    readAt: mark!.now instanceof Date ? mark!.now : new Date(mark!.now),
    snapshotXmin: String(mark!.xmin),
  };
}

/**
 * The page in time order, and the writer of its last fact in transaction order.
 * Time is compared to the microsecond (`stamp_us`): facts one statement writes
 * fall in the same millisecond, and their clock time keeps them in order.
 */
function pageInTimeOrder<
  Row extends { writer_xact_id: string | null; id: string; stamp_us: string },
>(rows: Row[], limit: number): { rows: Row[]; lastXact: string | null } {
  const lastXact = rows.length >= limit ? (rows.at(-1)?.writer_xact_id ?? null) : null;
  const ordered = [...rows].sort(
    (left, right) =>
      Number(left.stamp_us) - Number(right.stamp_us) || (left.id < right.id ? -1 : 1),
  );
  return { rows: ordered, lastXact: lastXact === null ? null : String(lastXact) };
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
  /** A credential limited to selected workspaces caused it (migration 2316). */
  limitedCredential: boolean;
};

export type WorkspaceRecordingEventsRead = WorkspaceFeedReadMark & {
  /** Oldest first. */
  events: WorkspaceRecordingEvent[];
};

/**
 * The recording events a person may see that a source has not stored yet,
 * from a read position (see WorkspaceFeedReadPosition). It reads as that
 * person, so their own recordings and those shared with the workspace are all
 * it ever sees. A full page holds the earliest writers' facts; the next read
 * continues from the mark it returns.
 */
export async function listWorkspaceRecordingEventsForSource(
  db: Database,
  input: {
    workspaceId: string;
    sourceId: string;
    subjectId: string;
    position: WorkspaceFeedReadPosition;
    limit: number;
  },
): Promise<WorkspaceRecordingEventsRead> {
  const limit = Math.max(1, Math.min(input.limit, 500));
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    // First: every fact this read can't see was written by this transaction or a later one.
    const mark = await readFeedMark(tx);
    const found = await rawRows<{
      id: string;
      recording_id: string;
      type: string;
      data: Record<string, unknown>;
      occurred_at: Date | string;
      title: string | null;
      purpose: string | null;
      shared: boolean;
      limited_credential: boolean | null;
      writer_xact_id: string | null;
      stamp_us: string;
    }>(
      tx,
      sql`select event.id, event.recording_id, event.type, event.data, event.occurred_at,
          recording.title, recording.purpose, event.writer_xact_id::text as writer_xact_id,
          -- The title is read now, so the recording's own mark counts too.
          (event.limited_credential is true or recording.limited_credential is true) as limited_credential,
          (extract(epoch from event.occurred_at) * 1000000)::bigint::text as stamp_us,
          (event.visibility = 'workspace_shared'
            and coalesce(recording.visibility, event.visibility) = 'workspace_shared') as shared
        from recording_events event
        cross join lateral ${deliveredAsSql(sql.raw("event.id"))}
        left join recordings recording
          on recording.workspace_id = event.workspace_id and recording.id = event.recording_id
        where event.workspace_id = ${input.workspaceId}
          and ${readPositionSql(sql.raw("event.occurred_at"), sql.raw("event.writer_xact_id"), input.position)}
          and not exists (
            select 1 from inbound_events stored
            where stored.source_id = ${input.sourceId}::uuid and stored.stream_key = ''
              and stored.external_id = delivered.external_id)
        order by event.writer_xact_id nulls first, event.occurred_at, event.id
        limit ${limit}`,
    );
    const asDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));
    const page = pageInTimeOrder(found, limit);
    return {
      ...mark,
      lastXact: page.lastXact,
      events: page.rows.map((row) => ({
        id: row.id,
        recordingId: row.recording_id,
        type: row.type,
        data: row.data,
        occurredAt: asDate(row.occurred_at),
        title: row.title,
        purpose: row.purpose,
        sharedWithWorkspace: row.shared === true,
        limitedCredential: row.limited_credential === true,
      })),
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
  /** A credential limited to selected workspaces caused it (migration 2313). */
  limitedCredential: boolean;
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

export type WorkspaceActivityEventsRead = WorkspaceFeedReadMark & {
  /** Oldest first. */
  events: WorkspaceActivityEvent[];
};

/**
 * Migration 1105. The activity facts (chats finishing, failing, waiting;
 * usage thresholds; App data changes since 1519) a person may see that a source has not stored yet,
 * from a read position as recording events are. It reads as that person, so row
 * security keeps out other people's private chats and usage, exactly as
 * chat history does.
 */
export async function listWorkspaceActivityEventsForSource(
  db: Database,
  input: {
    workspaceId: string;
    sourceId: string;
    subjectId: string;
    position: WorkspaceFeedReadPosition;
    limit: number;
  },
): Promise<WorkspaceActivityEventsRead> {
  const limit = Math.max(1, Math.min(input.limit, 500));
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const mark = await readFeedMark(tx);
    const found = await rawRows<{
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
      limited_credential: boolean | null;
      data: Record<string, unknown>;
      chat_title: string | null;
      automation_name: string | null;
      subject_label: string | null;
      site_id: string | null;
      app_title: string | null;
      shared: boolean;
      writer_xact_id: string | null;
      stamp_us: string;
    }>(
      tx,
      sql`select fact.id, fact.type, fact.occurred_at, fact.created_at, fact.session_id,
          fact.turn_id, fact.subject_id, fact.automation_id, fact.automation_run_id,
          fact.chain_depth, fact.limited_credential, fact.data, chat.title as chat_title,
          task.name as automation_name,
          member.subject_label, fact.site_id, app.title as app_title,
          fact.writer_xact_id::text as writer_xact_id,
          (extract(epoch from fact.created_at) * 1000000)::bigint::text as stamp_us,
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
        cross join lateral ${deliveredAsSql(sql.raw("fact.id"))}
        left join sessions chat
          on chat.workspace_id = fact.workspace_id and chat.id = fact.session_id
        left join scheduled_tasks task
          on task.workspace_id = fact.workspace_id and task.id = fact.automation_id
        left join workspace_memberships member
          on member.workspace_id = fact.workspace_id and member.subject_id = fact.subject_id
        left join workspace_artifacts app
          on app.workspace_id = fact.workspace_id and app.id = fact.site_id
        where fact.workspace_id = ${input.workspaceId}
          and ${readPositionSql(sql.raw("fact.created_at"), sql.raw("fact.writer_xact_id"), input.position)}
          and not exists (
            select 1 from inbound_events stored
            where stored.source_id = ${input.sourceId}::uuid and stored.stream_key = ''
              and stored.external_id = delivered.external_id)
          -- Someone else's private Slack thread is theirs alone, as in chat history.
          and not exists (
            select 1 from slack_interactions private_slack
            where private_slack.workspace_id = chat.workspace_id
              and private_slack.session_reservation_id = chat.root_session_id
              and private_slack.visibility = 'private'
              and private_slack.owning_subject_id <> ${input.subjectId})
        order by fact.writer_xact_id nulls first, fact.created_at, fact.id
        limit ${limit}`,
    );
    const asDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));
    const page = pageInTimeOrder(found, limit);
    return {
      ...mark,
      lastXact: page.lastXact,
      events: page.rows.map((row) => ({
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
        limitedCredential: row.limited_credential === true,
        data: row.data,
        chatTitle: row.chat_title,
        automationName: row.automation_name,
        subjectLabel: row.subject_label,
        appId: row.site_id,
        appTitle: row.app_title,
        sharedWithWorkspace: row.shared === true,
      })),
    };
  });
}
