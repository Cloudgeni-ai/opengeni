import postgres from "postgres";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import {
  DATABASE_AUTHENTICATION_MAX_ATTEMPTS,
  isDatabaseAuthenticationFailure,
  type RotatingDatabasePassword,
} from "./database-credentials";
import type { Database } from "./database";
import { databaseServiceName, writerApplicationName } from "./application-name";

export const SESSION_LIST_NOTIFICATION_CHANNEL = "opengeni_session_lists";
/** A workspace's recording events or activity facts were written (migration 1706). */
export const WORKSPACE_FACTS_NOTIFICATION_CHANNEL = "opengeni_workspace_facts";
/**
 * Work became due in a delivery queue the API drains (migration 1709): a
 * native push, Slack interaction or App Home refresh, memory Slack
 * publication or Temporal schedule cleanup, or a Slack thread opened for its
 * chat's answers (migration 1711). Migration 1714 adds the webhook, usage
 * maintenance, automation event, event subscription, app sync, account
 * deletion and scheduled-task lifecycle queues, whose hints may say how long
 * until the work is due. Migration 1908 adds the cleanup of a deleted
 * workspace's objects outside Postgres. Pumps wait for it when idle.
 */
export const QUEUE_WAKE_NOTIFICATION_CHANNEL = "opengeni_queue_wakes";
export const QUEUE_WAKE_QUEUES = [
  "native_push",
  "slack_interaction",
  "slack_app_home",
  "slack_delivery",
  "memory_slack",
  "temporal_schedule_cleanup",
  "workspace_webhook",
  "usage_maintenance",
  "event_trigger",
  "event_subscription",
  "app_sync",
  "account_deletion",
  "scheduled_task_lifecycle",
  "workspace_deletion_cleanup",
] as const;
export type QueueWakeQueue = (typeof QUEUE_WAKE_QUEUES)[number];

/**
 * The triggers migration 1714 (and 1987 for native pushes) adds, by the queue
 * they hint. A pump whose triggers are missing (a binary running before its
 * migration) keeps its fixed interval; see `queueWakeTriggersInstalled`.
 */
export const QUEUE_DUE_WAKE_TRIGGERS = {
  native_push: ["native_push_deliveries_wake_v1", "native_push_deliveries_due_insert_v1"],
  workspace_webhook: [
    "workspace_webhook_deliveries_due_insert_v1",
    "workspace_webhook_deliveries_due_update_v1",
    "organization_webhook_deliveries_due_insert_v1",
    "organization_webhook_deliveries_due_update_v1",
    "workspace_webhooks_enabled_wake_v1",
    "organization_webhooks_enabled_wake_v1",
  ],
  usage_maintenance: [
    "usage_maintenance_due_wake_insert_v1",
    "usage_maintenance_due_wake_update_v1",
    "usage_allowance_membership_changes_wake_v1",
  ],
  event_trigger: [
    "scheduled_task_event_settings_due_insert_v1",
    "scheduled_task_event_settings_due_update_v1",
  ],
  event_subscription: [
    "mcp_event_subscriptions_due_insert_v1",
    "mcp_event_subscriptions_due_update_v1",
    "event_source_feeds_due_insert_v1",
    "event_source_feeds_due_update_v1",
  ],
  app_sync: ["app_sync_queue_due_insert_v1", "app_sync_queue_due_update_v1"],
  account_deletion: [
    "account_deletion_requests_due_insert_v1",
    "account_deletion_requests_due_update_v1",
  ],
  scheduled_task_lifecycle: [
    "scheduled_task_schedule_outbox_due_insert_v1",
    "scheduled_task_schedule_outbox_due_update_v1",
    "scheduled_task_blocker_reviews_notice_wake_insert_v1",
    "scheduled_task_blocker_reviews_notice_wake_update_v1",
    "scheduled_tasks_lifecycle_wake_v1",
    "scheduled_task_runs_lifecycle_wake_insert_v1",
    "scheduled_task_runs_lifecycle_wake_update_v1",
    "scheduled_task_event_settings_completed_wake_v1",
  ],
} as const satisfies Partial<Record<QueueWakeQueue, readonly string[]>>;

