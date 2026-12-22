import { afterAll, expect, mock, test } from "bun:test";
import type { SessionEvent, WorkspaceControlEvent } from "@opengeni/contracts";
import { SESSION_EVENT_DURABLE_FANOUT_CAPABILITY_VERSION, type EventBus } from "@opengeni/events";

const allControl = {
  visibleControlEvents: async (events: readonly WorkspaceControlEvent[]) => [...events],
};

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const fakeDb = {};
let durableEvents: SessionEvent[] = [];
const durableReads: Array<{ after: number; limit: number }> = [];
let durableControlEvents: WorkspaceControlEvent[] = [];
const durableControlReads: Array<{ after: number; limit: number }> = [];
// When set, fake control reads wait for it (after being recorded).
let controlReadGate: Promise<void> | null = null;
let interactionRevisionState = { revision: 0, updatedAt: null as Date | null };
let interactionRevisionReads = 0;

function sessionEventBus(
  methods: Record<string, unknown>,
  subscribeRecovery: (listener: (generation: number) => void) => () => void = () => () => {},
): EventBus {
  return {
    sessionEventDurableFanout: {
      version: SESSION_EVENT_DURABLE_FANOUT_CAPABILITY_VERSION,
      subscribeRecovery,
    },
    ...methods,
  } as unknown as EventBus;
}

function event(sequence: number): SessionEvent {
  return {
    id: `33333333-3333-4333-8333-${String(sequence).padStart(12, "0")}`,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    type: "agent.message.delta",
    payload: { text: String(sequence) },
    occurredAt: "2026-07-19T00:00:00.000Z",
    turnId: null,
    clientEventId: null,
  };
}

function titleEvent(sequence: number, title: string): SessionEvent {
  return {
    id: `44444444-4444-4444-8444-${String(sequence).padStart(12, "0")}`,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    type: "session.title_set",
    payload: { title, source: "agent" },
    occurredAt: "2026-08-25T00:00:00.000Z",
    turnId: null,
    clientEventId: null,
  };
}

const realDb = await import("@opengeni/db");
const realListSessionEventPage = realDb.listSessionEventPage;
const realListWorkspaceControlEvents = realDb.listWorkspaceControlEvents;
const realGetWorkspaceControlEvent = realDb.getWorkspaceControlEvent;
const realGetWorkspaceInteractionRevisionState = realDb.getWorkspaceInteractionRevisionState;
const realReadSessionEventStorageGapEnd = realDb.readSessionEventStorageGapEnd;
mock.module("@opengeni/db", () => ({
  ...realDb,
  getWorkspaceControlEvent: async (db: unknown, workspaceId: string, eventId: string) => {
    if (db !== fakeDb) return realGetWorkspaceControlEvent(db as never, workspaceId, eventId);
    return durableControlEvents.find((entry) => entry.id === eventId) ?? null;
  },
  readSessionEventStorageGapEnd: async (
    db: unknown,
    workspaceId: string,
    sessionId: string,
    after: number,
  ) => {
    if (db !== fakeDb) {
      return await realReadSessionEventStorageGapEnd(db as never, workspaceId, sessionId, after);
    }
    // The fake log stores every sequence it has; nothing is omitted.
    const next = durableEvents.find((candidate) => candidate.sequence > after);
    const last = durableEvents.at(-1)?.sequence ?? after;
    return Math.max(after, next ? next.sequence - 1 : last);
  },
  listSessionEventPage: async (
    db: unknown,
    workspaceId: string,
    sessionId: string,
    options: { after?: number; limit?: number; maxBytes?: number },
  ) => {
    if (db !== fakeDb) {
      return await realListSessionEventPage(db as never, workspaceId, sessionId, options);
    }
    const after = options.after ?? 0;
    const limit = options.limit ?? 500;
    durableReads.push({ after, limit });
    const remaining = durableEvents.filter((candidate) => candidate.sequence > after);
    const candidates = remaining.slice(0, limit);
    const events: SessionEvent[] = [];
    const maxBytes = options.maxBytes ?? realDb.SESSION_EVENT_DB_PAGE_MAX_BYTES;
    let bytes = 2;
    for (const candidate of candidates) {
      const eventBytes = Buffer.byteLength(JSON.stringify(candidate));
      if (events.length > 0 && bytes + eventBytes + 1 > maxBytes) break;
      events.push(candidate);
      bytes += eventBytes + (events.length > 1 ? 1 : 0);
    }
    return { events, bytes, hasMore: events.length < remaining.length };
  },
  listWorkspaceControlEvents: async (
    db: unknown,
    workspaceId: string,
    after: number,
    limit: number,
  ) => {
    if (db !== fakeDb) {
      return await realListWorkspaceControlEvents(db as never, workspaceId, after, limit);
    }
    durableControlReads.push({ after, limit });
    if (controlReadGate) await controlReadGate;
    return durableControlEvents.filter((candidate) => candidate.sequence > after).slice(0, limit);
  },
  getWorkspaceInteractionRevisionState: async (
    db: unknown,
    input: { accountId: string; workspaceId: string },
  ) => {
    if (db !== fakeDb) {
      return await realGetWorkspaceInteractionRevisionState(db as never, input);
    }
    interactionRevisionReads += 1;
    return interactionRevisionState;
  },
}));

const {
  browserSseDeliveryOptions,
  createByteBoundedSseStream,
  HTTP1_BROWSER_SSE_BATCH_CONTENT_TYPE,
  SSE_RECOVERY_READ_CONCURRENCY,
  sseSessionStream,
  sseWorkspaceControlStream,
  sseWorkspaceInteractionRevisionStream,
  sseWorkspaceLiveStream,
} = await import("../src/http/sse");

afterAll(() => {
  mock.restore();
});

