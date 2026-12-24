import { describe, expect, test } from "bun:test";
import { OpenGeniApiError, OpenGeniStreamError } from "../src/errors";
import {
  sessionEventStreamCoveredThrough,
  streamSessionEvents,
  type SessionEventStreamTransport,
  type StreamConnectionState,
} from "../src/stream";
import type { SessionEvent } from "../src/types";
import { bytesStream, collect, hangingBytesStream, makeEvent, sseBlock } from "./helpers";

type Connection = { events: SessionEvent[]; hang?: boolean; raw?: string } | { error: unknown };

/**
 * Scripted transport: each openStream call consumes the next connection
 * script. Records the `after` cursor of every connection and every
 * listEvents call.
 */
function scriptedTransport(
  connections: Connection[],
  replayStore: SessionEvent[] = [],
): SessionEventStreamTransport & {
  openedAfter: number[];
  listCalls: Array<{ after: number; limit: number }>;
} {
  let next = 0;
  const openedAfter: number[] = [];
  const listCalls: Array<{ after: number; limit: number }> = [];
  return {
    openedAfter,
    listCalls,
    openStream: async (after, signal) => {
      openedAfter.push(after);
      const connection = connections[next];
      if (!connection) {
        // Script exhausted: hang until aborted so tests must end via signal.
        return hangingBytesStream([], signal);
      }
      next += 1;
      if ("error" in connection) {
        throw connection.error;
      }
      const wire = (connection.raw ?? "") + connection.events.map(sseBlock).join("");
      return connection.hang ? hangingBytesStream([wire], signal) : bytesStream([wire]);
    },
    listEvents: async (after, limit) => {
      listCalls.push({ after, limit });
      return replayStore.filter((event) => event.sequence > after).slice(0, limit);
    },
  };
}

function sequences(events: SessionEvent[]): number[] {
  return events.map((event) => event.sequence);
}

const FAST = { reconnectDelayMs: 1, maxReconnectDelayMs: 2 };

