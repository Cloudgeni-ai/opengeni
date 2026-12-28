// Resiliency regression guards for the production-down NATS bug: an in-cluster
// broker pod restart used to take the whole control plane down permanently
// because the client connected with no reconnect policy (nats.js's weak default
// gives up after ~10 attempts / ~20s and goes CONNECTION_CLOSED forever).
//
// These tests assert the fix WITHOUT a real broker:
//  1. EVERY long-lived connection (`createNatsEventBus` + the auth-callout
//     `createResponderConnection`) connects with the shared infinite-reconnect
//     options.
//  2. `appendAndPublishEvents` never lets a failed/throwing publish kill the
//     in-flight turn — the events are already durable in the DB.
//
// The fakes are injected per call. This deliberately avoids Bun's process-global
// `mock.module`, so the combined `bun test` process cannot contaminate unrelated
// event or database tests.

import { describe, expect, test } from "bun:test";
import type { AppendEventInput } from "@opengeni/db";
import {
  appendAndPublishEvents,
  createNatsEventBus,
  createResponderConnection,
  NATS_RECOVERIES_METRIC,
  NATS_RECOVERY_CAUSES,
  NATS_SUBSCRIPTION_MESSAGE_DROP_REASONS,
  NATS_SUBSCRIPTION_MESSAGES_DROPPED_METRIC,
  NATS_SUBSCRIPTION_TERMINATIONS_METRIC,
  natsClusterServersGauge,
  natsRecoveryCounter,
  natsResubscribeDelayMs,
  natsSubscriptionMessageDropCounter,
  natsSubscriptionTerminationCounter,
  publishDurableSessionEvents,
  requireSessionEventDurableFanoutCapability,
  SESSION_EVENT_DURABLE_FANOUT_CAPABILITY_VERSION,
} from "../src/index";

const SENTINEL_URL = "nats://test-sentinel:4222";
const SENTINEL_WS = "00000000-0000-4000-8000-0000000000ff";

const captured: Array<{ servers?: unknown } & Record<string, unknown>> = [];

test("control connections preserve wire capability headers without changing reply bytes", async () => {
  const data = new Uint8Array([1, 2, 3]);
  const headers = { get: (name: string) => (name === "Opengeni-Control-Replay" ? "1" : "") };
  const connection = {
    ...(fakeNatsConnection() as Record<string, unknown>),
    request: async () => ({ data, headers }),
  };
  const bus = await createNatsEventBus(SENTINEL_URL, undefined, {
    connect: (async () => connection) as never,
  });
  try {
    const control = bus.getRequestConnection();
    expect(control.supportsHeaders).toBe(true);
    const reply = await control.request("synthetic.rpc", new Uint8Array(), { timeout: 100 });
    expect(reply.data).toBe(data);
    expect(reply.headers?.get("Opengeni-Control-Replay")).toBe("1");
  } finally {
    await bus.close();
  }
});

function fakeNatsConnection(): unknown {
  const emptyAsyncIterable = () => (async function* () {})();
  return {
    status: () => emptyAsyncIterable(),
    subscribe: () => Object.assign(emptyAsyncIterable(), { unsubscribe() {} }),
    publish() {},
    async flush() {},
    async drain() {},
    async request() {
      return { data: new Uint8Array() };
    },
    isClosed: () => false,
    isDraining: () => false,
  };
}

type FakeStatus = { type: string; data: unknown };

function controllableStatusFeed(): {
  iterable: AsyncIterable<FakeStatus>;
  push: (type: string, data?: unknown) => void;
  close: () => void;
} {
  const queued: FakeStatus[] = [];
  const waiters: Array<(result: IteratorResult<FakeStatus, undefined>) => void> = [];
  let closed = false;
  return {
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            const queuedStatus = queued.shift();
            if (queuedStatus) return { done: false, value: queuedStatus } as const;
            if (closed) return { done: true, value: undefined } as const;
            return await new Promise<IteratorResult<FakeStatus, undefined>>((resolve) =>
              waiters.push(resolve),
            );
          },
        };
      },
    },
    push: (type, data = type) => {
      const status = { type, data };
      const waiter = waiters.shift();
      if (waiter) waiter({ done: false, value: status });
      else queued.push(status);
    },
    close: () => {
      closed = true;
      for (const waiter of waiters.splice(0)) {
        waiter({ done: true, value: undefined });
      }
    },
  };
}

const fakeConnect = async (opts: Record<string, unknown>) => {
  captured.push(opts);
  return fakeNatsConnection() as never;
};

let sentinelAppendCalls = 0;
const fakeAppendSessionEvents = async (
  _db: unknown,
  workspaceId: string,
  sessionId: string,
  events: AppendEventInput[],
) => {
  if (workspaceId !== SENTINEL_WS) {
    throw new Error(`unexpected workspace in sentinel append: ${workspaceId}`);
  }
  sentinelAppendCalls += 1;
  return events.map((event, index) => ({
    id: `00000000-0000-4000-8000-00000000000${index}`,
    workspaceId,
    sessionId,
    sequence: index + 1,
    type: event.type,
    payload: event.payload ?? {},
    occurredAt: "2026-06-27T00:00:00.000Z",
    clientEventId: event.clientEventId ?? null,
    turnId: event.turnId ?? null,
  }));
};

function expectInfiniteReconnect(opts: Record<string, unknown>): void {
  expect(opts.reconnect).toBe(true);
  expect(opts.maxReconnectAttempts).toBe(-1); // infinite — never give up
  expect(opts.reconnectTimeWait).toBe(2_000);
  expect(opts.reconnectJitter).toBe(1_000);
  expect(opts.reconnectJitterTLS).toBe(1_000);
  expect(opts.waitOnFirstConnect).toBe(true);
  // A broker/auth-callout restart briefly rejects auth; nats.js must keep retrying.
  expect(opts.ignoreAuthErrorAbort).toBe(true);
  expect(typeof opts.pingInterval).toBe("number");
}

describe("long-lived NATS connections survive an indefinite broker outage", () => {
  test("createNatsEventBus connects with infinite reconnect + preserved auth", async () => {
    captured.length = 0;
    await createNatsEventBus(
      SENTINEL_URL,
      { user: "ctrl", pass: "secret" },
      { connect: fakeConnect },
    );
    expect(captured).toHaveLength(1);
    const opts = captured[0]!;
    expect(opts.servers).toBe(SENTINEL_URL);
    expect(opts.user).toBe("ctrl");
    expect(opts.pass).toBe("secret");
    expectInfiniteReconnect(opts);
  });

  test("createResponderConnection (auth-callout) connects with infinite reconnect", async () => {
    captured.length = 0;
    await createResponderConnection(
      SENTINEL_URL,
      { kind: "token", token: "callout-token" },
      "$SYS.REQ.USER.AUTH",
      () => new Uint8Array(),
      { name: "opengeni-auth-callout", connect: fakeConnect },
    );
    expect(captured).toHaveLength(1);
    const opts = captured[0]!;
    expect(opts.servers).toBe(SENTINEL_URL);
    expect(opts.token).toBe("callout-token");
    expect(opts.name).toBe("opengeni-auth-callout");
    expectInfiniteReconnect(opts);
  });

  test("event-bus subscribers observe each successful transport reconnect once", async () => {
    const statuses = controllableStatusFeed();
    const bus = await createNatsEventBus("nats://reconnect-observer.test:4222", undefined, {
      connect: async () =>
        ({
          ...fakeNatsConnection(),
          status: () => statuses.iterable,
          async drain() {
            statuses.close();
          },
        }) as never,
    });
    const observed: number[] = [];
    let streamRecoveries = 0;
    const stopStream = bus.getOpStreamConnection!().subscribeReconnect!(() => streamRecoveries++);
    const capability = requireSessionEventDurableFanoutCapability(bus);
    expect(capability.version).toBe(SESSION_EVENT_DURABLE_FANOUT_CAPABILITY_VERSION);
    const unsubscribe = capability.subscribeRecovery((generation) => observed.push(generation));

    statuses.push("disconnect");
    await Bun.sleep(0);
    expect(observed).toEqual([]);
    expect(streamRecoveries).toBe(0);

    statuses.push("reconnect");
    statuses.push("reconnect");
    await waitFor(() => observed.length === 2);
    expect(observed).toEqual([1, 2]);
    expect(streamRecoveries).toBe(2);

    unsubscribe();
    stopStream();
    statuses.push("reconnect");
    await Bun.sleep(0);
    expect(observed).toEqual([1, 2]);
    expect(streamRecoveries).toBe(2);
    await bus.close();
  });

  test("legacy publish-only embedding buses fail the explicit recovery contract", () => {
    expect(() =>
      requireSessionEventDurableFanoutCapability({ publish: async () => undefined }),
    ).toThrow("sessionEventDurableFanout v1");
  });
});