test("HTTP/1 browsers select finite polling while HTTP/2 streams remain long-lived", async () => {
  expect(browserSseDeliveryOptions("http1-bounded")).toEqual({
    finiteResponseMaxBytes: 512 * 1024,
    finiteResponseMediaType: "http1-browser-batch",
  });
  expect(browserSseDeliveryOptions(undefined)).toEqual({});
  expect(browserSseDeliveryOptions("h2")).toEqual({});

  let stopped = 0;
  const channel = createByteBoundedSseStream({
    connectionLifetimeMs: 10,
    onStop: () => {
      stopped += 1;
    },
  });
  await expect(channel.stream.getReader().read()).resolves.toEqual({
    done: true,
    value: undefined,
  });
  expect(stopped).toBe(1);
});

test("HTTP/1 browser fallback returns a fully framed finite SSE batch", async () => {
  interactionRevisionState = {
    revision: 3,
    updatedAt: new Date("2026-08-10T00:00:03.000Z"),
  };
  const response = await sseWorkspaceInteractionRevisionStream(
    fakeDb as never,
    "00000000-0000-4000-8000-000000000010",
    WORKSPACE_ID,
    1,
    new AbortController().signal,
    {
      ...browserSseDeliveryOptions("http1-bounded"),
      connectionLifetimeMs: 10,
      finiteResponseMaxBytes: 96 * 1024,
      pollIntervalMs: 100,
      heartbeatIntervalMs: 1_000,
    },
  );
  const bytes = await response.arrayBuffer();
  expect(response.headers.get("content-type")).toBe(
    `${HTTP1_BROWSER_SSE_BATCH_CONTENT_TYPE}; charset=utf-8`,
  );
  expect(response.headers.get("content-length")).toBe(String(bytes.byteLength));
  expect(response.headers.get("connection")).toBeNull();
  expect(new TextDecoder().decode(bytes)).toContain('"sequence":3');
});

test("HTTP/1 browser fallback reads a finite durable snapshot without opening subscriptions", async () => {
  durableEvents = [event(1), event(2)];
  durableControlEvents = [controlEvent(1), controlEvent(2)];
  interactionRevisionState = {
    revision: 3,
    updatedAt: new Date("2026-08-10T00:00:03.000Z"),
  };
  const bus = new Proxy(
    {},
    {
      get() {
        throw new Error("finite browser polling must not access the live event bus");
      },
    },
  ) as EventBus;
  const options = browserSseDeliveryOptions("http1-bounded");
  const [sessionResponse, liveResponse] = await Promise.all([
    sseSessionStream(
      fakeDb as never,
      bus,
      WORKSPACE_ID,
      SESSION_ID,
      0,
      new AbortController().signal,
      options,
    ),
    sseWorkspaceLiveStream(
      fakeDb as never,
      bus,
      "00000000-0000-4000-8000-000000000010",
      WORKSPACE_ID,
      0,
      0,
      new AbortController().signal,
      { ...allControl, ...options },
    ),
  ]);
  const sessionBody = await sessionResponse.text();
  const liveBody = await liveResponse.text();
  expect(sessionBody).toContain('"sequence":1');
  expect(sessionBody).toContain('"coalescedUntil":2');
  expect(liveBody).toContain('"sequence":1');
  expect(liveBody).toContain('"sequence":2');
  expect(liveBody).toContain('"sequence":3');
  expect(sessionResponse.headers.get("connection")).toBeNull();
  expect(liveResponse.headers.get("connection")).toBeNull();
});

test("HTTP/1 session batches deliver an oversized message alone and resume after it", async () => {
  const text = `HEAD-${"界🙂 exact content ".repeat(50_000)}-TAIL`;
  const large = { ...event(1), type: "agent.message.completed" as const, payload: { text } };
  durableEvents = [
    large,
    { ...event(2), type: "agent.message.completed", payload: { text: "next" } },
  ];
  const bus = new Proxy(
    {},
    {
      get() {
        throw new Error("finite polling must not use the live bus");
      },
    },
  ) as EventBus;
  const options = browserSseDeliveryOptions("http1-bounded");
  const first = await sseSessionStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    options,
  );
  const body = await first.text();
  const frames = body.split("\n").filter((line) => line.startsWith("data: "));
  expect(frames).toHaveLength(1);
  expect(JSON.parse(frames[0]!.slice(6)).payload.text).toBe(text);
  const next = await sseSessionStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    SESSION_ID,
    1,
    new AbortController().signal,
    options,
  );
  const nextFrames = (await next.text()).split("\n").filter((line) => line.startsWith("data: "));
  expect(nextFrames).toHaveLength(1);
  expect(JSON.parse(nextFrames[0]!.slice(6)).payload.text).toBe("next");
});

test("finite durable snapshots stop on whole frames and resume without gaps", async () => {
  durableEvents = Array.from({ length: 100 }, (_, index) =>
    titleEvent(index + 1, `${index + 1}:${"x".repeat(8_000)}`),
  );
  const options = browserSseDeliveryOptions("http1-bounded");
  const first = await sseSessionStream(
    fakeDb as never,
    {} as EventBus,
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    options,
  );
  const firstText = await first.text();
  const firstSequences = [...firstText.matchAll(/^id: (\d+)$/gmu)].map((match) => Number(match[1]));
  expect(firstSequences.length).toBeGreaterThan(0);
  expect(firstSequences.length).toBeLessThan(durableEvents.length);
  expect(Number(first.headers.get("content-length"))).toBeLessThanOrEqual(512 * 1024);
  expect(firstText.endsWith("\n\n")).toBe(true);

  const lastFirstSequence = firstSequences.at(-1)!;
  const second = await sseSessionStream(
    fakeDb as never,
    {} as EventBus,
    WORKSPACE_ID,
    SESSION_ID,
    lastFirstSequence,
    new AbortController().signal,
    options,
  );
  const secondSequences = [...(await second.text()).matchAll(/^id: (\d+)$/gmu)].map((match) =>
    Number(match[1]),
  );
  expect(secondSequences[0]).toBe(lastFirstSequence + 1);
  expect(secondSequences.at(-1)).toBe(durableEvents.length);
});