/**
 * Whether every named hint trigger is installed and enabled on this
 * database's data schema or `opengeni_private`. Read from the catalog, which
 * every role may read, so it needs no grant. Null when the probe failed.
 */
export async function queueWakeTriggersInstalled(
  db: Database,
  triggers: readonly string[],
): Promise<boolean | null> {
  if (triggers.length === 0) return true;
  try {
    const rows = await db.execute<{ installed: number }>(
      sql`select count(distinct t.tgname)::int as installed
        from pg_catalog.pg_trigger t
        join pg_catalog.pg_class c on c.oid = t.tgrelid
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where t.tgname = any(${`{${triggers.join(",")}}`}::text[])
          and t.tgenabled <> 'D'
          and n.nspname in (pg_catalog.current_schema(), 'opengeni_private')`,
    );
    return Number(rows[0]?.installed ?? 0) === new Set(triggers).size;
  } catch {
    return null;
  }
}

/** The queues whose earliest later due time `queueEarliestDueInMs` reads. */
export const QUEUE_EARLIEST_DUE_QUEUES = [
  "workspace_webhook",
  "event_trigger",
  "event_subscription",
  "account_deletion",
  "scheduled_task_lifecycle",
] as const satisfies readonly QueueWakeQueue[];

/**
 * How long until work in a hinted queue next comes due (the webhook queue
 * includes usage maintenance), in milliseconds by the database's clock, from
 * the same indexes its claims use (migration 1714's `queue_earliest_due_v1`).
 * Relative, like a hint's `in`, so replica clock skew doesn't matter. A pump
 * reads it when its listener (re)connects, as the hints that announced those
 * times may have been sent while it wasn't listening. Null when nothing is
 * due later, when the runtime can't execute the reader (a database before
 * migration 1715 grants it; checked first, so no call errors on the server)
 * or the query fails: the pump's idle cap then covers it.
 */
export async function queueEarliestDueInMs(
  db: Database,
  queue: (typeof QUEUE_EARLIEST_DUE_QUEUES)[number],
): Promise<number | null> {
  try {
    // A function's EXECUTE is checked when a statement starts, even in an
    // untaken CASE branch, so ask first rather than log an error per connect.
    const granted = await db.execute<{ granted: boolean | null }>(
      sql`select has_function_privilege(to_regprocedure('opengeni_private.queue_earliest_due_v1(text)'), 'EXECUTE') as granted`,
    );
    if (granted[0]?.granted !== true) return null;
    const rows = await db.execute<{ in_ms: number | string | null }>(
      sql`select ceil(extract(epoch from opengeni_private.queue_earliest_due_v1(${queue}::text) - clock_timestamp()) * 1000)::float8 as in_ms`,
    );
    const inMs = Number(rows[0]?.in_ms ?? Number.NaN);
    return Number.isFinite(inMs) && inMs > 0 ? inMs : null;
  } catch {
    return null;
  }
}

/** Database-private hint. Never forward this payload directly to a client. */
export type SessionListDatabaseChange = {
  schema: string;
  workspaceId: string;
  sessionId: string | null;
  subjectId: string | null;
  all: boolean;
  /**
   * The author's own draft changed: their composer draft in `sessionId`, or
   * their new-chat draft when `sessionId` is null. Only that author's own
   * streams act on it; it is never a session-list change.
   */
  draft?: true;
  /**
   * The app (Site) whose sidebar badge may have changed: its badge records
   * were written, or (with `subjectId`) that person opened it or muted it.
   * Streams recheck that the viewer sees the app before hinting a re-read.
   * Older readers treat it as a change of nothing.
   */
  appBadges?: string;
  /**
   * The recipient's inbox changed (an item opened, closed, was read or
   * snoozed; migration 1957): only that person's streams, in any of their
   * workspaces, hint a re-read. Older readers treat it as a change of nothing.
   */
  inbox?: true;
};
export type SessionListNotification =
  | { type: "connected" | "disconnected" }
  | { type: "change"; change: SessionListDatabaseChange };