// A clustered NATS server drops the messages of a broken route to a peer
// without disconnecting any client, so the reconnect signal alone would let a
// subscriber on one server silently miss events published on another. The
// server does announce each route change to its clients (an async INFO with a
// new connect_urls list, which nats.js reports as an `update` status); the bus
// compares the lists itself and sends the same recovery signal a reconnect does.
describe("a cluster route change recovers like a reconnect", () => {
  const BOTH = ["10.0.0.1:4222", "10.0.0.2:4222"];
  async function routeBus(
    initial: { cluster?: string; connect_urls?: string[] } = {
      cluster: "opengeni",
      connect_urls: BOTH,
    },
    overrides: { settleMs?: number; partitionMs?: number; clusterSize?: number } = {},
  ) {
    const info: { cluster?: string; connect_urls?: string[] } = { ...initial };
    const statuses = controllableStatusFeed();
    const warnings: Array<{ message: string; attributes: Record<string, unknown> }> = [];
    const debugs: string[] = [];
    const causes: string[] = [];
    const partitionTimes: number[] = [];
    const clusterServers: number[] = [];
    const publications: Array<{ subject: string; reply?: string }> = [];
    const subscriptions = new Map<string, { callback?: (error: unknown, msg: unknown) => void }>();
    let draining = false;
    const bus = await createNatsEventBus("nats://route-change.test:4222", undefined, {
      routeRecoverySettleMs: overrides.settleMs ?? 20,
      partitionRecoveryMs: overrides.partitionMs ?? 60_000,
      ...(overrides.clusterSize ? { clusterSize: overrides.clusterSize } : {}),
      random: () => 0,
      onRecovery: ({ cause }) => {
        causes.push(cause);
        if (cause === "partition") partitionTimes.push(performance.now());
      },
      onClusterServers: (servers) => clusterServers.push(servers),
      logger: {
        debug: (message: string) => debugs.push(message),
        warn: (message: string, attributes?: Record<string, unknown>) =>
          warnings.push({ message, attributes: attributes ?? {} }),
      } as never,
      connect: async () =>
        ({
          ...(fakeNatsConnection() as Record<string, unknown>),
          info,
          status: () => statuses.iterable,
          subscribe: (subject: string, opts: { callback?: () => void } = {}) => {
            subscriptions.set(subject, opts);
            return {
              closed: new Promise<void>(() => {}),
              unsubscribe: () => subscriptions.delete(subject),
            };
          },
          publish: (subject: string, _data: Uint8Array, opts: { reply?: string } = {}) => {
            publications.push({ subject, ...(opts.reply ? { reply: opts.reply } : {}) });
          },
          isDraining: () => draining,
          async drain() {
            draining = true;
            statuses.close();
          },
        }) as never,
    });
    const observed: number[] = [];
    let streamRecoveries = 0;
    requireSessionEventDurableFanoutCapability(bus).subscribeRecovery((generation) =>
      observed.push(generation),
    );
    bus.getOpStreamConnection!().subscribeReconnect!(() => streamRecoveries++);
    // The server's new INFO, as nats.js applies it before reporting `update`.
    // nats.js's own added/deleted are ignored: they never name this client's
    // current or configured server.
    const advertise = async (urls: string[]) => {
      info.connect_urls = urls;
      statuses.push("update", { added: [], deleted: [] });
      await Bun.sleep(1);
    };
    return {
      bus,
      info,
      statuses,
      advertise,
      warnings,
      debugs,
      causes,
      partitionTimes,
      clusterServers,
      observed,
      publications,
      subscriptions,
      streamRecoveries: () => streamRecoveries,
    };
  }
  const routeWarning = "NATS cluster routes changed; catching up from durable state";

  test("a lost or regained route signals one recovery to SSE and op-stream subscribers", async () => {
    const fixture = await routeBus();
    await fixture.advertise(["10.0.0.1:4222"]);
    await waitFor(() => fixture.observed.length === 1);
    expect(fixture.streamRecoveries()).toBe(1);
    expect(fixture.causes).toEqual(["route_change"]);
    expect(fixture.warnings.map((warning) => warning.message)).toContain(routeWarning);

    await fixture.advertise(BOTH);
    await waitFor(() => fixture.observed.length === 2);
    expect(fixture.observed).toEqual([1, 2]);
    expect(fixture.streamRecoveries()).toBe(2);

    // A reconnect shares the same generation sequence; in a cluster a settled,
    // uncounted catch-up follows it.
    fixture.statuses.push("disconnect");
    fixture.statuses.push("reconnect");
    await waitFor(() => fixture.observed.length === 4);
    expect(fixture.observed).toEqual([1, 2, 3, 4]);
    expect(fixture.causes).toEqual(["route_change", "route_change", "reconnect"]);
    await fixture.bus.close();
  });

  test("the change is found from the advertised list, whatever nats.js reports", async () => {
    // A client configured with one server's own address: nats.js reports an
    // empty added/deleted when that server's route goes, but the list shrinks.
    const fixture = await routeBus();
    fixture.info.connect_urls = ["10.0.0.2:4222"];
    fixture.statuses.push("update", { added: [], deleted: [] });
    await waitFor(() => fixture.observed.length === 1);
    expect(fixture.causes).toEqual(["route_change"]);
    await fixture.bus.close();
  });

  test("an INFO without a server change signals nothing", async () => {
    const fixture = await routeBus();
    await fixture.advertise([...BOTH].reverse());
    fixture.statuses.push("update", { added: ["10.0.0.9:4222"], deleted: [] });
    await Bun.sleep(60);
    expect(fixture.observed).toEqual([]);
    expect(fixture.causes).toEqual([]);
    await fixture.bus.close();
  });

  test("a flapping route coalesces into one recovery per settle window", async () => {
    const fixture = await routeBus(undefined, { settleMs: 40 });
    for (let flap = 0; flap < 3; flap += 1) {
      await fixture.advertise(["10.0.0.1:4222"]);
      await fixture.advertise(BOTH);
    }
    // The window's signal, then one more a (doubled) settle after the changes
    // inside it.
    await waitFor(() => fixture.observed.length === 2);
    await Bun.sleep(150);
    expect(fixture.observed).toEqual([1, 2]);
    // Both windows held real route changes, so both count.
    expect(fixture.causes).toEqual(["route_change", "route_change"]);
    await fixture.bus.close();
  });

  test("the last route change is always followed by a full settle", async () => {
    const fixture = await routeBus();
    const signalledAt: number[] = [];
    requireSessionEventDurableFanoutCapability(fixture.bus).subscribeRecovery(() =>
      signalledAt.push(performance.now()),
    );
    await fixture.advertise(["10.0.0.1:4222"]);
    // The route comes back just before the first window (20 ms) closes.
    await Bun.sleep(12);
    await fixture.advertise(BOTH);
    const restoredAt = performance.now();
    await waitFor(() => signalledAt.length === 2);
    await Bun.sleep(100);
    expect(signalledAt).toHaveLength(2);
    expect(signalledAt[1]! - restoredAt).toBeGreaterThanOrEqual(19);
    expect(fixture.causes).toEqual(["route_change", "route_change"]);
    await fixture.bus.close();
  });

  test("a route that keeps flapping backs off", async () => {
    const fixture = await routeBus(undefined, { settleMs: 10 });
    const stopAt = performance.now() + 200;
    while (performance.now() < stopAt) {
      await fixture.advertise(["10.0.0.1:4222"]);
      await fixture.advertise(BOTH);
    }
    // Without backoff, a 10 ms settle would signal about 20 times.
    expect(fixture.observed.length).toBeGreaterThanOrEqual(2);
    expect(fixture.observed.length).toBeLessThanOrEqual(6);
    await fixture.bus.close();
  });

  test("a reconnect in a cluster catches up at once and again once settled", async () => {
    const fixture = await routeBus();
    fixture.statuses.push("disconnect");
    // The new server's INFO drops the old server before the reconnect status.
    await fixture.advertise(["10.0.0.2:4222"]);
    fixture.statuses.push("reconnect");
    await waitFor(() => fixture.observed.length === 1);
    expect(fixture.streamRecoveries()).toBe(1);
    await waitFor(() => fixture.observed.length === 2);
    await Bun.sleep(60);
    expect(fixture.observed).toEqual([1, 2]);
    // One reconnect, counted once, and no route-change warning for it.
    expect(fixture.causes).toEqual(["reconnect"]);
    expect(fixture.warnings.map((warning) => warning.message)).not.toContain(routeWarning);
    await fixture.bus.close();

    // A single server gets the immediate catch-up only.
    const standalone = await routeBus({});
    standalone.statuses.push("disconnect");
    standalone.statuses.push("reconnect");
    await waitFor(() => standalone.observed.length === 1);
    await Bun.sleep(60);
    expect(standalone.observed).toEqual([1]);
    await standalone.bus.close();
  });

  test("a route change pending at a reconnect keeps its count on the follow-up", async () => {
    const fixture = await routeBus();
    await fixture.advertise(["10.0.0.1:4222"]);
    fixture.statuses.push("disconnect");
    fixture.statuses.push("reconnect");
    await waitFor(() => fixture.observed.length === 2);
    await Bun.sleep(60);
    expect(fixture.observed).toEqual([1, 2]);
    expect(fixture.causes).toEqual(["reconnect", "route_change"]);
    await fixture.bus.close();
  });

  test("missing peers catch up periodically until they return, and are gauged", async () => {
    const fixture = await routeBus(
      { cluster: "opengeni", connect_urls: ["10.0.0.1:4222", "10.0.0.2:4222", "10.0.0.3:4222"] },
      { partitionMs: 15 },
    );
    expect(fixture.clusterServers).toEqual([3]);
    await fixture.advertise(["10.0.0.1:4222", "10.0.0.2:4222"]);
    await waitFor(() => fixture.causes.filter((cause) => cause === "partition").length >= 5);
    expect(fixture.causes).toContain("route_change");
    expect(fixture.clusterServers).toEqual([3, 2]);
    // A drain misses a server for a while: logged quietly at first, and as a
    // warning only once the shortfall outlasts a few catch-ups.
    expect(
      fixture.debugs.filter((message) => message.includes("missing routes to peers")),
    ).toHaveLength(1);
    expect(
      fixture.warnings.filter((warning) => warning.message.includes("still missing routes")),
    ).toHaveLength(1);

    await fixture.advertise(["10.0.0.1:4222", "10.0.0.2:4222", "10.0.0.3:4222"]);
    await Bun.sleep(5);
    const partitions = fixture.causes.filter((cause) => cause === "partition").length;
    await Bun.sleep(100);
    expect(fixture.causes.filter((cause) => cause === "partition")).toHaveLength(partitions);
    expect(fixture.clusterServers.at(-1)).toBe(3);
    await fixture.bus.close();

    // A single server is gauged as one and never polls.
    const standalone = await routeBus({}, { partitionMs: 15 });
    expect(standalone.clusterServers).toEqual([1]);
    await Bun.sleep(60);
    expect(standalone.causes).toEqual([]);
    await standalone.bus.close();
  });

  test("servers missing long enough are taken as removed, and the catch-ups stop", async () => {
    const fixture = await routeBus(
      { cluster: "opengeni", connect_urls: ["10.0.0.1:4222", "10.0.0.2:4222", "10.0.0.3:4222"] },
      { partitionMs: 1 },
    );
    const partitions = () => fixture.causes.filter((cause) => cause === "partition").length;
    await fixture.advertise(["10.0.0.1:4222", "10.0.0.2:4222"]);
    await waitFor(() => partitions() >= 40, 2_000);
    await Bun.sleep(60);
    expect(partitions()).toBe(40);
    expect(
      fixture.warnings.filter((warning) => warning.message.includes("taken as removed")),
    ).toHaveLength(1);
    // Losing another server later starts a fresh watch against the new size.
    await fixture.advertise(["10.0.0.1:4222"]);
    await waitFor(() => partitions() > 40);
    await fixture.bus.close();
  });

  test("a most-seen count above the configured size is given up after 40", async () => {
    const FOUR = ["10.0.0.1:4222", "10.0.0.2:4222", "10.0.0.3:4222", "10.0.0.4:4222"];
    const removed = (fixture: { warnings: Array<{ message: string }> }) =>
      fixture.warnings.filter((warning) => warning.message.includes("taken as removed"));
    const partitions = (fixture: { causes: string[] }) =>
      fixture.causes.filter((cause) => cause === "partition").length;
    // Four seen, three configured and three left: after 40 the fourth is
    // taken as removed and the catch-ups stop.
    const scaledDown = await routeBus(
      { cluster: "opengeni", connect_urls: FOUR },
      { partitionMs: 1, clusterSize: 3 },
    );
    await scaledDown.advertise(FOUR.slice(0, 3));
    await waitFor(() => partitions(scaledDown) >= 40, 3_000);
    await Bun.sleep(60);
    expect(partitions(scaledDown)).toBe(40);
    expect(removed(scaledDown)).toHaveLength(1);
    await scaledDown.bus.close();

    // Two left, below the configured three: the catch-ups go on, and nothing
    // is taken as removed.
    const short = await routeBus(
      { cluster: "opengeni", connect_urls: FOUR },
      { partitionMs: 1, clusterSize: 3 },
    );
    await short.advertise(FOUR.slice(0, 2));
    await waitFor(() => partitions(short) > 41, 3_000);
    expect(removed(short)).toHaveLength(0);
    await short.bus.close();
  });

  test("closing the bus cancels pending route and partition recoveries", async () => {
    const fixture = await routeBus(undefined, { partitionMs: 15 });
    await fixture.advertise(["10.0.0.1:4222"]);
    await fixture.bus.close();
    await Bun.sleep(80);
    expect(fixture.observed).toEqual([]);
    expect(fixture.causes).toEqual([]);
  });

  test("a configured cluster size catches up from the start and never gives up", async () => {
    const THREE = ["10.0.0.1:4222", "10.0.0.2:4222", "10.0.0.3:4222"];
    const partitions = (fixture: { causes: string[] }) =>
      fixture.causes.filter((cause) => cause === "partition").length;
    // A process that starts while one route never formed.
    const fresh = await routeBus(
      { cluster: "opengeni", connect_urls: ["10.0.0.1:4222", "10.0.0.2:4222"] },
      { partitionMs: 10, clusterSize: 3 },
    );
    await waitFor(() => partitions(fresh) >= 2);
    await fresh.advertise(THREE);
    await Bun.sleep(5);
    const settled = partitions(fresh);
    await Bun.sleep(60);
    expect(partitions(fresh)).toBe(settled);
    await fresh.bus.close();

    // A configured size is never taken as stale: catch-ups go on past 40.
    const lasting = await routeBus(
      { cluster: "opengeni", connect_urls: ["10.0.0.1:4222", "10.0.0.2:4222"] },
      { partitionMs: 1, clusterSize: 3 },
    );
    await waitFor(() => partitions(lasting) > 41, 3_000);
    expect(lasting.warnings.some((warning) => warning.message.includes("taken as removed"))).toBe(
      false,
    );
    await lasting.bus.close();

    // Servers advertising two addresses each: the most seen still counts, so
    // a configured size can't hide a lost server.
    const doubled = await routeBus(
      {
        cluster: "opengeni",
        connect_urls: [...THREE, "[fd00::1]:4222", "[fd00::2]:4222", "[fd00::3]:4222"],
      },
      { partitionMs: 10, clusterSize: 3 },
    );
    await doubled.advertise(["10.0.0.1:4222", "10.0.0.2:4222", "[fd00::1]:4222", "[fd00::2]:4222"]);
    await waitFor(() => partitions(doubled) >= 2);
    await doubled.bus.close();
  });

  test("a lasting shortfall backs off its catch-ups", async () => {
    const base = 20;
    const fixture = await routeBus(
      { cluster: "opengeni", connect_urls: ["10.0.0.1:4222", "10.0.0.2:4222"] },
      { partitionMs: base, clusterSize: 3 },
    );
    await waitFor(() => fixture.partitionTimes.length >= 9, 3_000);
    await fixture.bus.close();
    const gaps = fixture.partitionTimes
      .slice(1)
      .map((at, index) => at - fixture.partitionTimes[index]!);
    // Four at the base interval, then doubling: 2, 4 and at most 8 times it.
    expect(gaps[0]).toBeLessThan(gaps[5]! / 2);
    expect(gaps[3]).toBeGreaterThanOrEqual(base * 2 - 2);
    expect(gaps[4]).toBeGreaterThanOrEqual(base * 4 - 2);
    for (const gap of gaps.slice(5, 8)) {
      expect(gap).toBeGreaterThanOrEqual(base * 8 - 2);
      expect(gap).toBeLessThan(base * 16);
    }
  });

  test("a reconnect to a server still missing peers keeps catching up", async () => {
    const fixture = await routeBus(
      { cluster: "opengeni", connect_urls: ["10.0.0.1:4222", "10.0.0.2:4222", "10.0.0.3:4222"] },
      { partitionMs: 10 },
    );
    fixture.statuses.push("disconnect");
    // The new server never formed its route to the third one.
    fixture.info.connect_urls = ["10.0.0.1:4222", "10.0.0.2:4222"];
    fixture.statuses.push("reconnect");
    await waitFor(() => fixture.causes.filter((cause) => cause === "partition").length >= 2);
    await fixture.bus.close();
  });

  test("nothing catches up while the connection is down", async () => {
    const fixture = await routeBus(
      { cluster: "opengeni", connect_urls: ["10.0.0.1:4222", "10.0.0.2:4222", "10.0.0.3:4222"] },
      { partitionMs: 10 },
    );
    await fixture.advertise(["10.0.0.1:4222", "10.0.0.2:4222"]);
    fixture.statuses.push("disconnect");
    await Bun.sleep(5);
    const before = fixture.observed.length;
    await Bun.sleep(80);
    expect(fixture.observed.length).toBe(before);
    fixture.statuses.push("reconnect");
    await waitFor(() => fixture.observed.length > before);
    expect(fixture.causes).toContain("reconnect");
    await fixture.bus.close();
  });

  test("a route change during a reconnect's follow-up is counted once", async () => {
    const fixture = await routeBus(undefined, { settleMs: 30 });
    fixture.statuses.push("disconnect");
    fixture.statuses.push("reconnect");
    await Bun.sleep(5);
    await fixture.advertise(["10.0.0.1:4222"]);
    await Bun.sleep(250);
    expect(fixture.causes).toEqual(["reconnect", "route_change"]);
    await fixture.bus.close();
  });

  test("a recovering request resends after a route change", async () => {
    const fixture = await routeBus();
    const pending = fixture.bus
      .getRequestConnection()
      .request("exact.delivery", new Uint8Array(), { timeout: 60_000, resendOn: "exact.hello" });
    expect(fixture.publications).toHaveLength(1);
    await fixture.advertise(["10.0.0.1:4222"]);
    await waitFor(() => fixture.publications.length === 2);
    const reply = fixture.publications[1]!.reply!;
    const listener = `${reply.slice(0, reply.lastIndexOf("."))}.*`;
    fixture.subscriptions.get(listener)!.callback!(null, { data: new Uint8Array([9]) });
    expect(await pending).toMatchObject({ resent: true });
    await fixture.bus.close();
  });

  test("a clustered server advertising nobody is reported once per occurrence", async () => {
    const hiddenWarnings = (fixture: Awaited<ReturnType<typeof routeBus>>) =>
      fixture.warnings.filter((warning) =>
        warning.message.includes("advertises no cluster servers"),
      );
    const fixture = await routeBus({ cluster: "opengeni" });
    expect(hiddenWarnings(fixture)).toHaveLength(1);
    fixture.statuses.push("disconnect");
    fixture.statuses.push("reconnect");
    await waitFor(() => fixture.observed.length >= 1);
    expect(hiddenWarnings(fixture)).toHaveLength(1);
    // Its routes form, then all of them go again.
    await fixture.advertise(BOTH);
    await fixture.advertise([]);
    expect(hiddenWarnings(fixture)).toHaveLength(2);
    await fixture.bus.close();

    const standalone = await routeBus({});
    expect(hiddenWarnings(standalone)).toHaveLength(0);
    await standalone.bus.close();
  });

  test("a non-fatal error status leaves the connection up; disconnects are timed", async () => {
    const fixture = await routeBus();
    const { bus, statuses } = fixture;
    expect(bus.isConnected!()).toBe(true);
    expect(bus.disconnectedForMs!()).toBe(0);
    // A subscription permissions violation arrives as an "error" status while
    // the connection itself stays up.
    statuses.push("error", "PERMISSIONS_VIOLATION");
    await Bun.sleep(5);
    expect(bus.isConnected!()).toBe(true);
    expect(bus.disconnectedForMs!()).toBe(0);

    statuses.push("disconnect");
    await waitFor(() => bus.isConnected!() === false);
    await Bun.sleep(15);
    const first = bus.disconnectedForMs!();
    expect(first).toBeGreaterThanOrEqual(10);
    // Further reconnect attempts do not restart the clock.
    statuses.push("reconnecting");
    await Bun.sleep(15);
    expect(bus.disconnectedForMs!()).toBeGreaterThan(first);

    statuses.push("reconnect");
    await waitFor(() => bus.isConnected!() === true);
    expect(bus.disconnectedForMs!()).toBe(0);

    await bus.close();
    expect(bus.isConnected!()).toBe(false);
    expect(bus.disconnectedForMs!()).toBe(Number.POSITIVE_INFINITY);
  });

  test("the metric adapters emit the closed cause label and the server count", () => {
    const calls: Array<{ name: string; labels?: Record<string, string> }> = [];
    natsRecoveryCounter({ incrementCounter: (input) => calls.push(input) })({
      cause: "partition",
    });
    expect(calls).toEqual([
      expect.objectContaining({
        name: NATS_RECOVERIES_METRIC,
        labels: { cause: "partition" },
      }),
    ]);
    expect(NATS_RECOVERIES_METRIC).toBe("opengeni_nats_recoveries_total");
    expect([...NATS_RECOVERY_CAUSES]).toEqual(["reconnect", "route_change", "partition"]);
    const gauges: Array<{ name: string; value: number; labels?: Record<string, string> }> = [];
    natsClusterServersGauge({ setGauge: (input) => gauges.push(input) })(2);
    expect(gauges).toEqual([
      expect.objectContaining({ name: "opengeni_nats_cluster_servers", value: 2 }),
    ]);
    expect(gauges[0]!.labels).toBeUndefined();
  });
});