test("an unrelated finite SSE response keeps the standard media type", async () => {
  interactionRevisionState = {
    revision: 4,
    updatedAt: new Date("2026-08-10T00:00:04.000Z"),
  };
  const response = await sseWorkspaceInteractionRevisionStream(
    fakeDb as never,
    "00000000-0000-4000-8000-000000000010",
    WORKSPACE_ID,
    3,
    new AbortController().signal,
    {
      connectionLifetimeMs: 10,
      finiteResponseMaxBytes: 96 * 1024,
      pollIntervalMs: 100,
      heartbeatIntervalMs: 1_000,
    },
  );
  await response.arrayBuffer();
  expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  expect(response.headers.get("content-length")).not.toBeNull();
});

test("workspace interaction SSE projects only the newest durable revision", async () => {
  interactionRevisionReads = 0;
  interactionRevisionState = {
    revision: 3,
    updatedAt: new Date("2026-08-10T00:00:03.000Z"),
  };
  const controller = new AbortController();
  const response = await sseWorkspaceInteractionRevisionStream(
    fakeDb as never,
    "00000000-0000-4000-8000-000000000010",
    WORKSPACE_ID,
    1,
    controller.signal,
    { pollIntervalMs: 100, heartbeatIntervalMs: 1_000 },
  );
  expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  expect(response.headers.get("connection")).toBe("close");
  const reader = response.body!.getReader();
  expect(await readSequences(reader, 1)).toEqual([3]);

  // Intermediate revisions are cursor noise; the stream may deliver 7 directly.
  interactionRevisionState = {
    revision: 7,
    updatedAt: new Date("2026-08-10T00:00:07.000Z"),
  };
  expect(await readSequences(reader, 1)).toEqual([7]);
  expect(interactionRevisionReads).toBeGreaterThanOrEqual(2);

  controller.abort();
  await reader.cancel().catch(() => undefined);
});

test("workspace live SSE carries both durable domains over one response", async () => {
  durableControlEvents = [controlEvent(2)];
  durableControlReads.length = 0;
  interactionRevisionState = {
    revision: 7,
    updatedAt: new Date("2026-08-10T00:00:07.000Z"),
  };
  const controller = new AbortController();
  const response = await sseWorkspaceLiveStream(
    fakeDb as never,
    {
      subscribeWorkspaceControl: async () => () => {},
    } as unknown as EventBus,
    "00000000-0000-4000-8000-000000000010",
    WORKSPACE_ID,
    0,
    0,
    controller.signal,
    { ...allControl, pollIntervalMs: 100, heartbeatIntervalMs: 1_000 },
  );
  const reader = response.body!.getReader();
  expect((await readSequences(reader, 2)).sort((a, b) => a - b)).toEqual([2, 7]);
  controller.abort();
  await reader.cancel().catch(() => undefined);
});

test("a stalled SSE client is isolated, stops replay, and reconnects without gaps", async () => {
  durableEvents = [];
  durableReads.length = 0;
  let nextSubscriptionId = 0;
  const subscribers = new Map<number, (events: SessionEvent[]) => void | Promise<void>>();
  const released: number[] = [];
  const bus = sessionEventBus({
    subscribe: async (
      _workspaceId: string,
      _sessionId: string,
      subscriber: (events: SessionEvent[]) => void | Promise<void>,
    ) => {
      const id = ++nextSubscriptionId;
      subscribers.set(id, subscriber);
      return () => {
        if (!subscribers.delete(id)) return;
        released.push(id);
      };
    },
  });
  const stalledObservations: Array<{
    reason: string;
    desiredSize: number | null;
    queuedFrames: number;
    queuedBytes: number;
  }> = [];
  const counters: Array<{ name: string; labels?: Record<string, unknown> }> = [];
  const gauges: Array<{
    name: string;
    labels?: Record<string, unknown>;
    value: number;
  }> = [];
  const observability = {
    incrementCounter: (input: { name: string; labels?: Record<string, unknown> }) =>
      counters.push(input),
    setGauge: (input: { name: string; labels?: Record<string, unknown>; value: number }) =>
      gauges.push(input),
    warn: () => {},
  } as never;
  const stalled = await sseSessionStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    {
      stallTimeoutMs: 50,
      onObservation: (observation) => stalledObservations.push(observation),
      observability,
    },
  );
  const fast = await sseSessionStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    { stallTimeoutMs: 50, observability },
  );

  await waitFor(() => subscribers.size === 2 && durableReads.length === 2);
  const fastReader = fast.body!.getReader();
  expect(new TextDecoder().decode((await fastReader.read()).value)).toBe(": connected\n\n");

  durableEvents = [event(1), event(2)];
  for (const subscriber of subscribers.values()) {
    await subscriber(durableEvents);
  }
  const fastEvents = await readSessionEvents(fastReader, 1);

  // The non-reading connection cannot hold up a sibling subscription.
  expect(fastEvents.map((candidate) => candidate.sequence)).toEqual([1]);
  expect(fastEvents[0]?.payload).toMatchObject({
    text: "12",
    coalescedUntil: 2,
  });
  expect(released).toEqual([]);

  await waitFor(() => released.length === 1);
  expect(subscribers.size).toBe(1);
  expect(stalledObservations).toContainEqual({
    reason: "stall_timeout",
    desiredSize: 0,
    queuedFrames: 1,
    queuedBytes: expect.any(Number),
  });
  expect(counters.map((counter) => counter.labels)).toContainEqual({
    stream: "session",
    reason: "desired_size_non_positive",
  });
  expect(counters.map((counter) => counter.labels)).toContainEqual({
    stream: "session",
    reason: "stall_timeout",
  });
  expect(
    counters.filter((counter) => counter.name === "opengeni_sse_delivery_bound_events_total")
      .length,
  ).toBeGreaterThanOrEqual(2);
  expect(counters.map((counter) => counter.name)).toContain("opengeni_sse_connections_total");
  expect(gauges).toContainEqual(
    expect.objectContaining({
      name: "opengeni_sse_connections_active",
      labels: { stream: "session" },
      value: 2,
    }),
  );

  // Each initial connection reads one replay page. The two-event live cursor
  // causes one compact durable-range read per connection, and the stalled connection
  // performs no further row fetch while waiting for a consumer pull.
  expect(durableReads).toEqual([
    { after: 0, limit: 100 },
    { after: 0, limit: 100 },
    { after: 0, limit: 2 },
    { after: 0, limit: 2 },
  ]);
  const stalledReader = stalled.body!.getReader();
  await expect(stalledReader.read()).rejects.toBeInstanceOf(TypeError);

  // The stalled browser never advanced its durable cursor. A fresh connection
  // resumes after 0 and gets the complete durable range exactly once.
  const resumed = await sseSessionStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    { stallTimeoutMs: 50 },
  );
  const resumedReader = resumed.body!.getReader();
  const resumedEvents = await readSessionEvents(resumedReader, 1);
  expect(resumedEvents.map((candidate) => candidate.sequence)).toEqual([1]);
  expect(resumedEvents[0]?.payload).toMatchObject({
    text: "12",
    coalescedUntil: 2,
  });

  await resumedReader.cancel();
  await fastReader.cancel();
  expect(released).toHaveLength(3);
  expect(gauges.at(-1)).toMatchObject({
    name: "opengeni_sse_connections_active",
    labels: { stream: "session" },
    value: 0,
  });
});

