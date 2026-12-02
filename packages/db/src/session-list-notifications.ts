import postgres from "postgres";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import {
  DATABASE_AUTHENTICATION_MAX_ATTEMPTS,
  isDatabaseAuthenticationFailure,
  type RotatingDatabasePassword,
} from "./database-credentials";
import type { Database } from "./database";
import { LOSSLESS_CONTENT_WRITER_APPLICATION_NAME } from "./lossless-json";

export const SESSION_LIST_NOTIFICATION_CHANNEL = "opengeni_session_lists";
/** A workspace's recording events or activity facts were written (migration 1706). */
export const WORKSPACE_FACTS_NOTIFICATION_CHANNEL = "opengeni_workspace_facts";
/**
 * Work became due in a delivery queue the API drains (migration 1709): a
 * native push, Slack interaction or App Home refresh, memory Slack
 * publication or Temporal schedule cleanup, or a Slack thread opened for its
 * chat's answers (migration 1711). Pumps wait for it when idle.
 */
export const QUEUE_WAKE_NOTIFICATION_CHANNEL = "opengeni_queue_wakes";
export const QUEUE_WAKE_QUEUES = [
  "native_push",
  "slack_interaction",
  "slack_app_home",
  "slack_delivery",
  "memory_slack",
  "temporal_schedule_cleanup",
] as const;
export type QueueWakeQueue = (typeof QUEUE_WAKE_QUEUES)[number];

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
};
export type SessionListNotification =
  | { type: "connected" | "disconnected" }
  | { type: "change"; change: SessionListDatabaseChange };
export type WorkspaceFactsNotification =
  | { type: "connected" | "disconnected" }
  | { type: "facts"; workspaceId: string };
export type QueueWakeNotification =
  | { type: "connected" | "disconnected" }
  | { type: "wake"; queue: QueueWakeQueue };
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
    (row.draft === true && typeof row.subjectId !== "string")
  )
    return null;
  return row as SessionListDatabaseChange;
}

/** A queue in `opengeni_private` (native pushes) names no data schema. */
function parseQueueWake(payload: string): { schema: string | null; queue: QueueWakeQueue } | null {
  try {
    const value = JSON.parse(payload) as { schema?: unknown; queue?: unknown } | null;
    return value &&
      (value.schema === undefined || typeof value.schema === "string") &&
      (QUEUE_WAKE_QUEUES as readonly unknown[]).includes(value.queue)
      ? { schema: value.schema ?? null, queue: value.queue as QueueWakeQueue }
      : null;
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
 * One lazy, session-pinned connection per API database handle. A transaction-mode
 * pooler is not a notification transport: callers must provide a direct/session
 * URL or leave this capability absent (the existing polling client still works).
 * Notifications are hints, not a replay log. Every successful LISTEN, including
 * reconnect, announces reconciliation before clients can consider themselves live.
 */
export function createSessionListChangeSource(
  databaseUrl: string,
  options: {
    searchPath?: string;
    reconnectDelayMs?: number;
    /** File-backed password for the same login (see `createDb`'s `passwordFiles`). */
    credential?: RotatingDatabasePassword;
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
        application_name: LOSSLESS_CONTENT_WRITER_APPLICATION_NAME,
        ...(options.searchPath ? { search_path: options.searchPath } : {}),
      },
      onclose: disconnect,
      onnotify: (channel, payload) => {
        if (!connected) return;
        if (channel === QUEUE_WAKE_NOTIFICATION_CHANNEL) {
          const due = queueListeners.size ? parseQueueWake(payload) : null;
          if (due && (due.schema === null || due.schema === schema))
            emitTo(queueListeners, { type: "wake", queue: due.queue });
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
