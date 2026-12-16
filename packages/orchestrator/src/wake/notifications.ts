import postgres from "postgres";
import { setTimeout as delay } from "node:timers/promises";
import {
  databaseServiceName,
  isDatabaseAuthenticationFailure,
  plainApplicationName,
  type RotatingDatabasePassword,
} from "@opengeni/db";
import { ORCHESTRATOR_CHANNELS, type OrchestratorChannel } from "../sql/sessions";

/** The LISTEN connection is named `<service>:orchestrator-listen`. */
export const ORCHESTRATOR_LISTEN_ROLE = "orchestrator-listen";

export type OrchestratorNotification =
  | { type: "connected" }
  | { type: "disconnected" }
  | {
      type: "notification";
      channel: OrchestratorChannel;
      sessionId?: string;
      id?: string;
      taskQueue?: string;
      state?: string;
      /** Wake hints: whether a loop held the session when the hint was queued. */
      leased?: boolean;
    };

export type OrchestratorNotificationSource = {
  subscribe(listener: (event: OrchestratorNotification) => void): () => void;
  connected(): boolean;
  close(): Promise<void>;
};

/**
 * One pinned LISTEN connection for the orchestrator channels. NOTIFY only
 * shortens waits: every consumer also polls, so a dropped connection or a
 * lost notification delays work and never loses it. Payloads carry the
 * sending schema so embedded schemas sharing one cluster ignore each other.
 */
export function createOrchestratorNotificationSource(
  databaseUrl: string,
  options: {
    /** The service that names the connection (see `@opengeni/db`'s application names). */
    serviceName?: string;
    searchPath?: string;
    reconnectDelayMs?: number;
    credential?: RotatingDatabasePassword;
  } = {},
): OrchestratorNotificationSource {
  const listeners = new Set<(event: OrchestratorNotification) => void>();
  const stop = new AbortController();
  let loop: Promise<void> | undefined;
  let driver: postgres.Sql | undefined;
  let connected = false;
  let schema: string | undefined;
  let wake: (() => void) | undefined;
  const emit = (event: OrchestratorNotification) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        /* A consumer owns its own failure. */
      }
    }
  };
  const disconnect = () => {
    if (connected) {
      connected = false;
      emit({ type: "disconnected" });
    }
    wake?.();
  };
  const run = async () => {
    const credential = options.credential;
    const connectionOptions: postgres.Options<{}> & {
      onnotify: (channel: string, payload: string) => void;
    } = {
      max: 1,
      prepare: false,
      idle_timeout: 0,
      max_lifetime: 0,
      ...(credential ? { pass: (login: object) => credential.password(login) } : {}),
      connection: {
        // Its own name, so the LISTEN connection is visible as such in
        // pg_stat_activity. It reads and writes no tables, so it needs no
        // writer receipt.
        application_name: plainApplicationName(
          databaseServiceName(options.serviceName),
          ORCHESTRATOR_LISTEN_ROLE,
        ),
        ...(options.searchPath ? { search_path: options.searchPath } : {}),
      },
      onclose: disconnect,
      onnotify: (channel, payload) => {
        if (!connected || !(ORCHESTRATOR_CHANNELS as readonly string[]).includes(channel)) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          return;
        }
        if (parsed.schema !== schema) return;
        const notification: Extract<OrchestratorNotification, { type: "notification" }> = {
          type: "notification",
          channel: channel as OrchestratorChannel,
        };
        for (const key of ["sessionId", "id", "taskQueue", "state"] as const) {
          const value = parsed[key];
          if (typeof value === "string") notification[key] = value;
        }
        if (typeof parsed.leased === "boolean") notification.leased = parsed.leased;
        emit(notification);
      },
    };
    driver = postgres(databaseUrl, connectionOptions);
    while (!stop.signal.aborted) {
      const observedCandidate = credential?.position();
      const lost = new Promise<void>((resolve) => {
        wake = resolve;
      });
      try {
        for (const channel of ORCHESTRATOR_CHANNELS) await driver.unsafe(`listen ${channel}`);
        const [row] = await driver<{ schema: string }[]>`select current_schema() as schema`;
        if (stop.signal.aborted) break;
        schema = row?.schema;
        if (!schema) throw new Error("Notification schema unavailable");
        connected = true;
        emit({ type: "connected" });
        await lost;
      } catch (error) {
        // A refused login moves to the next password candidate for the
        // reconnect below (as the session-list listener does).
        if (credential && observedCandidate !== undefined && isDatabaseAuthenticationFailure(error))
          credential.reportAuthenticationFailure(
            credential.refusedPosition(error) ?? observedCandidate,
          );
        disconnect();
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
      if (stop.signal.aborted) throw new Error("Orchestrator listener closed");
      listeners.add(listener);
      loop ??= run();
      return () => {
        listeners.delete(listener);
      };
    },
    connected: () => connected,
    async close() {
      stop.abort();
      disconnect();
      await driver?.end({ timeout: 5 }).catch(() => undefined);
      await loop;
      listeners.clear();
    },
  };
}