test("session SSE coalesces long durable delta runs before they reach the browser", async () => {
  durableEvents = Array.from({ length: 250 }, (_, index) => event(index + 1));
  durableReads.length = 0;
  const response = await sseSessionStream(
    fakeDb as never,
    sessionEventBus({ subscribe: async () => () => {} }),
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    { stallTimeoutMs: 100 },
  );
  const reader = response.body!.getReader();
  const replayed = await readSessionEvents(reader, 3);

  expect(replayed.map((candidate) => candidate.sequence)).toEqual([1, 101, 201]);
  expect(replayed.map((candidate) => (candidate.payload as any).coalescedUntil)).toEqual([
    100, 200, 250,
  ]);
  expect(durableReads).toEqual([
    { after: 0, limit: 100 },
    { after: 100, limit: 100 },
    { after: 200, limit: 100 },
  ]);
  await reader.cancel();
});

test("an open session stream reconciles a quarantine title event from durable fanout", async () => {
  durableEvents = [];
  durableReads.length = 0;
  let subscriber: ((events: SessionEvent[]) => void | Promise<void>) | null = null;
  const response = await sseSessionStream(
    fakeDb as never,
    sessionEventBus({
      subscribe: async (
        _workspaceId: string,
        _sessionId: string,
        onEvents: (events: SessionEvent[]) => void | Promise<void>,
      ) => {
        subscriber = onEvents;
        return () => {};
      },
    }),
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    { heartbeatIntervalMs: 1_000, stallTimeoutMs: 100 },
  );
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(": connected\n\n");

  durableEvents = [titleEvent(1, "New conversation")];
  await subscriber?.(durableEvents);
  const [quarantineEvent] = await readSessionEvents(reader, 1);
  expect(quarantineEvent).toMatchObject({
    sequence: 1,
    type: "session.title_set",
    payload: { title: "New conversation", source: "agent" },
  });
  expect(durableReads).toEqual([
    { after: 0, limit: 100 },
    { after: 0, limit: 1 },
  ]);
  await reader.cancel();
});

test("an open session stream catches up after an accepted embedding publish while its subscriber is offline", async () => {
  durableEvents = [];
  durableReads.length = 0;
  let reconnect: ((generation: number) => void) | null = null;
  let reconnectReleased = 0;
  let subscriberConnected = true;
  let subscriber: ((events: SessionEvent[]) => void | Promise<void>) | null = null;
  const publish = mock(async (_workspaceId: string, _sessionId: string, events: SessionEvent[]) => {
    if (subscriberConnected) await subscriber?.(events);
  });
  const bus = sessionEventBus(
    {
      publish,
      subscribe: async (
        _workspaceId: string,
        _sessionId: string,
        listener: (events: SessionEvent[]) => void | Promise<void>,
      ) => {
        subscriber = listener;
        return () => {
          subscriber = null;
        };
      },
    },
    (listener) => {
      reconnect = listener;
      return () => {
        reconnectReleased += 1;
      };
    },
  );
  const response = await sseSessionStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    { heartbeatIntervalMs: 1_000, stallTimeoutMs: 100 },
  );
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(": connected\n\n");

  // Core NATS drops publications while this subscriber is disconnected. The
  // durable row exists, but no session-event notification reaches the stream.
  durableEvents = [titleEvent(1, "New conversation")];
  subscriberConnected = false;
  await bus.publish(WORKSPACE_ID, SESSION_ID, durableEvents);
  expect(publish).toHaveBeenCalledTimes(1);
  subscriberConnected = true;
  reconnect?.(1);
  const [quarantineEvent] = await readSessionEvents(reader, 1);
  expect(quarantineEvent).toMatchObject({
    sequence: 1,
    type: "session.title_set",
    payload: { title: "New conversation", source: "agent" },
  });
  expect(durableReads).toEqual([
    { after: 0, limit: 100 },
    { after: 0, limit: 100 },
  ]);

  // A duplicate notification for the same transport generation and the normal
  // heartbeat both remain read-free.
  reconnect?.(1);
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(": heartbeat\n\n");
  // Explicit continuation proves the durable snapshot is exhausted. A short
  // page alone would not; no extra EOF probe or heartbeat read is needed.
  expect(durableReads).toHaveLength(2);

  await reader.cancel();
  expect(reconnectReleased).toBe(1);
});