type FakeMsg = {
  data: Uint8Array;
  subject: string;
  reply?: string;
  respond?: (data: Uint8Array) => boolean;
};

/** An async-iterable subscription fed by a script; `fail` ends it like nats.js
 *  does for a subscription permissions violation, and `unsubscribe` ends it
 *  normally like nats.js does for a requested unsubscribe. */
function scriptedSubscription(subject: string) {
  const queued: Array<{ message?: FakeMsg; error?: unknown; end?: true }> = [];
  const waiters: Array<() => void> = [];
  const wake = () => waiters.splice(0).forEach((resolve) => resolve());
  let unsubscribed = false;
  const iterable = {
    unsubscribe() {
      unsubscribed = true;
      queued.push({ end: true });
      wake();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = queued.shift();
        if (!next) {
          await new Promise<void>((resolve) => waiters.push(resolve));
          continue;
        }
        if (next.end) return;
        if (next.error !== undefined) throw next.error;
        yield next.message!;
      }
    },
  };
  return {
    iterable,
    subject,
    isUnsubscribed: () => unsubscribed,
    push: (data: Uint8Array, extra: Partial<FakeMsg> = {}) => {
      queued.push({ message: { data, subject, ...extra } });
      wake();
    },
    fail: (error: unknown) => {
      queued.push({ error });
      wake();
    },
  };
}

