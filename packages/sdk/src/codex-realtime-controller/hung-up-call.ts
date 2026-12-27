import { OpenGeniApiError } from "../errors";
import type {
  BeginSessionRealtimeRequest,
  EndSessionRealtimeRequest,
  SessionRealtimeMode,
  SyncSessionRealtimeLedgerRequest,
  SyncSessionRealtimeLedgerResponse,
} from "../types";
import type { OwnerRecord } from "./owner-record";
import { HUNG_UP_GIVE_UP_MS, HUNG_UP_RETRY_MS, HUNG_UP_TRY_MS } from "./timing";
import type { CodexRealtimeControllerClient, ConnectionRuntime } from "./types";

/** A call that is over for the person and is still being ended on the server. */
export type HungUpCall = {
  /** Settles after the first attempt to tell the server; never rejects. */
  readonly firstTry: Promise<void>;
  /** Settles once nothing more is done for this call; never rejects. */
  readonly settled: Promise<void>;
  /** The server renewed the lease in a request sent before the hang-up. */
  renewed(mode: SessionRealtimeMode): void;
  /** Store what the old connection still has to say. */
  sync(request: SyncSessionRealtimeLedgerRequest): Promise<SyncSessionRealtimeLedgerResponse>;
  /** End it now, for a new call. Rejects with why the server couldn't be told. */
  end(): Promise<void>;
};

/**
 * Finish a call the person has hung up: collect its last words, store them and
 * tell the server, trying again while the network is gone. Its microphone and
 * sound are already off, and nothing here can bring it back. The lease is not
 * extended, so a server that can't be told ends the call by itself; then the
 * words that were not stored are lost.
 */
export function finishHungUpCall(input: {
  client: CodexRealtimeControllerClient;
  workspaceId: string;
  sessionId: string;
  record: OwnerRecord;
  mode: SessionRealtimeMode;
  /** The request that began the call; asked again, it answers with the call as it is. */
  begin: BeginSessionRealtimeRequest;
  reason: EndSessionRealtimeRequest["reason"];
  connection: ConnectionRuntime | null;
  /** Stops waiting for the call's requests that were under way at the hang-up. */
  underWay: AbortController;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}): HungUpCall {
  const { client, workspaceId, sessionId, record } = input;
  let mode = input.mode;
  let connection = input.connection;
  let over = false;
  let running: Promise<void> | null = null;
  let retryTimer: unknown = null;
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => (settle = resolve));

  const release = (): void => {
    const current = connection;
    connection = null;
    current?.bridge.close();
    current?.transport.stop();
  };
  const finish = (): void => {
    if (over) return;
    over = true;
    input.clearTimeout(giveUpTimer);
    input.clearTimeout(underWayTimer);
    if (retryTimer !== null) input.clearTimeout(retryTimer);
    retryTimer = null;
    release();
    settle();
  };
  const giveUpTimer = input.setTimeout(finish, HUNG_UP_GIVE_UP_MS);
  const underWayTimer = input.setTimeout(() => input.underWay.abort(noAnswer()), HUNG_UP_TRY_MS);

  /** A request over a lost network may never be answered. */
  const bounded = <T>(request: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = input.setTimeout(() => reject(noAnswer()), HUNG_UP_TRY_MS);
      request.then(resolve, reject).finally(() => input.clearTimeout(timer));
    });

  // Hosted sessions give their last words only when asked to close. A path
  // that is gone can't bring them, so this waits once.
  const lastWords =
    connection && !connection.closeUnconfirmed
      ? connection.transport.drain?.().catch(() => undefined)
      : undefined;

  /** Whether the server says the call has ended. */
  const ended = async (): Promise<boolean> => {
    try {
      mode = (await bounded(client.beginSessionRealtime(workspaceId, sessionId, input.begin))).mode;
    } catch (error) {
      if (refusedForGood(error)) return true;
      throw error;
    }
    return mode.state === "ended";
  };

  const attempt = async (): Promise<void> => {
    await lastWords;
    const bridge = connection?.bridge;
    if (over) return;
    if (bridge) {
      try {
        await bridge.sealAndFlush();
      } catch (error) {
        if (!versionChanged(error) && !refusedForGood(error)) throw error;
        if (await ended()) return finish();
        await bridge.sealAndFlush().catch(() => undefined);
      }
      if (over) return;
      release();
    }
    const end = () =>
      bounded(
        client.endSessionRealtime(workspaceId, sessionId, mode.id, {
          browserInstanceId: record.browserInstanceId,
          ownerKey: record.ownerKey,
          expectedVersion: mode.version,
          reason: input.reason,
        }),
      );
    try {
      await end();
    } catch (error) {
      if (refusedForGood(error)) return finish();
      if (!versionChanged(error)) throw error;
      if (await ended()) return finish();
      await end();
    }
    finish();
  };

  const run = (): Promise<void> => {
    if (retryTimer !== null) input.clearTimeout(retryTimer);
    retryTimer = null;
    running = attempt()
      .catch((error: unknown) => {
        if (over) return;
        // The provider has nothing more to say; what it said waits in the bridge.
        connection?.transport.stop();
        retryTimer = input.setTimeout(() => void run().catch(() => undefined), HUNG_UP_RETRY_MS);
        throw error;
      })
      .finally(() => (running = null));
    return running;
  };

  const firstTry = run().catch(() => undefined);
  return {
    firstTry,
    settled,
    renewed: (next) => {
      if (next.version > mode.version) mode = next;
    },
    sync: (request) =>
      bounded(
        client.syncSessionRealtimeLedger(workspaceId, sessionId, mode.id, {
          ...request,
          expectedVersion: mode.version,
        }),
      ),
    end: async () => {
      await running?.catch(() => undefined);
      if (!over) await run();
    },
  };
}

/** Worded by hosts like any other network failure. */
function noAnswer(): TypeError {
  return new TypeError("Opengeni did not answer");
}

function versionChanged(error: unknown): boolean {
  return error instanceof OpenGeniApiError && error.status === 409;
}

/** The server answered, and asking again would get the same answer. */
function refusedForGood(error: unknown): boolean {
  return error instanceof OpenGeniApiError && error.status !== 409 && !error.retryable;
}