test("idle session stream count does not multiply durable reads on heartbeat", async () => {
  durableEvents = [];
  durableReads.length = 0;
  const streamCount = 24;
  const responses = await Promise.all(
    Array.from({ length: streamCount }, () =>
      sseSessionStream(
        fakeDb as never,
        sessionEventBus({ subscribe: async () => () => {} }),
        WORKSPACE_ID,
        SESSION_ID,
        0,
        new AbortController().signal,
        { heartbeatIntervalMs: 1_000, stallTimeoutMs: 100 },
      ),
    ),
  );
  const readers = responses.map((response) => response.body!.getReader());
  const connected = await Promise.all(readers.map(async (reader) => await reader.read()));
  expect(connected.map((frame) => new TextDecoder().decode(frame.value))).toEqual(
    Array.from({ length: streamCount }, () => ": connected\n\n"),
  );
  expect(durableReads).toHaveLength(streamCount);

  const heartbeats = await Promise.all(readers.map(async (reader) => await reader.read()));
  expect(heartbeats.map((frame) => new TextDecoder().decode(frame.value))).toEqual(
    Array.from({ length: streamCount }, () => ": heartbeat\n\n"),
  );
  expect(durableReads).toHaveLength(streamCount);

  await Promise.all(readers.map(async (reader) => await reader.cancel()));
});

test("a session stream closes cleanly before its first frame when host authorization is revoked", async () => {
  durableEvents = [];
  durableReads.length = 0;
  let released = 0;
  let reauthorizations = 0;
  const bus = sessionEventBus({
    subscribe: async () => () => {
      released += 1;
    },
  });
  const response = await sseSessionStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    {
      reauthorizeAfterMs: 1_000,
      reauthorize: async () => {
        reauthorizations += 1;
        throw new Error("host revoked the session");
      },
    },
  );
  const reader = response.body!.getReader();
  await expect(reader.read()).resolves.toEqual({
    done: true,
    value: undefined,
  });
  expect(reauthorizations).toBe(1);
  expect(released).toBe(1);
});

test("rechecks current authority and closes before a live event after revocation", async () => {
  durableEvents = [];
  durableReads.length = 0;
  let allowed = true;
  let publish: ((events: SessionEvent[]) => void) | null = null;
  const bus = sessionEventBus({
    subscribe: async (
      _workspaceId: string,
      _sessionId: string,
      listener: (events: SessionEvent[]) => void,
    ) => {
      publish = listener;
      return () => {};
    },
  });
  const response = await sseSessionStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    {
      reauthorize: async () => {
        if (!allowed) throw new Error("membership revoked");
      },
    },
  );
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(": connected\n\n");
  allowed = false;
  durableEvents = [event(1)];
  publish?.([event(1)]);
  await expect(reader.read()).resolves.toEqual({
    done: true,
    value: undefined,
  });
});

test("emits the selected actor epoch and closes before a cross-tab actor event", async () => {
  durableEvents = [];
  durableReads.length = 0;
  let currentEpoch = "7";
  let publish: ((events: SessionEvent[]) => void) | null = null;
  const bus = sessionEventBus({
    subscribe: async (
      _workspaceId: string,
      _sessionId: string,
      listener: (events: SessionEvent[]) => void,
    ) => {
      publish = listener;
      return () => {};
    },
  });
  const response = await sseSessionStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    {
      actorEpoch: "7",
      reauthorize: async () => {
        if (currentEpoch !== "7") throw new Error("selected actor changed in another tab");
      },
    },
  );
  expect(response.headers.get("x-opengeni-actor-epoch")).toBe("7");
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(": connected\n\n");
  currentEpoch = "8";
  durableEvents = [event(1)];
  publish?.([event(1)]);
  await expect(reader.read()).resolves.toEqual({
    done: true,
    value: undefined,
  });
});

test("every long-lived SSE surface closes when its current workspace authority is revoked", async () => {
  durableEvents = [];
  durableControlEvents = [];
  interactionRevisionState = { revision: 0, updatedAt: null };
  const bus = sessionEventBus({
    subscribe: async () => () => {},
    subscribeWorkspaceControl: async () => () => {},
  });
  const revoked = () => ({
    reauthorizeAfterMs: 1_000,
    reauthorize: async () => {
      throw new Error("workspace membership revoked");
    },
  });
  const signal = () => new AbortController().signal;
  const responses = await Promise.all([
    sseSessionStream(fakeDb as never, bus, WORKSPACE_ID, SESSION_ID, 0, signal(), revoked()),
    sseWorkspaceControlStream(fakeDb as never, bus, WORKSPACE_ID, 0, signal(), {
      ...allControl,
      ...revoked(),
    }),
    sseWorkspaceInteractionRevisionStream(
      fakeDb as never,
      "00000000-0000-4000-8000-000000000010",
      WORKSPACE_ID,
      0,
      signal(),
      { ...revoked(), pollIntervalMs: 100 },
    ),
    sseWorkspaceLiveStream(
      fakeDb as never,
      bus,
      "00000000-0000-4000-8000-000000000010",
      WORKSPACE_ID,
      0,
      0,
      signal(),
      { ...allControl, ...revoked(), pollIntervalMs: 100 },
    ),
  ]);
  for (const response of responses) {
    expect(response.headers.get("connection")).toBe("close");
  }
  const readers = responses.map((response) => response.body!.getReader());
  await Promise.all(
    readers.map(async (reader) => {
      await expect(reader.read()).resolves.toEqual({
        done: true,
        value: undefined,
      });
    }),
  );
});

test("workspace-control SSE uses the same one-frame stall bound", async () => {
  durableControlEvents = [controlEvent(1), controlEvent(2)];
  durableControlReads.length = 0;
  let released = 0;
  const observations: Array<{
    reason: string;
    queuedFrames: number;
    queuedBytes: number;
  }> = [];
  const bus = {
    subscribeWorkspaceControl: async () => () => {
      released += 1;
    },
  } as unknown as EventBus;
  const response = await sseWorkspaceControlStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    0,
    new AbortController().signal,
    {
      ...allControl,
      stallTimeoutMs: 20,
      onObservation: (observation) => observations.push(observation),
    },
  );

  await waitFor(() => released === 1);
  expect(durableControlReads).toEqual([{ after: 0, limit: 100 }]);
  expect(observations).toContainEqual({
    reason: "stall_timeout",
    desiredSize: 0,
    queuedFrames: 1,
    queuedBytes: expect.any(Number),
  });
  await expect(response.body!.getReader().read()).rejects.toBeInstanceOf(TypeError);
});