function permissionsViolation(): Error {
  return Object.assign(new Error('Permissions Violation for Subscription to "x"'), {
    name: "NatsError",
    code: "PERMISSIONS_VIOLATION",
  });
}

async function withUnhandledRejectionProbe<T>(
  run: (rejections: unknown[]) => Promise<T>,
): Promise<T> {
  const rejections: unknown[] = [];
  const listener = (reason: unknown) => {
    rejections.push(reason);
  };
  process.on("unhandledRejection", listener);
  try {
    return await run(rejections);
  } finally {
    process.off("unhandledRejection", listener);
  }
}

describe("detached NATS subscription loops never reject the process", () => {
  test("session subscriptions isolate poison messages and survive a subscription error", async () => {
    await withUnhandledRejectionProbe(async (rejections) => {
      const scripted = scriptedSubscription("session");
      const warnings: Array<{ message: string; attributes?: Record<string, unknown> }> = [];
      const bus = await createNatsEventBus("nats://subscription.test:4222", undefined, {
        logger: { warn: (message, attributes) => warnings.push({ message, attributes }) },
        connect: async () =>
          ({
            ...(fakeNatsConnection() as Record<string, unknown>),
            subscribe: () => scripted.iterable,
          }) as never,
      });
      const delivered: number[] = [];
      let throwOnce = true;
      await bus.subscribe(SENTINEL_WS, "00000000-0000-4000-8000-000000000001", (events) => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error("consumer failed");
        }
        delivered.push(...events.map((event) => event.sequence));
      });
      const event = (sequence: number) =>
        new TextEncoder().encode(
          JSON.stringify({
            workspaceId: SENTINEL_WS,
            sessionId: "00000000-0000-4000-8000-000000000001",
            events: [
              {
                id: `00000000-0000-4000-8000-00000000010${sequence}`,
                workspaceId: SENTINEL_WS,
                sessionId: "00000000-0000-4000-8000-000000000001",
                sequence,
                type: "session.title_set",
                payload: { title: "t", source: "agent" },
                occurredAt: "2026-09-25T00:00:00.000Z",
                clientEventId: null,
                turnId: null,
              },
            ],
          }),
        );
      scripted.push(new TextEncoder().encode("{not json"));
      scripted.push(event(1));
      scripted.push(event(2));
      await waitFor(() => delivered.length === 1);
      expect(delivered).toEqual([2]);
      scripted.fail(permissionsViolation());
      await waitFor(() =>
        warnings.some((warning) => warning.message === "NATS subscription ended with an error"),
      );
      await Bun.sleep(5);
      expect(rejections).toEqual([]);
      expect(warnings.map((warning) => warning.message)).toEqual([
        "NATS subscription message dropped",
        "NATS subscription message dropped",
        "NATS subscription ended with an error",
      ]);
      expect(warnings[2]!.attributes).toMatchObject({
        label: "session-events",
        errorName: "NatsError",
        errorCode: "PERMISSIONS_VIOLATION",
      });
      // Logs never carry the payload bytes.
      expect(JSON.stringify(warnings)).not.toContain("not json");
      await bus.close();
    });
  });

  test("workspace-control, request, agent-event and auth-callout loops survive subscription errors", async () => {
    await withUnhandledRejectionProbe(async (rejections) => {
      const subscriptions: Array<ReturnType<typeof scriptedSubscription>> = [];
      const connectWithScriptedSubscriptions = async () =>
        ({
          ...(fakeNatsConnection() as Record<string, unknown>),
          subscribe: (subject: string) => {
            const scripted = scriptedSubscription(subject);
            subscriptions.push(scripted);
            return scripted.iterable;
          },
        }) as never;
      const warnings: string[] = [];
      const logger = { warn: (message: string) => warnings.push(message) };
      const bus = await createNatsEventBus("nats://subscription.test:4222", undefined, {
        logger,
        connect: connectWithScriptedSubscriptions,
      });
      await bus.subscribeWorkspaceControl(SENTINEL_WS, () => undefined);
      bus.subscribeRequests("agent.*.*.connection.*.rpc", () => new Uint8Array());
      bus.subscribeAgentEvents("agent.*.*.connection.*.events", () => undefined);
      const responder = await createResponderConnection(
        SENTINEL_URL,
        { kind: "anonymous" },
        "$SYS.REQ.USER.AUTH",
        () => new Uint8Array(),
        { logger, connect: connectWithScriptedSubscriptions },
      );
      expect(subscriptions).toHaveLength(4);
      subscriptions[0]!.push(new TextEncoder().encode("{not json"));
      for (const scripted of subscriptions) scripted.fail(permissionsViolation());
      await waitFor(
        () =>
          warnings.filter((message) => message === "NATS subscription ended with an error")
            .length === 4,
      );
      await Bun.sleep(5);
      expect(rejections).toEqual([]);
      expect(warnings).toContain("NATS subscription message dropped");
      await responder.close();
      await bus.close();
    });
  });
});