describe("streamSessionEvents", () => {
  test("a non-blocking open observer cannot delay live event delivery", async () => {
    let releaseReconciliation = (): void => undefined;
    const reconciliation = new Promise<void>((resolve) => {
      releaseReconciliation = resolve;
    });
    let reconciled = false;
    const events = await collect(
      streamSessionEvents(scriptedTransport([{ events: [makeEvent(1)] }]), {
        reconnect: false,
        onOpen: () => {
          void reconciliation.then(() => {
            reconciled = true;
          });
        },
      }),
    );

    expect(sequences(events)).toEqual([1]);
    expect(reconciled).toBe(false);
    releaseReconciliation();
    await reconciliation;
    await Promise.resolve();
    expect(reconciled).toBe(true);
  });

  test("awaits authoritative reconciliation before reporting Live", async () => {
    let reconciled = false;
    const states: string[] = [];
    const events = collect(
      streamSessionEvents(scriptedTransport([{ events: [makeEvent(1)] }]), {
        reconnect: false,
        beforeLive: async () => {
          await Bun.sleep(1);
          reconciled = true;
        },
        onStateChange: (state) => states.push(state),
      }),
    );
    expect((await events).map((event) => event.sequence)).toEqual([1]);
    expect(reconciled).toBe(true);
    expect(states).toEqual(["connecting", "live"]);
  });
  test("retries when reconciliation exceeds its hard bound", async () => {
    let reconciliations = 0;
    const transport = scriptedTransport([{ events: [makeEvent(1)] }, { events: [makeEvent(1)] }]);
    const events = await collect(
      streamSessionEvents(transport, {
        reconnect: false,
        reconnectJitterRatio: 0,
        beforeLiveTimeoutMs: 2,
        beforeLive: async () => {
          reconciliations += 1;
          if (reconciliations === 1) await new Promise<void>(() => {});
        },
      }),
    ).catch(async (error) => {
      // A non-reconnecting caller receives the bounded failure directly.
      expect(error).toBeInstanceOf(TypeError);
      return [];
    });
    expect(events).toEqual([]);

    const recoveredTransport = scriptedTransport([
      { events: [makeEvent(1)] },
      { events: [makeEvent(1)] },
    ]);
    reconciliations = 0;
    const controller = new AbortController();
    const recovered: SessionEvent[] = [];
    for await (const event of streamSessionEvents(recoveredTransport, {
      ...FAST,
      reconnectJitterRatio: 0,
      beforeLiveTimeoutMs: 2,
      beforeLive: async () => {
        reconciliations += 1;
        if (reconciliations === 1) await new Promise<void>(() => {});
      },
      signal: controller.signal,
    })) {
      recovered.push(event);
      controller.abort();
    }
    expect(sequences(recovered)).toEqual([1]);
    expect(recoveredTransport.openedAfter).toEqual([0, 0]);
  });
  test("a failed reconciliation closes its connection before the stream reconnects", async () => {
    const cancelled: number[] = [];
    let opens = 0;
    let reconciliations = 0;
    const working = scriptedTransport([{ events: [makeEvent(1)] }]);
    for await (const event of streamSessionEvents(
      {
        ...working,
        openStream: async (after, signal) => {
          const attempt = ++opens;
          if (attempt === 2) return await working.openStream(after, signal);
          return new ReadableStream<Uint8Array>({ cancel: () => void cancelled.push(attempt) });
        },
      },
      {
        ...FAST,
        beforeLive: () => {
          reconciliations += 1;
          if (reconciliations === 1) throw new TypeError("fetch failed");
        },
      },
    )) {
      expect(event.sequence).toBe(1);
      break;
    }
    expect(opens).toBe(2);
    expect(cancelled).toEqual([1]);
  });
  test("a reconciliation that always fails uses up the reconnect attempts", async () => {
    const transport = scriptedTransport(Array.from({ length: 8 }, () => ({ events: [] })));
    const states: string[] = [];
    let reconciliations = 0;
    const failure = await collect(
      streamSessionEvents(transport, {
        ...FAST,
        maxReconnectAttempts: 2,
        onStateChange: (state) => states.push(state),
        beforeLive: () => {
          reconciliations += 1;
          throw reconciliations > 6 ? new Error("retried forever") : new TypeError("fetch failed");
        },
      }),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OpenGeniStreamError);
    expect((failure as Error).message).toContain("gave up after 2 consecutive failed");
    expect(transport.openedAfter).toEqual([0, 0, 0]);
    expect(states).toEqual(["connecting", "reconnecting", "reconnecting"]);
  });
  test("a reconciliation that keeps failing waits longer before each reconnect", async () => {
    const transport = scriptedTransport(Array.from({ length: 4 }, () => ({ events: [] })));
    const reconciledAt: number[] = [];
    const failure = await collect(
      streamSessionEvents(transport, {
        reconnectDelayMs: 20,
        maxReconnectDelayMs: 80,
        reconnectJitterRatio: 0,
        maxReconnectAttempts: 3,
        beforeLive: () => {
          reconciledAt.push(performance.now());
          throw new TypeError("fetch failed");
        },
      }),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OpenGeniStreamError);
    expect(reconciledAt).toHaveLength(4);
    // Lower bounds only: a slow machine can lengthen a wait, never shorten it.
    expect(reconciledAt[2]! - reconciledAt[1]!).toBeGreaterThan(35);
    expect(reconciledAt[3]! - reconciledAt[2]!).toBeGreaterThan(70);
  });
  test("going live restores the full reconnect budget", async () => {
    // Every other connection fails to reconcile, each time after a live one.
    const transport = scriptedTransport(
      [1, 1, 2, 2, 3, 3].map((sequence) => ({ events: [makeEvent(sequence)] })),
    );
    const seen: number[] = [];
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      maxReconnectAttempts: 1,
      beforeLive: () => {
        if (transport.openedAfter.length % 2 === 1) throw new TypeError("fetch failed");
      },
    })) {
      seen.push(event.sequence);
      if (seen.length === 3) break;
    }
    expect(seen).toEqual([1, 2, 3]);
    expect(transport.openedAfter).toEqual([0, 0, 1, 1, 2, 2]);
  });
  test("reconnects when an established stream stops delivering heartbeat bytes", async () => {
    const controller = new AbortController();
    const transport = scriptedTransport([
      { events: [], hang: true },
      { events: [makeEvent(1)], hang: true },
    ]);
    const seen: SessionEvent[] = [];
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      reconnectJitterRatio: 0,
      heartbeatTimeoutMs: 3,
      signal: controller.signal,
    })) {
      seen.push(event);
      controller.abort();
    }
    expect(sequences(seen)).toEqual([1]);
    expect(transport.openedAfter).toEqual([0, 0]);
  });
  test("yields ordered events from a single connection and ends when reconnect is off", async () => {
    const transport = scriptedTransport([{ events: [makeEvent(1), makeEvent(2), makeEvent(3)] }]);
    const events = await collect(streamSessionEvents(transport, { reconnect: false }));
    expect(sequences(events)).toEqual([1, 2, 3]);
    expect(transport.openedAfter).toEqual([0]);
  });

  test("starts from the requested after cursor", async () => {
    const transport = scriptedTransport([{ events: [makeEvent(5), makeEvent(6)] }]);
    const events = await collect(streamSessionEvents(transport, { after: 4, reconnect: false }));
    expect(sequences(events)).toEqual([5, 6]);
    expect(transport.openedAfter).toEqual([4]);
  });

  test("reconnects after a server close and resumes from the last seen sequence", async () => {
    const controller = new AbortController();
    const transport = scriptedTransport([
      { events: [makeEvent(1), makeEvent(2)] },
      { events: [makeEvent(3), makeEvent(4)], hang: true },
    ]);
    const seen: SessionEvent[] = [];
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      signal: controller.signal,
    })) {
      seen.push(event);
      if (event.sequence === 4) {
        controller.abort();
      }
    }
    expect(sequences(seen)).toEqual([1, 2, 3, 4]);
    expect(transport.openedAfter).toEqual([0, 2]);
  });

  test("resumes after the full durable range covered by a compact SSE event", async () => {
    const controller = new AbortController();
    const compact = makeEvent(1, "agent.message.delta", {
      text: "one through one hundred",
      coalescedUntil: 100,
    });
    const transport = scriptedTransport([
      { events: [], raw: sseBlock(compact, 100) },
      { events: [makeEvent(101)], hang: true },
    ]);
    const seen: SessionEvent[] = [];
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      signal: controller.signal,
    })) {
      seen.push(event);
      if (event.sequence === 101) controller.abort();
    }

    expect(sequences(seen)).toEqual([1, 101]);
    expect(sessionEventStreamCoveredThrough(seen[0]!)).toBe(100);
    expect(transport.openedAfter).toEqual([0, 100]);
    expect(transport.listCalls).toEqual([]);
  });

  test("ignores producer-controlled coalescedUntil when the SSE id is raw", async () => {
    const retained = makeEvent(10, "turn.completed", { coalescedUntil: 1000 });
    const events = await collect(
      streamSessionEvents(scriptedTransport([{ events: [retained, makeEvent(11)] }]), {
        after: 9,
        reconnect: false,
      }),
    );

    expect(sequences(events)).toEqual([10, 11]);
  });

  test("suppresses duplicates when the server replays already-seen events", async () => {
    const controller = new AbortController();
    const transport = scriptedTransport([
      { events: [makeEvent(1), makeEvent(2)] },
      // Misbehaving server ignores `after` and replays from the start.
      { events: [makeEvent(1), makeEvent(2), makeEvent(3)], hang: true },
    ]);
    const seen: SessionEvent[] = [];
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      signal: controller.signal,
    })) {
      seen.push(event);
      if (event.sequence === 3) {
        controller.abort();
      }
    }
    expect(sequences(seen)).toEqual([1, 2, 3]);
  });

  test("backfills a gap inside one connection from the replay endpoint", async () => {
    const replayStore = [makeEvent(1), makeEvent(2), makeEvent(3), makeEvent(4), makeEvent(5)];
    const transport = scriptedTransport(
      [
        { events: [makeEvent(1), makeEvent(5)] }, // live stream skipped 2..4
      ],
      replayStore,
    );
    const events = await collect(streamSessionEvents(transport, { reconnect: false }));
    expect(sequences(events)).toEqual([1, 2, 3, 4, 5]);
    expect(transport.listCalls).toEqual([{ after: 1, limit: 3 }]);
  });

  test("fails loudly when the replay endpoint skips over a missing sequence", async () => {
    // The replay endpoint has 4 and 5 but not 2 and 3: skipping ahead would
    // silently violate the gap-free guarantee, so the stream must error.
    const transport = scriptedTransport(
      [{ events: [makeEvent(1), makeEvent(5)] }],
      [makeEvent(1), makeEvent(4), makeEvent(5)],
    );
    const iterator = streamSessionEvents(transport, { reconnect: false });
    await expect(collect(iterator)).rejects.toBeInstanceOf(OpenGeniStreamError);
  });

  test("fails loudly when a gap cannot be backfilled", async () => {
    const transport = scriptedTransport(
      [{ events: [makeEvent(1), makeEvent(5)] }],
      [] /* replay store is empty: the gap is unrecoverable */,
    );
    const iterator = streamSessionEvents(transport, { reconnect: false });
    await expect(collect(iterator)).rejects.toBeInstanceOf(OpenGeniStreamError);
  });

  test("retries transient connection errors and recovers", async () => {
    const controller = new AbortController();
    const transport = scriptedTransport([
      { events: [makeEvent(1)] },
      { error: new OpenGeniApiError(503, "upstream restarting") },
      { error: new TypeError("fetch failed") },
      { events: [makeEvent(2)], hang: true },
    ]);
    const seen: SessionEvent[] = [];
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      signal: controller.signal,
    })) {
      seen.push(event);
      if (event.sequence === 2) {
        controller.abort();
      }
    }
    expect(sequences(seen)).toEqual([1, 2]);
    expect(transport.openedAfter).toEqual([0, 1, 1, 1]);
  });

  test("throws immediately on non-retryable errors", async () => {
    const transport = scriptedTransport([{ error: new OpenGeniApiError(401, "bad key") }]);
    const iterator = streamSessionEvents(transport, FAST);
    await expect(collect(iterator)).rejects.toMatchObject({ status: 401 });
  });

  test("gives up after maxReconnectAttempts consecutive failures", async () => {
    const transport = scriptedTransport([
      { error: new OpenGeniApiError(503, "down") },
      { error: new OpenGeniApiError(503, "down") },
      { error: new OpenGeniApiError(503, "down") },
    ]);
    const iterator = streamSessionEvents(transport, { ...FAST, maxReconnectAttempts: 2 });
    await expect(collect(iterator)).rejects.toBeInstanceOf(OpenGeniStreamError);
    expect(transport.openedAfter).toEqual([0, 0, 0]);
  });

  test("a successful connection resets the failure budget", async () => {
    const controller = new AbortController();
    const transport = scriptedTransport([
      { error: new OpenGeniApiError(503, "down") },
      { events: [makeEvent(1)] },
      { error: new OpenGeniApiError(503, "down") },
      { events: [makeEvent(2)], hang: true },
    ]);
    const seen: SessionEvent[] = [];
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      maxReconnectAttempts: 1,
      signal: controller.signal,
    })) {
      seen.push(event);
      if (event.sequence === 2) {
        controller.abort();
      }
    }
    expect(sequences(seen)).toEqual([1, 2]);
  });

  test("ends gracefully when aborted mid-connection", async () => {
    const controller = new AbortController();
    const transport = scriptedTransport([{ events: [makeEvent(1)], hang: true }]);
    const seen: SessionEvent[] = [];
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      signal: controller.signal,
    })) {
      seen.push(event);
      controller.abort();
    }
    expect(sequences(seen)).toEqual([1]);
  });

  test("stops yielding already-buffered events once aborted", async () => {
    const controller = new AbortController();
    // All three events arrive in one chunk, so 2 and 3 are buffered locally
    // when the consumer aborts after seeing 1.
    const transport = scriptedTransport([{ events: [makeEvent(1), makeEvent(2), makeEvent(3)] }]);
    const seen: SessionEvent[] = [];
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      signal: controller.signal,
    })) {
      seen.push(event);
      controller.abort();
    }
    expect(sequences(seen)).toEqual([1]);
  });

  test("ends immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const transport = scriptedTransport([{ events: [makeEvent(1)] }]);
    const events = await collect(streamSessionEvents(transport, { signal: controller.signal }));
    expect(events).toEqual([]);
    expect(transport.openedAfter).toEqual([]);
  });

  test("ignores comments and non-event SSE payloads", async () => {
    const transport = scriptedTransport([
      { events: [makeEvent(1)], raw: ": connected\n\ndata: not-json\n\n" },
    ]);
    const events = await collect(streamSessionEvents(transport, { reconnect: false }));
    expect(sequences(events)).toEqual([1]);
  });

  test("reconnects immediately after a clean close that made progress", async () => {
    const controller = new AbortController();
    // A huge reconnect delay would stall the test if the productive clean
    // close were paced; immediate reconnect keeps it fast.
    const transport = scriptedTransport([
      { events: [makeEvent(1)] },
      { events: [makeEvent(2)], hang: true },
    ]);
    const seen: SessionEvent[] = [];
    const startedAt = Date.now();
    for await (const event of streamSessionEvents(transport, {
      reconnectDelayMs: 120_000,
      maxReconnectDelayMs: 120_000,
      signal: controller.signal,
    })) {
      seen.push(event);
      if (event.sequence === 2) {
        controller.abort();
      }
    }
    expect(sequences(seen)).toEqual([1, 2]);
    expect(Date.now() - startedAt).toBeLessThan(60_000);
  });

  test("paces reconnects when clean closes deliver nothing", async () => {
    const controller = new AbortController();
    const transport = scriptedTransport([
      { events: [] }, // empty clean close: must sleep before reconnecting
      { events: [makeEvent(1)], hang: true },
    ]);
    const seen: SessionEvent[] = [];
    const startedAt = Date.now();
    for await (const event of streamSessionEvents(transport, {
      reconnectDelayMs: 100,
      reconnectJitterRatio: 0,
      signal: controller.signal,
    })) {
      seen.push(event);
      controller.abort();
    }
    expect(sequences(seen)).toEqual([1]);
    // The empty close must have been paced by ~reconnectDelayMs.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(90);
  });

  test("reports reconnecting (not connecting) after a clean close", async () => {
    const controller = new AbortController();
    const states: StreamConnectionState[] = [];
    const transport = scriptedTransport([
      { events: [makeEvent(1)] },
      { events: [makeEvent(2)], hang: true },
    ]);
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      signal: controller.signal,
      onStateChange: (state) => states.push(state),
    })) {
      if (event.sequence === 2) {
        controller.abort();
      }
    }
    expect(states).toEqual(["connecting", "live", "reconnecting", "live"]);
  });

  test("reports connection state transitions", async () => {
    const controller = new AbortController();
    const states: StreamConnectionState[] = [];
    const transport = scriptedTransport([
      { error: new OpenGeniApiError(503, "down") },
      { events: [makeEvent(1)], hang: true },
    ]);
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      signal: controller.signal,
      onStateChange: (state) => states.push(state),
    })) {
      if (event.sequence === 1) {
        controller.abort();
      }
    }
    expect(states).toEqual(["connecting", "reconnecting", "live"]);
  });

  test("reports each retried failure so a host can name the cause, and a throwing observer never stops it", async () => {
    const controller = new AbortController();
    const parked = new OpenGeniApiError(503, JSON.stringify({ error: "maintenance" }));
    const down = new OpenGeniApiError(502, "down");
    const seenErrors: unknown[] = [];
    const transport = scriptedTransport([
      { error: parked },
      { error: down },
      { events: [makeEvent(1)], hang: true },
    ]);
    for await (const event of streamSessionEvents(transport, {
      ...FAST,
      signal: controller.signal,
      onReconnectError: (error) => {
        seenErrors.push(error);
        throw new Error("observer failed");
      },
    })) {
      if (event.sequence === 1) {
        controller.abort();
      }
    }
    expect(seenErrors).toEqual([parked, down]);
  });

  describe("beforeReconnect", () => {
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => makeEvent(from + index));

    test("without it, a reconnect replays every missed event exactly once", async () => {
      const controller = new AbortController();
      // The second connection replays an overlap and a 2,000-event backlog.
      const transport = scriptedTransport([
        { events: range(1, 3) },
        { events: range(2, 2_003), hang: true },
      ]);
      const seen: SessionEvent[] = [];
      for await (const event of streamSessionEvents(transport, {
        ...FAST,
        signal: controller.signal,
      })) {
        seen.push(event);
        if (event.sequence === 2_003) controller.abort();
      }
      expect(sequences(seen)).toEqual(sequences(range(1, 2_003)));
      expect(transport.openedAfter).toEqual([0, 3]);
    });

    test("never runs before the first connection and may move a reconnect forward", async () => {
      const controller = new AbortController();
      const transport = scriptedTransport([
        { events: range(1, 3) },
        // A server would replay from the requested cursor; anything at or
        // below it is suppressed even if it arrives.
        { events: range(2_000, 2_003), hang: true },
      ]);
      const asked: number[] = [];
      const seen: SessionEvent[] = [];
      for await (const event of streamSessionEvents(transport, {
        ...FAST,
        signal: controller.signal,
        beforeReconnect: async (cursor) => {
          asked.push(cursor);
          return 2_001;
        },
      })) {
        seen.push(event);
        if (event.sequence === 2_003) controller.abort();
      }
      expect(asked).toEqual([3]);
      expect(transport.openedAfter).toEqual([0, 2_001]);
      expect(sequences(seen)).toEqual([1, 2, 3, 2_002, 2_003]);
    });

    test("resolving nothing or an older sequence replays exactly once from the cursor", async () => {
      for (const answer of [undefined, 1, Number.NaN]) {
        const controller = new AbortController();
        const transport = scriptedTransport([
          { events: range(1, 3) },
          { events: range(2, 6), hang: true },
        ]);
        const seen: SessionEvent[] = [];
        for await (const event of streamSessionEvents(transport, {
          ...FAST,
          signal: controller.signal,
          beforeReconnect: () => answer,
        })) {
          seen.push(event);
          if (event.sequence === 6) controller.abort();
        }
        expect(sequences(seen)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(transport.openedAfter).toEqual([0, 3]);
      }
    });

    test("runs before a retry after the first connection failed", async () => {
      const controller = new AbortController();
      const transport = scriptedTransport([
        { error: new TypeError("fetch failed") },
        { events: range(41, 42), hang: true },
      ]);
      const asked: number[] = [];
      const seen: SessionEvent[] = [];
      for await (const event of streamSessionEvents(transport, {
        ...FAST,
        signal: controller.signal,
        beforeReconnect: (cursor) => {
          asked.push(cursor);
          return 40;
        },
      })) {
        seen.push(event);
        if (event.sequence === 42) controller.abort();
      }
      expect(asked).toEqual([0]);
      expect(transport.openedAfter).toEqual([0, 40]);
      expect(sequences(seen)).toEqual([41, 42]);
    });

    test("a retryable rejection backs off and asks again; others end the stream", async () => {
      const controller = new AbortController();
      const transport = scriptedTransport([
        { events: range(1, 2) },
        { events: range(3, 4), hang: true },
      ]);
      const states: StreamConnectionState[] = [];
      let calls = 0;
      const seen: SessionEvent[] = [];
      for await (const event of streamSessionEvents(transport, {
        ...FAST,
        signal: controller.signal,
        onStateChange: (state) => states.push(state),
        beforeReconnect: () => {
          calls += 1;
          if (calls === 1) throw new TypeError("head read failed");
        },
      })) {
        seen.push(event);
        if (event.sequence === 4) controller.abort();
      }
      expect(calls).toBe(2);
      // The failed check opened nothing.
      expect(transport.openedAfter).toEqual([0, 2]);
      expect(sequences(seen)).toEqual([1, 2, 3, 4]);
      expect(states).toEqual(["connecting", "live", "reconnecting", "reconnecting", "live"]);

      const fatal = scriptedTransport([{ events: range(1, 2) }]);
      const iterator = streamSessionEvents(fatal, {
        ...FAST,
        beforeReconnect: () => {
          throw new OpenGeniApiError(404, "session gone");
        },
      });
      await expect(collect(iterator)).rejects.toMatchObject({ status: 404 });
      expect(fatal.openedAfter).toEqual([0]);
    });

    test("an abort while it runs ends the stream without reconnecting", async () => {
      const controller = new AbortController();
      const transport = scriptedTransport([{ events: range(1, 2) }, { events: range(3, 4) }]);
      const seen: SessionEvent[] = [];
      for await (const event of streamSessionEvents(transport, {
        ...FAST,
        signal: controller.signal,
        beforeReconnect: () => {
          controller.abort();
          return 10;
        },
      })) {
        seen.push(event);
      }
      expect(sequences(seen)).toEqual([1, 2]);
      expect(transport.openedAfter).toEqual([0]);
    });

    test("an abort ends the stream without waiting for a hook that never settles", async () => {
      const controller = new AbortController();
      const transport = scriptedTransport([{ events: range(1, 2) }, { events: range(3, 4) }]);
      let markAsked = () => {};
      const asked = new Promise<void>((resolve) => {
        markAsked = resolve;
      });
      const seen: SessionEvent[] = [];
      const reading = (async () => {
        for await (const event of streamSessionEvents(transport, {
          ...FAST,
          signal: controller.signal,
          beforeReconnect: () => {
            markAsked();
            return new Promise<never>(() => {});
          },
        })) {
          seen.push(event);
        }
      })();
      await asked;
      controller.abort();
      await reading;
      expect(sequences(seen)).toEqual([1, 2]);
      expect(transport.openedAfter).toEqual([0]);
    });
  });
});