test("workspace-control replay bounds a poison row and reconnect advances past it", async () => {
  durableControlEvents = [
    {
      ...controlEvent(1),
      reason: `HEAD-${"🙂".repeat(600_000)}-TAIL`,
      actor: `actor-${"界".repeat(300_000)}`,
    },
    controlEvent(2),
  ];
  durableControlReads.length = 0;
  const bus = {
    subscribeWorkspaceControl: async () => () => {},
  } as unknown as EventBus;
  const response = await sseWorkspaceControlStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    0,
    new AbortController().signal,
    { ...allControl, stallTimeoutMs: 100 },
  );
  const reader = response.body!.getReader();
  const replayed = await readControlEvents(reader, 2);

  expect(replayed.map((candidate) => candidate.sequence)).toEqual([1, 2]);
  expect(replayed[0]?.truncation).toMatchObject({
    surface: "sse_legacy_guard",
    fullEvidence: { available: false, reason: "not_retained" },
  });
  expect(replayed[1]?.truncation).toBeUndefined();
  expect(durableControlReads).toEqual([{ after: 0, limit: 100 }]);
  await reader.cancel();

  const resumed = await sseWorkspaceControlStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    1,
    new AbortController().signal,
    { ...allControl, stallTimeoutMs: 100 },
  );
  const resumedReader = resumed.body!.getReader();
  const resumedEvents = await readControlEvents(resumedReader, 1);
  expect(resumedEvents.map((candidate) => candidate.sequence)).toEqual([2]);
  expect(durableControlReads.at(-1)).toEqual({ after: 1, limit: 100 });
  await resumedReader.cancel();
});

test("workspace-control SSE accepts a migration-created sparse first revision", async () => {
  durableControlEvents = [controlEvent(7)];
  durableControlReads.length = 0;
  const bus = {
    subscribeWorkspaceControl: async () => () => {},
  } as unknown as EventBus;
  const response = await sseWorkspaceControlStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    0,
    new AbortController().signal,
    { ...allControl, stallTimeoutMs: 100 },
  );
  const reader = response.body!.getReader();

  expect((await readControlEvents(reader, 1)).map((candidate) => candidate.sequence)).toEqual([7]);
  expect(durableControlReads).toEqual([
    { after: 0, limit: 100 },
    { after: 0, limit: 7 },
  ]);
  await reader.cancel();
});

test("workspace-control SSE reconnects across a legitimate sparse revision gap", async () => {
  durableControlEvents = [controlEvent(1), controlEvent(7)];
  durableControlReads.length = 0;
  const bus = {
    subscribeWorkspaceControl: async () => () => {},
  } as unknown as EventBus;
  const response = await sseWorkspaceControlStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    0,
    new AbortController().signal,
    { ...allControl, stallTimeoutMs: 100 },
  );
  const reader = response.body!.getReader();

  expect((await readControlEvents(reader, 2)).map((candidate) => candidate.sequence)).toEqual([
    1, 7,
  ]);
  expect(durableControlReads).toEqual([
    { after: 0, limit: 100 },
    { after: 1, limit: 6 },
  ]);
  await reader.cancel();
});

test("workspace-control SSE catches up a dropped tail when the bus recovers", async () => {
  // Core NATS drops control events while a route between servers is down (or
  // this process is disconnected). With no later event to expose the gap, the
  // stream must catch up from Postgres on the bus's recovery signal.
  durableControlEvents = [controlEvent(1)];
  durableControlReads.length = 0;
  let recover: ((generation: number) => void) | null = null;
  let recoveryReleased = 0;
  const bus = sessionEventBus({ subscribeWorkspaceControl: async () => () => {} }, (listener) => {
    recover = listener;
    return () => {
      recoveryReleased += 1;
    };
  });
  const response = await sseWorkspaceControlStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    0,
    new AbortController().signal,
    { ...allControl, heartbeatIntervalMs: 1_000, stallTimeoutMs: 100 },
  );
  const reader = response.body!.getReader();
  expect((await readControlEvents(reader, 1)).map((entry) => entry.sequence)).toEqual([1]);

  durableControlEvents = [controlEvent(1), controlEvent(2), controlEvent(3)];
  recover!(1);
  expect((await readControlEvents(reader, 2)).map((entry) => entry.sequence)).toEqual([2, 3]);
  expect(durableControlReads).toEqual([
    { after: 0, limit: 100 },
    { after: 1, limit: 100 },
    { after: 1, limit: 2 },
  ]);

  // A repeated generation reads nothing; a recovery with nothing new reads once.
  recover!(1);
  recover!(2);
  await waitFor(() => durableControlReads.length === 4);
  expect(durableControlReads.at(-1)).toEqual({ after: 3, limit: 100 });
  await Bun.sleep(20);
  expect(durableControlReads).toHaveLength(4);

  await reader.cancel();
  expect(recoveryReleased).toBe(1);
});