describe("live messages a subscription cannot deliver", () => {
  const SESSION = "00000000-0000-4000-8000-000000000001";
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const sessionEvent = (sequence: number, payload: unknown) => ({
    id: `00000000-0000-4000-8000-00000000010${sequence}`,
    workspaceId: SENTINEL_WS,
    sessionId: SESSION,
    sequence,
    type: "agent.toolCall.output",
    payload,
    occurredAt: "2026-12-28T00:00:00.000Z",
    clientEventId: null,
    turnId: null,
  });

  test("publishes the sizes that used to fail and receives long lists unchanged", async () => {
    const scripted = scriptedSubscription("session");
    const sent: Uint8Array[] = [];
    const drops: unknown[] = [];
    const bus = await createNatsEventBus("nats://subscription.test:4222", undefined, {
      connect: async () =>
        ({
          ...(fakeNatsConnection() as Record<string, unknown>),
          subscribe: () => scripted.iterable,
          publish: (_subject: string, data: Uint8Array) => sent.push(data),
        }) as never,
      onSubscriptionMessageDropped: (drop) => drops.push(drop),
    });
    const delivered: Array<{ payload: unknown }> = [];
    await bus.subscribe(SENTINEL_WS, SESSION, (events) => {
      delivered.push(...events);
    });
    const payloads = [
      ...[8_602, 8_693, 9_594, 18_597].flatMap((length) =>
        // The metadata path length moves the boundary, so cover its neighbours too.
        Array.from({ length: 81 }, (_, offset) => ({ text: "x".repeat(length - 60 + offset) })),
      ),
      ...[41, 60, 500].map((entries) => ({
        ids: Array.from({ length: entries }, (_, index) => index),
      })),
    ];
    for (const payload of payloads) {
      await bus.publish(SENTINEL_WS, SESSION, [sessionEvent(1, payload)] as never);
    }
    expect(sent).toHaveLength(payloads.length);
    for (const data of sent) scripted.push(data);
    await waitFor(() => delivered.length === payloads.length);
    expect(drops).toEqual([]);
    delivered.forEach((event, index) => {
      expect(event).toEqual(JSON.parse(new TextDecoder().decode(sent[index]!)).events[0]);
    });
    await bus.close();
  });

  test("names the failed step without the content and keeps delivering", async () => {
    const scripted: Array<ReturnType<typeof scriptedSubscription>> = [];
    const warnings: Array<Record<string, unknown> | undefined> = [];
    const drops: unknown[] = [];
    const bus = await createNatsEventBus("nats://subscription.test:4222", undefined, {
      logger: { warn: (_message, attributes) => warnings.push(attributes) },
      connect: async () =>
        ({
          ...(fakeNatsConnection() as Record<string, unknown>),
          subscribe: (subject: string) => {
            const subscription = scriptedSubscription(subject);
            scripted.push(subscription);
            return subscription.iterable;
          },
        }) as never,
      onSubscriptionMessageDropped: (drop) => {
        drops.push(drop);
        throw new Error("metrics sink failed");
      },
    });
    const delivered: number[] = [];
    await bus.subscribe(SENTINEL_WS, SESSION, async (events) => {
      await Promise.resolve();
      if (events[0]!.sequence === 1) throw new RangeError("private consumer detail");
      delivered.push(events[0]!.sequence);
    });
    await bus.subscribeWorkspaceControl(SENTINEL_WS, () => undefined);
    scripted[0]!.push(new TextEncoder().encode("{private not json"));
    scripted[0]!.push(encode({ events: [sessionEvent(1, { ok: true })] }));
    scripted[0]!.push(encode({ events: [sessionEvent(2, { ok: true })] }));
    await waitFor(() => delivered.length === 1 && drops.length === 2);
    scripted[1]!.push(encode({ id: "x", type: "private-type", reason: '"'.repeat(60_000) }));
    scripted[1]!.push(new TextEncoder().encode("{private not json"));
    await waitFor(() => drops.length >= 3);
    await Bun.sleep(5);
    expect(delivered).toEqual([2]);
    expect(drops.slice(0, 2)).toEqual([
      { kind: "session_events", reason: "decode" },
      { kind: "session_events", reason: "consumer" },
    ]);
    expect(drops.at(-1)).toEqual({ kind: "workspace_control", reason: "decode" });
    expect(drops).toContainEqual({ kind: "workspace_control", reason: "size_limit" });
    expect(warnings).toHaveLength(drops.length);
    warnings.forEach((attributes, index) => {
      const drop = drops[index] as { kind: string; reason: string };
      expect(attributes).toMatchObject({ subscriptionKind: drop.kind, reason: drop.reason });
    });
    // The cause's own name, not the wrapper's.
    expect(warnings.slice(0, 2).map((attributes) => attributes?.errorName)).toEqual([
      "NatsError",
      "RangeError",
    ]);
    expect(JSON.stringify(warnings)).not.toContain("private");

    // Valid JSON of the wrong shape is a decode failure, not a size problem.
    drops.length = 0;
    const sessionShapes = [null, 7, "x", [], { events: "abc" }, { events: {} }, { events: null }];
    for (const value of [...sessionShapes, { events: [null] }]) scripted[0]!.push(encode(value));
    for (const value of [null, 7, "x", []]) scripted[1]!.push(encode(value));
    await waitFor(() => drops.length === 12);
    expect(drops.filter((drop) => (drop as { reason: string }).reason !== "decode")).toEqual([]);
    await bus.close();
  });

  test("the counter adapter uses the closed kind and reason labels", () => {
    const counted: unknown[] = [];
    const count = natsSubscriptionMessageDropCounter({
      incrementCounter: (input) => counted.push(input),
    });
    for (const reason of NATS_SUBSCRIPTION_MESSAGE_DROP_REASONS) {
      count({ kind: "session_events", reason });
    }
    expect(counted).toEqual(
      ["decode", "size_limit", "consumer"].map((reason) => ({
        name: NATS_SUBSCRIPTION_MESSAGES_DROPPED_METRIC,
        help: expect.any(String),
        labels: { kind: "session_events", reason },
      })),
    );
    expect(NATS_SUBSCRIPTION_MESSAGES_DROPPED_METRIC).toBe(
      "opengeni_nats_subscription_messages_dropped_total",
    );
  });
});