export type WorkspaceFactsNotification =
  | { type: "connected" | "disconnected" }
  | { type: "facts"; workspaceId: string };
export type QueueWakeNotification =
  | { type: "connected" | "disconnected" }
  | {
      type: "wake";
      queue: QueueWakeQueue;
      /** Milliseconds until the work is due, measured by the database at the write; absent when due now. */
      inMs?: number;
    };
export type SessionListChangeSource = {
  subscribe(listener: (event: SessionListNotification) => void): () => void;
  /** Hints that a workspace's facts were committed, on the same connection. */
  subscribeWorkspaceFacts?(listener: (event: WorkspaceFactsNotification) => void): () => void;
  /** Hints that a queue has due work, on the same connection. */
  subscribeQueueWakes?(listener: (event: QueueWakeNotification) => void): () => void;
  close(): Promise<void>;
};

function parseChange(payload: string): SessionListDatabaseChange | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.schema !== "string" ||
    typeof row.workspaceId !== "string" ||
    (row.sessionId !== null && typeof row.sessionId !== "string") ||
    (row.subjectId !== null && typeof row.subjectId !== "string") ||
    typeof row.all !== "boolean" ||
    (row.draft !== undefined && row.draft !== true) ||
    (row.draft === true && typeof row.subjectId !== "string") ||
    (row.appBadges !== undefined && typeof row.appBadges !== "string") ||
    (row.inbox !== undefined && row.inbox !== true) ||
    (row.inbox === true && typeof row.subjectId !== "string")
  )
    return null;
  return row as SessionListDatabaseChange;
}

/** A queue in `opengeni_private` (native pushes) names no data schema. */
function parseQueueWake(
  payload: string,
): { schema: string | null; queue: QueueWakeQueue; inMs?: number } | null {
  try {
    const value = JSON.parse(payload) as { schema?: unknown; queue?: unknown; in?: unknown } | null;
    if (
      !value ||
      !(value.schema === undefined || typeof value.schema === "string") ||
      !(QUEUE_WAKE_QUEUES as readonly unknown[]).includes(value.queue)
    )
      return null;
    const queue = value.queue as QueueWakeQueue;
    const schema = (value.schema as string | undefined) ?? null;
    // A malformed delay still wakes the pump at once.
    return typeof value.in === "number" && Number.isFinite(value.in) && value.in > 0
      ? { schema, queue, inMs: value.in }
      : { schema, queue };
  } catch {
    return null;
  }
}

function parseFacts(payload: string): { schema: string; workspaceId: string } | null {
  try {
    const value = JSON.parse(payload) as { schema?: unknown; workspaceId?: unknown } | null;
    return value && typeof value.schema === "string" && typeof value.workspaceId === "string"
      ? { schema: value.schema, workspaceId: value.workspaceId }
      : null;
  } catch {
    return null;
  }
}

/**
 * How often a listening process sends the session-list hints queued while it
 * drains (migration 2018). Streams pass hints on at most every 15 seconds, so
 * this adds nothing a client sees; idle, it costs one statement per interval.
 */
export const SESSION_LIST_HINT_PUMP_INTERVAL_MS = 1_000;
/** How long a pump's registration lasts without a drain renewing it. */
export const SESSION_LIST_HINT_PUMP_TTL_MS = 10_000;
/** Hints sent per drain; a full batch drains again at once. */
export const SESSION_LIST_HINT_PUMP_BATCH = 10_000;
/**
 * How long a leaving pump waits for the writers that saw it to finish before
 * its last drain. A writer still open after this finds no live pump as it
 * commits and sends its hints itself (migration 2018's commit check).
 */