test("workspace-control recovery waits for bootstrap, and a burst during a catch-up runs once more", async () => {
  durableControlEvents = [controlEvent(1)];
  durableControlReads.length = 0;
  let recover: ((generation: number) => void) | null = null;
  const bus = sessionEventBus({ subscribeWorkspaceControl: async () => () => {} }, (listener) => {
    recover = listener;
    return () => {};
  });
  let openGate = () => {};
  controlReadGate = new Promise<void>((resolve) => (openGate = resolve));
  try {
    const response = await sseWorkspaceControlStream(
      fakeDb as never,
      bus,
      WORKSPACE_ID,
      0,
      new AbortController().signal,
      { ...allControl, heartbeatIntervalMs: 1_000, stallTimeoutMs: 100 },
    );
    const reader = response.body!.getReader();
    // A recovery during the bootstrap replay does not read alongside it...
    await waitFor(() => durableControlReads.length === 1);
    recover!(1);
    await Bun.sleep(20);
    expect(durableControlReads).toEqual([{ after: 0, limit: 100 }]);
    controlReadGate = null;
    openGate();
    expect((await readControlEvents(reader, 1)).map((entry) => entry.sequence)).toEqual([1]);
    // Keep reading, so delivery is never held back by the test.
    const nextEvent = readControlEvents(reader, 1);
    // ...it runs once, after bootstrap.
    await waitFor(() => durableControlReads.length === 2);
    expect(durableControlReads[1]).toEqual({ after: 1, limit: 100 });

    // Recoveries while a catch-up is reading merge into one more pass.
    controlReadGate = new Promise<void>((resolve) => (openGate = resolve));
    recover!(2);
    await waitFor(() => durableControlReads.length === 3);
    recover!(3);
    recover!(4);
    await Bun.sleep(20);
    expect(durableControlReads).toHaveLength(3);
    durableControlEvents = [controlEvent(1), controlEvent(2)];
    controlReadGate = null;
    openGate();
    expect((await nextEvent).map((entry) => entry.sequence)).toEqual([2]);
    await waitFor(() => durableControlReads.length === 4);
    await Bun.sleep(30);
    // The blocked pass delivered event 2; recoveries 3 and 4 made one more.
    expect(durableControlReads).toEqual([
      { after: 0, limit: 100 },
      { after: 1, limit: 100 },
      { after: 1, limit: 100 },
      { after: 2, limit: 100 },
    ]);
    await reader.cancel();
  } finally {
    controlReadGate = null;
    openGate();
  }
});

test("a recovery wave across many streams reads at most SSE_RECOVERY_READ_CONCURRENCY at once", async () => {
  durableControlEvents = [controlEvent(1)];
  durableControlReads.length = 0;
  const listeners: Array<(generation: number) => void> = [];
  const bus = sessionEventBus({ subscribeWorkspaceControl: async () => () => {} }, (listener) => {
    listeners.push(listener);
    return () => {};
  });
  const streams = 10;
  const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
  const nextEvents: Array<Promise<WorkspaceControlEvent[]>> = [];
  for (let index = 0; index < streams; index += 1) {
    const response = await sseWorkspaceControlStream(
      fakeDb as never,
      bus,
      WORKSPACE_ID,
      0,
      new AbortController().signal,
      { ...allControl, heartbeatIntervalMs: 1_000, stallTimeoutMs: 1_000 },
    );
    const reader = response.body!.getReader();
    expect((await readControlEvents(reader, 1)).map((entry) => entry.sequence)).toEqual([1]);
    readers.push(reader);
    nextEvents.push(readControlEvents(reader, 1));
  }
  await waitFor(() => durableControlReads.length === streams);
  let openGate = () => {};
  controlReadGate = new Promise<void>((resolve) => (openGate = resolve));
  try {
    for (const listener of listeners) listener(1);
    await waitFor(() => durableControlReads.length === streams + SSE_RECOVERY_READ_CONCURRENCY);
    await Bun.sleep(30);
    // The rest wait for a slot instead of queueing on the database pool.
    expect(durableControlReads).toHaveLength(streams + SSE_RECOVERY_READ_CONCURRENCY);
    // A queued stream that closes meanwhile gives up its read.
    const closed = readers.slice(SSE_RECOVERY_READ_CONCURRENCY);
    for (const reader of closed) await reader.cancel();
    durableControlEvents = [controlEvent(1), controlEvent(2)];
    controlReadGate = null;
    openGate();
    for (const next of nextEvents.slice(0, SSE_RECOVERY_READ_CONCURRENCY)) {
      expect((await next).map((entry) => entry.sequence)).toEqual([2]);
    }
    await Bun.sleep(30);
    expect(durableControlReads).toHaveLength(streams + SSE_RECOVERY_READ_CONCURRENCY);
  } finally {
    controlReadGate = null;
    openGate();
    for (const reader of readers) await reader.cancel();
  }
});

test("workspace-control live fanout rechecks durable actor visibility and never forwards a private bus payload", async () => {
  durableControlEvents = [];
  let publish: ((event: WorkspaceControlEvent) => void) | undefined;
  const bus = {
    subscribeWorkspaceControl: async (
      _workspaceId: string,
      listener: (event: WorkspaceControlEvent) => void,
    ) => {
      publish = listener;
      return () => {};
    },
  } as unknown as EventBus;
  const response = await sseWorkspaceControlStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    0,
    new AbortController().signal,
    { ...allControl, stallTimeoutMs: 1_000 },
  );
  const reader = response.body!.getReader();
  await waitFor(() => publish !== undefined);
  publish!({ ...controlEvent(1), reason: "Private visitor content", actor: "guest-secret" });
  durableControlEvents = [controlEvent(2)];
  publish!(controlEvent(2));
  const received = await readControlEvents(reader, 1);
  expect(received.map((entry) => entry.sequence)).toEqual([2]);
  expect(JSON.stringify(received)).not.toContain("Private visitor content");
  expect(JSON.stringify(received)).not.toContain("guest-secret");
  await reader.cancel();
});