function scriptedConnection(state: { draining?: boolean } = {}) {
  const subscriptions: Array<ReturnType<typeof scriptedSubscription>> = [];
  const connect = async () =>
    ({
      ...(fakeNatsConnection() as Record<string, unknown>),
      subscribe: (subject: string) => {
        const scripted = scriptedSubscription(subject);
        subscriptions.push(scripted);
        return scripted.iterable;
      },
      isDraining: () => state.draining === true,
    }) as never;
  return { subscriptions, connect };
}

test("agent-event queue groups survive resubscription while ordinary subscribers stay broadcast", async () => {
  const subscriptions: Array<ReturnType<typeof scriptedSubscription>> = [];
  const options: Array<unknown> = [];
  const bus = await createNatsEventBus(SENTINEL_URL, undefined, {
    connect: (async () => ({
      ...(fakeNatsConnection() as Record<string, unknown>),
      subscribe: (subject: string, option: unknown) => {
        options.push(option);
        const subscription = scriptedSubscription(subject);
        subscriptions.push(subscription);
        return subscription.iterable;
      },
    })) as never,
    resubscribeDelayMs: () => 0,
  });
  const received: number[] = [];
  const stopQueue = bus.subscribeAgentEvents(
    "agent.*.*.connection.*.events",
    () => {
      received.push(1);
    },
    { queue: "state-ingestion" },
  );
  const stopBroadcast = bus.subscribeAgentEvents("agent.*.*.connection.*.events", () => {});
  try {
    expect(options).toEqual([{ queue: "state-ingestion" }, undefined]);
    subscriptions[0]!.fail(permissionsViolation());
    await waitFor(() => subscriptions.length === 3);
    expect(options[2]).toEqual({ queue: "state-ingestion" });
    subscriptions[2]!.push(new Uint8Array());
    await waitFor(() => received.length === 1);
  } finally {
    stopQueue();
    stopBroadcast();
    await bus.close();
  }
});