export const SESSION_LIST_HINT_PUMP_RETIRE_FENCE_MS = 5_000;
const SESSION_LIST_HINT_PUMP_RETIRE_POLL_MS = 20;
/** After the tables are missing or not granted (an older database), ask again this late. */
const SESSION_LIST_HINT_PUMP_UNAVAILABLE_RETRY_MS = 60_000;

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * One statement: renew this pump's registration when half its lifetime has
 * passed (unless it is retiring), remove registrations that expired a minute
 * ago, take up to a batch of queued hints that no other drain holds, and send
 * each distinct one. It commits as one short transaction, so its pg_notify
 * takes the database-wide commit lock once per drain instead of once per write.
 */
function sessionListHintDrainSql(schema: string): string {
  const pumps = `${quoteIdentifier(schema)}.session_list_hint_pumps`;
  const outbox = `${quoteIdentifier(schema)}.session_list_hint_outbox`;
  return `with beat as (
    insert into ${pumps} as pump (pump_id, alive_until)
    select $1::uuid, clock_timestamp() + make_interval(secs => $2::float8) where $4::boolean
    on conflict (pump_id) do update set alive_until = excluded.alive_until
    where pump.alive_until < clock_timestamp() + make_interval(secs => $2::float8 / 2)
    returning 1
  ), expired as (
    delete from ${pumps}
    where $4::boolean and pump_id <> $1::uuid
      and alive_until < clock_timestamp() - interval '1 minute'
  ), queued as (
    delete from ${outbox}
    where ctid = any (array(select ctid from ${outbox} limit $3::int for update skip locked))
    returning payload
  ), sent as (
    select count(pg_notify('${SESSION_LIST_NOTIFICATION_CHANNEL}', d.payload))::int as hints
    from (select distinct payload from queued) d
  )
  select (select count(*) from queued)::int as queued, (select hints from sent) as hints,
    (select count(*) from beat)::int as beats`;
}

function isUnavailableHintPumpError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  // Undefined table or insufficient privilege: a database before migration 2018.
  return code === "42P01" || code === "42501";
}

/**
 * Tell the author's other devices that their draft changed, when this
 * transaction commits. The hint names no content: a device that follows it
 * reads the draft again through its own authorized, author-only read.
 */
export async function notifyActorDraftChanged(
  db: Database,
  input: { workspaceId: string; subjectId: string; sessionId: string | null },
): Promise<void> {
  await db.execute(
    sql`select pg_notify(${SESSION_LIST_NOTIFICATION_CHANNEL}, json_build_object(
      'schema', current_schema(), 'workspaceId', ${input.workspaceId}::text,
      'sessionId', ${input.sessionId}::text, 'subjectId', ${input.subjectId}::text,
      'all', false, 'draft', true)::text)`,
  );
}

/**
 * Hint, when this transaction commits, that an app's sidebar badge may have
 * changed: for everyone who sees the app, or with `subjectId` only for that
 * person (they opened it or muted it). The hint names only the app; streams
 * check the viewer sees it, and clients read their own badges again.
 */
export async function notifyAppBadgesChanged(
  db: Database,
  input: { workspaceId: string; siteId: string; subjectId?: string | null },
): Promise<void> {
  await db.execute(
    sql`select pg_notify(${SESSION_LIST_NOTIFICATION_CHANNEL}, json_build_object(
      'schema', current_schema(), 'workspaceId', ${input.workspaceId}::text,
      'sessionId', null, 'subjectId', ${input.subjectId ?? null}::text,
      'all', false, 'appBadges', ${input.siteId}::text)::text)`,
  );
}

/**
 * One lazy, session-pinned connection per API database handle. A transaction-mode
 * pooler is not a notification transport: callers must provide a direct/session
 * URL or leave this capability absent (the existing polling client still works).
 * Notifications are hints, not a replay log. Every successful LISTEN, including
 * reconnect, announces reconciliation before clients can consider themselves live.
 *
 * While it listens, the connection also drains the session-list hints that
 * writers queue instead of notifying in their own transaction (migration
 * 2018), and sends them on the same channel to every listener. `hintPump:
 * false` turns that off; the triggers then keep notifying in the writers'
 * transactions unless another process drains.
 */