test("a live subscription that ends under an open stream fails it retryably for durable replay", async () => {
  durableEvents = [event(1)];
  durableReads.length = 0;
  durableControlEvents = [controlEvent(1)];
  durableControlReads.length = 0;
  const sessionTerminations: Array<(error: unknown) => void> = [];
  let sessionReleased = 0;
  const sessionResponse = await sseSessionStream(
    fakeDb as never,
    sessionEventBus({
      subscribe: async (
        _workspaceId: string,
        _sessionId: string,
        _onEvents: unknown,
        options?: { onTerminated?: (error: unknown) => void },
      ) => {
        if (options?.onTerminated) sessionTerminations.push(options.onTerminated);
        return () => {
          sessionReleased += 1;
        };
      },
    }),
    WORKSPACE_ID,
    SESSION_ID,
    0,
    new AbortController().signal,
    { heartbeatIntervalMs: 1_000, stallTimeoutMs: 1_000 },
  );
  const sessionReader = sessionResponse.body!.getReader();
  expect(
    (await readSessionEvents(sessionReader, 1)).map((candidate) => candidate.sequence),
  ).toEqual([1]);
  expect(sessionTerminations).toHaveLength(1);
  sessionTerminations[0]!(Object.assign(new Error("permissions violation"), { code: "PERM" }));
  // The heartbeat-only stream would otherwise stay open while receiving
  // nothing; the retryable failure makes the client reconnect and replay.
  const sessionFailure = await readUntilFailure(sessionReader);
  expect(sessionFailure).toBeInstanceOf(TypeError);
  expect((sessionFailure as Error).message).toBe("session live fanout subscription ended");
  expect(sessionReleased).toBe(1);

  const controlTerminations: Array<(error: unknown) => void> = [];
  let controlReleased = 0;
  const controlResponse = await sseWorkspaceControlStream(
    fakeDb as never,
    {
      subscribeWorkspaceControl: async (
        _workspaceId: string,
        _onEvent: unknown,
        options?: { onTerminated?: (error: unknown) => void },
      ) => {
        if (options?.onTerminated) controlTerminations.push(options.onTerminated);
        return () => {
          controlReleased += 1;
        };
      },
    } as unknown as EventBus,
    WORKSPACE_ID,
    0,
    new AbortController().signal,
    { ...allControl, heartbeatIntervalMs: 1_000, stallTimeoutMs: 1_000 },
  );
  const controlReader = controlResponse.body!.getReader();
  expect(
    (await readControlEvents(controlReader, 1)).map((candidate) => candidate.sequence),
  ).toEqual([1]);
  expect(controlTerminations).toHaveLength(1);
  controlTerminations[0]!(new Error("subscription closed"));
  const controlFailure = await readUntilFailure(controlReader);
  expect(controlFailure).toBeInstanceOf(TypeError);
  expect((controlFailure as Error).message).toBe("workspace control live subscription ended");
  expect(controlReleased).toBe(1);
});

async function readUntilFailure(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<unknown> {
  for (;;) {
    try {
      const { done } = await reader.read();
      if (done) return null;
    } catch (error) {
      return error;
    }
  }
}

async function readSequences(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  count: number,
): Promise<number[]> {
  const sequences: number[] = [];
  const decoder = new TextDecoder();
  while (sequences.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    const data = decoder
      .decode(value)
      .split("\n")
      .find((line) => line.startsWith("data: "))
      ?.slice("data: ".length);
    if (data) sequences.push((JSON.parse(data) as SessionEvent).sequence);
  }
  return sequences;
}

async function readSessionEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  count: number,
): Promise<SessionEvent[]> {
  const events: SessionEvent[] = [];
  const decoder = new TextDecoder();
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    const data = decoder
      .decode(value)
      .split("\n")
      .find((line) => line.startsWith("data: "))
      ?.slice("data: ".length);
    if (data) events.push(JSON.parse(data) as SessionEvent);
  }
  return events;
}

test("workspace-control streams omit chat events the reader cannot see and still advance", async () => {
  const hiddenChat = "44444444-4444-4444-8444-444444444444";
  const privateEvent = (sequence: number): WorkspaceControlEvent => ({
    ...controlEvent(sequence),
    scope: "session",
    rootSessionId: hiddenChat,
    reason: "private reason",
  });
  const onlyWorkspace = {
    visibleControlEvents: async (events: readonly WorkspaceControlEvent[]) =>
      events.filter((candidate) => candidate.scope === "workspace"),
  };
  durableControlEvents = [privateEvent(1), controlEvent(2), privateEvent(3)];
  const bus = {
    subscribeWorkspaceControl: async () => () => {},
  } as unknown as EventBus;
  const response = await sseWorkspaceControlStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    0,
    new AbortController().signal,
    { ...onlyWorkspace, stallTimeoutMs: 100 },
  );
  const reader = response.body!.getReader();
  expect((await readControlEvents(reader, 1)).map((candidate) => candidate.sequence)).toEqual([2]);
  await reader.cancel();

  const batch = await sseWorkspaceControlStream(
    fakeDb as never,
    bus,
    WORKSPACE_ID,
    0,
    new AbortController().signal,
    { ...onlyWorkspace, ...browserSseDeliveryOptions("http1-bounded") },
  );
  const body = await batch.text();
  expect(body).not.toContain(hiddenChat);
  expect(body).not.toContain("private reason");
  expect(body).toContain('"sequence":2');
  expect(body).toContain(
    `data: {"type":"workspace.control.cursor","workspaceId":"${WORKSPACE_ID}","sequence":3}`,
  );
});

async function readControlEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  count: number,
): Promise<WorkspaceControlEvent[]> {
  const events: WorkspaceControlEvent[] = [];
  const decoder = new TextDecoder();
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    const data = decoder
      .decode(value)
      .split("\n")
      .find((line) => line.startsWith("data: "))
      ?.slice("data: ".length);
    if (data) events.push(JSON.parse(data) as WorkspaceControlEvent);
  }
  return events;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for SSE test condition");
    await Bun.sleep(1);
  }
}

function controlEvent(sequence: number): WorkspaceControlEvent {
  return {
    id: `33333333-3333-4333-8333-${String(sequence).padStart(12, "0")}`,
    workspaceId: WORKSPACE_ID,
    sequence,
    revision: sequence,
    type: "workspace.control.changed",
    scope: "workspace",
    rootSessionId: null,
    action: sequence % 2 === 0 ? "resume" : "pause",
    automatic: false,
    reason: null,
    actor: "sse-bounds-test",
    occurredAt: "2026-07-19T00:00:00.000Z",
  };
}