describe("a subscription that ends while still held is surfaced, never silent", () => {
  test("session and workspace-control consumers are told once and counted", async () => {
    await withUnhandledRejectionProbe(async (rejections) => {
      const { subscriptions, connect } = scriptedConnection();
      const terminations: unknown[] = [];
      const warnings: Array<{ message: string; attributes?: Record<string, unknown> }> = [];
      const bus = await createNatsEventBus("nats://termination.test:4222", undefined, {
        connect,
        logger: { warn: (message, attributes) => warnings.push({ message, attributes }) },
        onSubscriptionTerminated: (termination) => terminations.push(termination),
      });
      const sessionEnds: unknown[] = [];
      const controlEnds: unknown[] = [];
      await bus.subscribe(SENTINEL_WS, "00000000-0000-4000-8000-000000000001", () => undefined, {
        onTerminated: (error) => sessionEnds.push(error),
      });
      await bus.subscribeWorkspaceControl(SENTINEL_WS, () => undefined, {
        onTerminated: (error) => controlEnds.push(error),
      });
      // A consumer without a hook is still logged and counted.
      await bus.subscribe(SENTINEL_WS, "00000000-0000-4000-8000-000000000002", () => undefined);
      const violation = permissionsViolation();
      for (const scripted of subscriptions) scripted.fail(violation);
      await waitFor(() => terminations.length === 3);
      await Bun.sleep(5);
      expect(sessionEnds).toEqual([violation]);
      expect(controlEnds).toEqual([violation]);
      expect(terminations).toEqual([
        { kind: "session_events", recovery: "consumer_reconnect" },
        { kind: "workspace_control", recovery: "consumer_reconnect" },
        { kind: "session_events", recovery: "none" },
      ]);
      expect(warnings.map((warning) => warning.attributes?.recovery)).toEqual([
        "consumer_reconnect",
        "consumer_reconnect",
        "none",
      ]);
      expect(subscriptions).toHaveLength(3);
      expect(rejections).toEqual([]);
      await bus.close();
    });
  });

  test("a requested unsubscribe or a closing bus is not a termination", async () => {
    const state = { draining: false };
    const { subscriptions, connect } = scriptedConnection(state);
    const terminations: unknown[] = [];
    const ends: unknown[] = [];
    const bus = await createNatsEventBus("nats://termination.test:4222", undefined, {
      connect,
      onSubscriptionTerminated: (termination) => terminations.push(termination),
    });
    const release = await bus.subscribe(
      SENTINEL_WS,
      "00000000-0000-4000-8000-000000000001",
      () => undefined,
      {
        onTerminated: (error) => ends.push(error),
      },
    );
    release();
    subscriptions[0]!.fail(permissionsViolation());
    await bus.subscribeWorkspaceControl(SENTINEL_WS, () => undefined, {
      onTerminated: (error) => ends.push(error),
    });
    bus.subscribeRequests("agent.*.*.connection.*.rpc", () => new Uint8Array());
    state.draining = true;
    subscriptions[1]!.fail(new Error("closed by drain"));
    subscriptions[2]!.fail(new Error("closed by drain"));
    await Bun.sleep(20);
    expect(ends).toEqual([]);
    expect(terminations).toEqual([]);
    expect(subscriptions).toHaveLength(3);
    await bus.close();
  });

  test("process-lifetime responders resubscribe with bounded backoff and keep answering", async () => {
    await withUnhandledRejectionProbe(async (rejections) => {
      const { subscriptions, connect } = scriptedConnection();
      const terminations: unknown[] = [];
      const delays: number[] = [];
      const resubscribeDelayMs = (attempt: number) => {
        delays.push(attempt);
        return 0;
      };
      const bus = await createNatsEventBus("nats://termination.test:4222", undefined, {
        connect,
        onSubscriptionTerminated: (termination) => terminations.push(termination),
        resubscribeDelayMs,
      });
      const handled: string[] = [];
      const unsubscribeRequests = bus.subscribeRequests("agent.*.*.connection.*.rpc", (request) => {
        handled.push(`request:${new TextDecoder().decode(request)}`);
        return new TextEncoder().encode("pong");
      });
      bus.subscribeAgentEvents("agent.*.*.connection.*.events", (payload) => {
        handled.push(`event:${new TextDecoder().decode(payload)}`);
      });
      const responder = await createResponderConnection(
        SENTINEL_URL,
        { kind: "anonymous" },
        "$SYS.REQ.USER.AUTH",
        (request) => {
          handled.push(`auth:${new TextDecoder().decode(request)}`);
          return new TextEncoder().encode("granted");
        },
        {
          connect,
          onSubscriptionTerminated: (termination) => terminations.push(termination),
          resubscribeDelayMs,
        },
      );
      expect(subscriptions.map((scripted) => scripted.subject)).toEqual([
        "agent.*.*.connection.*.rpc",
        "agent.*.*.connection.*.events",
        "$SYS.REQ.USER.AUTH",
      ]);
      // Two consecutive failures back off with a growing attempt count.
      subscriptions[0]!.fail(permissionsViolation());
      await waitFor(() => subscriptions.length === 4);
      subscriptions[3]!.fail(permissionsViolation());
      await waitFor(() => subscriptions.length === 5);
      subscriptions[1]!.fail(permissionsViolation());
      subscriptions[2]!.fail(permissionsViolation());
      await waitFor(() => subscriptions.length === 7);
      expect(subscriptions.slice(4).map((scripted) => scripted.subject)).toEqual([
        "agent.*.*.connection.*.rpc",
        "agent.*.*.connection.*.events",
        "$SYS.REQ.USER.AUTH",
      ]);
      expect(delays).toEqual([1, 2, 1, 1]);

      const replies: string[] = [];
      const respond = (data: Uint8Array) => {
        replies.push(new TextDecoder().decode(data));
        return true;
      };
      const encode = (text: string) => new TextEncoder().encode(text);
      subscriptions[4]!.push(encode("ping"), { reply: "_INBOX.1", respond });
      subscriptions[5]!.push(encode("heartbeat"));
      subscriptions[6]!.push(encode("authorize"), { reply: "_INBOX.2", respond });
      await waitFor(() => handled.length === 3 && replies.length === 2);
      expect(handled.sort()).toEqual(["auth:authorize", "event:heartbeat", "request:ping"]);
      expect(replies.sort()).toEqual(["granted", "pong"]);
      expect(terminations).toEqual([
        { kind: "request_responder", recovery: "resubscribe" },
        { kind: "request_responder", recovery: "resubscribe" },
        { kind: "agent_events", recovery: "resubscribe" },
        { kind: "auth_callout", recovery: "resubscribe" },
      ]);

      // A delivered message resets the backoff for the next failure.
      subscriptions[4]!.fail(permissionsViolation());
      await waitFor(() => subscriptions.length === 8);
      expect(delays.at(-1)).toBe(1);

      // After the owner unsubscribes, a late end never resubscribes.
      unsubscribeRequests();
      expect(subscriptions[7]!.isUnsubscribed()).toBe(true);
      await responder.close();
      expect(subscriptions[6]!.isUnsubscribed()).toBe(true);
      await Bun.sleep(20);
      expect(subscriptions).toHaveLength(8);
      expect(rejections).toEqual([]);
      await bus.close();
    });
  });

  test("the resubscribe backoff is bounded and jittered", () => {
    expect(natsResubscribeDelayMs(1, () => 0)).toBe(1_000);
    expect(natsResubscribeDelayMs(2, () => 0)).toBe(2_000);
    expect(natsResubscribeDelayMs(5, () => 0)).toBe(16_000);
    expect(natsResubscribeDelayMs(6, () => 0)).toBe(30_000);
    expect(natsResubscribeDelayMs(1_000, () => 0.5)).toBe(30_500);
    for (const hostile of [Number.NaN, -1, 2, Number.POSITIVE_INFINITY]) {
      const delay = natsResubscribeDelayMs(3, () => hostile);
      expect(delay).toBeGreaterThanOrEqual(4_000);
      expect(delay).toBeLessThan(5_000);
    }
    for (const attempt of [0, -3, Number.NaN]) {
      expect(natsResubscribeDelayMs(attempt, () => 0)).toBe(1_000);
    }
  });

  test("the counter adapter uses the closed kind and recovery labels", () => {
    const counted: unknown[] = [];
    natsSubscriptionTerminationCounter({ incrementCounter: (input) => counted.push(input) })({
      kind: "auth_callout",
      recovery: "resubscribe",
    });
    expect(counted).toEqual([
      {
        name: NATS_SUBSCRIPTION_TERMINATIONS_METRIC,
        help: expect.any(String),
        labels: { kind: "auth_callout", recovery: "resubscribe" },
      },
    ]);
    expect(NATS_SUBSCRIPTION_TERMINATIONS_METRIC).toBe(
      "opengeni_nats_subscription_terminations_total",
    );
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for NATS status observation");
    await Bun.sleep(1);
  }
}

describe("appendAndPublishEvents is best-effort on the live fan-out", () => {
  test("does not throw the turn to death when bus.publish rejects", async () => {
    const rejectingBus = {
      publish: async () => {
        throw new Error("CONNECTION_CLOSED");
      },
    } as never;

    const appended = await appendAndPublishEvents(
      {} as never,
      rejectingBus,
      SENTINEL_WS,
      "00000000-0000-4000-8000-000000000001",
      [{ type: "agent.message.delta", payload: { text: "hi" } }] as never,
      { appendSessionEvents: fakeAppendSessionEvents as never },
    );

    expect(appended).toHaveLength(1);
    expect(appended[0]!.sequence).toBe(1);
  });

  test("publishes an already-durable batch without appending it again", async () => {
    sentinelAppendCalls = 0;
    const published: unknown[][] = [];
    const bus = {
      publish: async (_workspaceId: string, _sessionId: string, events: unknown[]) => {
        published.push(events);
      },
    } as never;
    const events = [
      {
        id: "00000000-0000-4000-8000-000000000010",
        workspaceId: SENTINEL_WS,
        sessionId: "00000000-0000-4000-8000-000000000001",
        sequence: 10,
        type: "turn.preempted",
        payload: { reason: "worker_shutdown" },
        occurredAt: "2026-07-10T00:00:00.000Z",
        clientEventId: null,
        turnId: "00000000-0000-4000-8000-000000000020",
      },
    ];

    await publishDurableSessionEvents(
      bus,
      SENTINEL_WS,
      "00000000-0000-4000-8000-000000000001",
      events as never,
    );

    expect(sentinelAppendCalls).toBe(0);
    expect(published).toEqual([events]);
  });

  test("an empty durable batch does not publish", async () => {
    let publishCalls = 0;
    await publishDurableSessionEvents(
      {
        publish: async () => {
          publishCalls += 1;
        },
      } as never,
      SENTINEL_WS,
      "00000000-0000-4000-8000-000000000001",
      [],
    );
    expect(publishCalls).toBe(0);
  });
});

describe("confirmed durable fan-out", () => {
  test("rejects a broker flush failure while ordinary live publish remains best-effort", async () => {
    const emptyAsyncIterable = () => (async function* () {})();
    const bus = await createNatsEventBus("nats://confirmed-publish.test:4222", undefined, {
      connect: async () =>
        ({
          status: emptyAsyncIterable,
          subscribe: () => Object.assign(emptyAsyncIterable(), { unsubscribe() {} }),
          publish() {},
          async flush() {
            throw new Error("CONNECTION_CLOSED");
          },
          async drain() {},
          async request() {
            return { data: new Uint8Array() };
          },
          isClosed: () => false,
          isDraining: () => false,
        }) as never,
    });
    const events = [
      {
        id: "00000000-0000-4000-8000-000000000011",
        workspaceId: SENTINEL_WS,
        sessionId: "00000000-0000-4000-8000-000000000001",
        sequence: 11,
        type: "session.title_set",
        payload: { title: "New conversation", source: "agent" },
        occurredAt: "2026-08-25T00:00:00.000Z",
        clientEventId: null,
        turnId: null,
      },
    ];

    await expect(
      bus.publish(SENTINEL_WS, "00000000-0000-4000-8000-000000000001", events as never),
    ).resolves.toBeUndefined();
    await expect(
      bus.publishConfirmed!(SENTINEL_WS, "00000000-0000-4000-8000-000000000001", events as never),
    ).rejects.toThrow("CONNECTION_CLOSED");
  });
});

// NOTE: the append/publish TIMING observer wired into `appendAndPublishEvents` is
// exercised via `observeSince` in observe-timing.test.ts, NOT here — in the full
// suite another test file installs a process-global `mock.module("@opengeni/events")`
// that stubs `appendAndPublishEvents` (ignoring the observer arg), so an
// observer assertion made THROUGH `appendAndPublishEvents` is defeated. `observeSince`
// survives that mock because the stub spreads the real module for every other export.