export function createSessionListChangeSource(
  databaseUrl: string,
  options: {
    /** Names the connection `<service>:session-list` (see `application-name.ts`). */
    serviceName?: string;
    searchPath?: string;
    reconnectDelayMs?: number;
    /** File-backed password for the same login (see `createDb`'s `passwordFiles`). */
    credential?: RotatingDatabasePassword;
    hintPump?:
      | false
      | { intervalMs?: number; ttlMs?: number; batch?: number; retireFenceMs?: number };
  } = {},
): SessionListChangeSource {
  const credential = options.credential;
  const listeners = new Set<(event: SessionListNotification) => void>();
  const factListeners = new Set<(event: WorkspaceFactsNotification) => void>();
  const queueListeners = new Set<(event: QueueWakeNotification) => void>();
  const stop = new AbortController();
  let loop: Promise<void> | undefined;
  let driver: postgres.Sql | undefined;
  let connected = false;
  let schema: string | undefined;
  let generation = 0;
  let wake: (() => void) | undefined;
  /** Reconnects right after a 28P01 since the last successful LISTEN. */
  let immediateReconnects = 0;
  let immediateReconnectsGeneration: number | undefined;
  const pump = options.hintPump === false ? null : (options.hintPump ?? {});
  const pumpId = crypto.randomUUID();
  const pumpIntervalMs = Math.max(10, pump?.intervalMs ?? SESSION_LIST_HINT_PUMP_INTERVAL_MS);
  const pumpTtlMs = Math.max(pumpIntervalMs * 3, pump?.ttlMs ?? SESSION_LIST_HINT_PUMP_TTL_MS);
  const pumpBatch = Math.max(1, Math.floor(pump?.batch ?? SESSION_LIST_HINT_PUMP_BATCH));
  const pumpRetireFenceMs = Math.max(
    0,
    pump?.retireFenceMs ?? SESSION_LIST_HINT_PUMP_RETIRE_FENCE_MS,
  );
  let pumpTimer: ReturnType<typeof setTimeout> | undefined;
  let pumpDraining: Promise<void> | undefined;
  let pumpUnavailableUntil = 0;
  let pumpRegistered = false;
  /** Set by close: no drain may register this pump again after it leaves. */
  let pumpRetiring = false;
  const drainHints = async (beat: boolean): Promise<number> => {
    if (!driver || !schema) return 0;
    const [row] = await driver.unsafe<{ queued: number }[]>(sessionListHintDrainSql(schema), [
      pumpId,
      pumpTtlMs / 1000,
      pumpBatch,
      beat,
    ]);
    return Number(row?.queued ?? 0);
  };
  const stopPump = () => {
    if (pumpTimer) clearTimeout(pumpTimer);
    pumpTimer = undefined;
  };
  const schedulePump = (pumpGeneration: number, delayMs: number) => {
    stopPump();
    if (!pump || pumpRetiring || stop.signal.aborted || generation !== pumpGeneration) return;
    pumpTimer = setTimeout(() => {
      pumpTimer = undefined;
      if (pumpRetiring || stop.signal.aborted || generation !== pumpGeneration || !connected)
        return;
      if (Date.now() < pumpUnavailableUntil) {
        schedulePump(pumpGeneration, pumpIntervalMs);
        return;
      }
      pumpDraining = drainHints(true).then(
        (queued) => {
          pumpRegistered = true;
          schedulePump(pumpGeneration, queued >= pumpBatch ? 0 : pumpIntervalMs);
        },
        (error: unknown) => {
          // A lost connection reconnects (and restarts the pump) on its own.
          if (isUnavailableHintPumpError(error))
            pumpUnavailableUntil = Date.now() + SESSION_LIST_HINT_PUMP_UNAVAILABLE_RETRY_MS;
          schedulePump(pumpGeneration, pumpIntervalMs);
        },
      );
    }, delayMs);
    pumpTimer.unref?.();
  };
  /**
   * Leave the pumps, wait for the writers that saw this pump to finish, then
   * send what is queued, so a hint queued just before this pump left and
   * committed after is not left behind when it was the last pump.
   * A writer that commits after the delete finds no live pump as it commits
   * and sends its hints itself; this wait covers the writers whose commit
   * check still saw this pump, from that check to their commit.
   */
  const retirePump = async () => {
    pumpRetiring = true;
    stopPump();
    await pumpDraining?.catch(() => undefined);
    if (!pumpRegistered || !driver || !schema || !connected) return;
    try {
      await driver.unsafe(
        `delete from ${quoteIdentifier(schema)}.session_list_hint_pumps where pump_id = $1::uuid`,
        [pumpId],
      );
      // The hint triggers run per row, after the row is written, so a writer
      // that saw this pump had its transaction ID before the delete committed:
      // below the next ID now. Once no lower ID is running, each such writer
      // has committed its queued hint or rolled it back. Read-only
      // transactions hold no ID and never delay this.
      const [fence] = await driver.unsafe<{ next: string }[]>(
        `select pg_snapshot_xmax(pg_current_snapshot())::text as next`,
      );
      const deadline = Date.now() + pumpRetireFenceMs;
      for (;;) {
        const [row] = await driver.unsafe<{ passed: boolean }[]>(
          `select pg_snapshot_xmin(pg_current_snapshot()) >= $1::xid8 as passed`,
          [fence!.next],
        );
        if (row?.passed || Date.now() >= deadline) break;
        await delay(SESSION_LIST_HINT_PUMP_RETIRE_POLL_MS);
      }
      await drainHints(false);
    } catch {
      // Its registration expires on its own; the next drain anywhere, or the
      // first write after every pump left, sends what is queued.
    }
  };
  const emitTo = <Event>(targets: Set<(event: Event) => void>, event: Event) => {
    for (const listener of targets) {
      // One stopped HTTP consumer cannot disconnect every other subscriber.
      try {
        listener(event);
      } catch {
        /* The consumer owns its stream failure. */
      }
    }
  };
  const emit = (event: SessionListNotification) => emitTo(listeners, event);
  const emitState = (type: "connected" | "disconnected") => {
    emit({ type });
    emitTo(factListeners, { type });
    emitTo(queueListeners, { type });
  };
  const disconnect = () => {
    generation++;
    stopPump();
    if (connected) {
      connected = false;
      emitState("disconnected");
    }
    wake?.();
  };
  const run = async () => {
    // postgres.js passes onnotify through parseOptions, but omits it from its
    // public Options type. Its listen() wrapper replaces onclose, hiding loss
    // from consumers. Keep both callbacks on this single pinned connection;
    // the real-PostgreSQL reconnect test covers this driver integration.
    const connectionOptions: postgres.Options<{}> & {
      onnotify: (channel: string, payload: string) => void;
    } = {
      max: 1,
      prepare: false,
      idle_timeout: 0,
      max_lifetime: 0,
      // Asked on every (re)connect: re-reads the files, so a rotated password
      // applies to the next LISTEN, and records it for that login.
      ...(credential ? { pass: (login: object) => credential.password(login) } : {}),
      connection: {
        // The hint pump writes through this connection, so it carries the
        // writer receipt like the pool.
        application_name: writerApplicationName(
          databaseServiceName(options.serviceName),
          "session-list",
        ),
        ...(options.searchPath ? { search_path: options.searchPath } : {}),
      },
      onclose: disconnect,
      onnotify: (channel, payload) => {
        if (!connected) return;
        if (channel === QUEUE_WAKE_NOTIFICATION_CHANNEL) {
          const due = queueListeners.size ? parseQueueWake(payload) : null;
          if (due && (due.schema === null || due.schema === schema))
            emitTo(
              queueListeners,
              due.inMs === undefined
                ? { type: "wake", queue: due.queue }
                : { type: "wake", queue: due.queue, inMs: due.inMs },
            );
          return;
        }
        if (channel === WORKSPACE_FACTS_NOTIFICATION_CHANNEL) {
          const facts = factListeners.size ? parseFacts(payload) : null;
          if (facts && facts.schema === schema)
            emitTo(factListeners, { type: "facts", workspaceId: facts.workspaceId });
          return;
        }
        if (channel !== SESSION_LIST_NOTIFICATION_CHANNEL || !listeners.size) return;
        const change = parseChange(payload);
        if (change && change.schema === schema) emit({ type: "change", change });
      },
    };
    driver = postgres(databaseUrl, connectionOptions);
    while (!stop.signal.aborted) {
      const observedGeneration = generation;
      const observedCandidate = credential?.position();
      const lost = new Promise<void>((resolve) => {
        wake = resolve;
      });
      try {
        // LISTEN is committed before the caller's reconciliation read. Any
        // earlier change is in that read; any later commit reaches the socket.
        await driver.unsafe(`listen ${SESSION_LIST_NOTIFICATION_CHANNEL}`);
        await driver.unsafe(`listen ${WORKSPACE_FACTS_NOTIFICATION_CHANNEL}`);
        await driver.unsafe(`listen ${QUEUE_WAKE_NOTIFICATION_CHANNEL}`);
        const [row] = await driver<{ schema: string }[]>`select current_schema() as schema`;
        if (stop.signal.aborted) break;
        if (generation !== observedGeneration) continue;
        schema = row?.schema;
        if (!schema) throw new Error("Notification schema unavailable");
        connected = true;
        immediateReconnects = 0;
        emitState("connected");
        // Drain at once: hints queued while this pump was away wait for it.
        schedulePump(generation, 0);
        await lost;
      } catch (error) {
        // A refused login moves this connection to the next candidate unless
        // it used a password already replaced (stale); the reconnect below
        // then tries the selected one. Nothing ran on a refused login.
        let retryNow = false;
        if (
          credential &&
          observedCandidate !== undefined &&
          isDatabaseAuthenticationFailure(error)
        ) {
          const outcome = credential.reportAuthenticationFailure(
            credential.refusedPosition(error) ?? observedCandidate,
          );
          // Another password is selected now: try it at once rather than
          // after the reconnect delay, a bounded number of times until this
          // connection listens again or the files change, so passwords that
          // are all refused cannot alternate without a pause.
          const filesGeneration = credential.position().generation;
          if (filesGeneration !== immediateReconnectsGeneration) {
            immediateReconnectsGeneration = filesGeneration;
            immediateReconnects = 0;
          }
          retryNow =
            outcome !== "unchanged" &&
            immediateReconnects < DATABASE_AUTHENTICATION_MAX_ATTEMPTS - 1;
        }
        disconnect();
        if (retryNow && !stop.signal.aborted) {
          immediateReconnects += 1;
          continue;
        }
      }
      if (!stop.signal.aborted) {
        await delay(options.reconnectDelayMs ?? 1000, undefined, { signal: stop.signal }).catch(
          () => undefined,
        );
      }
    }
  };
  return {
    subscribe(listener) {
      if (stop.signal.aborted) throw new Error("Session list listener closed");
      listeners.add(listener);
      listener({ type: connected ? "connected" : "disconnected" });
      loop ??= run();
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeWorkspaceFacts(listener) {
      if (stop.signal.aborted) throw new Error("Session list listener closed");
      factListeners.add(listener);
      listener({ type: connected ? "connected" : "disconnected" });
      loop ??= run();
      return () => {
        factListeners.delete(listener);
      };
    },
    subscribeQueueWakes(listener) {
      if (stop.signal.aborted) throw new Error("Session list listener closed");
      queueListeners.add(listener);
      listener({ type: connected ? "connected" : "disconnected" });
      loop ??= run();
      return () => {
        queueListeners.delete(listener);
      };
    },
    async close() {
      await retirePump();
      stop.abort();
      disconnect();
      await driver?.end();
      await loop;
      listeners.clear();
      factListeners.clear();
      queueListeners.clear();
    },
  };
}
