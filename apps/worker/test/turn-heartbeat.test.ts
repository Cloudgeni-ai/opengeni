import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  RUNNING_TURN_CHECK_INTERVAL_MS,
  TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS,
  TURN_ACTIVITY_HEARTBEAT_INTERVAL_MS,
} from "@opengeni/core";
import type { SessionEvent } from "@opengeni/contracts";
import type { EventBus } from "@opengeni/events";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import type { Context } from "@temporalio/activity";
import { shareSessionLiveEvents } from "../src/activities/session-live-events";
import type { RunningTurnChecks } from "../src/activities/running-turn-checks";
import { createTurnHeartbeat } from "../src/activities/turn-heartbeat";

const FAST = TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS;
/** The rate of a turn no shared check vouches for. */
const SLOW = RUNNING_TURN_CHECK_INTERVAL_MS;
const ALIVE = TURN_ACTIVITY_HEARTBEAT_INTERVAL_MS;
const ids = { workspaceId: "ws", sessionId: "session", attemptId: "attempt" };

const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

/** A heartbeat on a hand-driven clock, counting the beats sent to the engine. */
function harness(options: { timeoutMs?: number } = {}) {
  let clock = 0;
  let tick: (() => void) | undefined;
  let timers = 0;
  const interval = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
    ms?: number,
  ) => {
    expect(ms).toBe(FAST);
    timers += 1;
    tick = callback;
    return { unref() {} };
  }) as unknown as typeof setInterval);
  const clear = spyOn(globalThis, "clearInterval").mockImplementation((() => {
    tick = undefined;
  }) as unknown as typeof clearInterval);
  restores.push(
    () => interval.mockRestore(),
    () => clear.mockRestore(),
  );
  const controller = new AbortController();
  const beats: Array<{ at: number; details: Record<string, unknown> }> = [];
  const context = {
    cancellationSignal: controller.signal,
    info: { heartbeatTimeoutMs: options.timeoutMs },
    heartbeat: (details: Record<string, unknown>) => beats.push({ at: clock, details }),
  } as unknown as Context;
  const heartbeat = createTurnHeartbeat(context, { now: () => clock });
  return {
    heartbeat,
    beats,
    cancel: () => controller.abort(new Error("cancelled")),
    timers: () => timers,
    ticking: () => tick !== undefined,
    /** Beats sent while this much time passes. */
    pass(ms: number): number {
      const before = beats.length;
      for (const end = clock + ms; clock < end;) {
        clock += FAST;
        tick?.();
      }
      return beats.length - before;
    },
  };
}

function interruption(type: string, turnAttemptId: string | null = ids.attemptId): SessionEvent {
  return { type, turnAttemptId } as unknown as SessionEvent;
}

async function listening(options: { timeoutMs?: number } = {}) {
  const bus = new MemoryEventBus();
  const h = harness(options);
  h.heartbeat.run({ phase: "running" });
  await h.heartbeat.listen(
    shareSessionLiveEvents(bus, ids.workspaceId, ids.sessionId),
    ids.attemptId,
  );
  return {
    bus,
    publish: (e: SessionEvent) => bus.publish(ids.workspaceId, ids.sessionId, [e]),
    ...h,
  };
}

/** A shared check driven by hand. */
function sharedCheck() {
  const state = { current: true, closed: false, ended: () => {} };
  return {
    state,
    checks: {
      watch: (_turn: unknown, listener: { onEnded?: () => void }) => {
        state.ended = () => {
          state.current = false;
          listener.onEnded?.();
        };
        return { current: () => state.current, close: () => (state.closed = true) };
      },
    } as unknown as RunningTurnChecks,
  };
}

describe("turn heartbeat", () => {
  test("only shows it is alive while live events and the shared check both watch", async () => {
    const h = await listening({ timeoutMs: 120_000 });
    const { state, checks } = sharedCheck();
    h.heartbeat.checkWith(checks, { accountId: "account", ...ids });
    h.pass(30_000);
    expect(h.pass(120_000)).toBe(120_000 / ALIVE);

    // An announcement is still answered at once.
    const before = h.beats.length;
    await h.publish(interruption("turn.superseded"));
    expect(h.beats.length).toBe(before + 1);
    expect(h.pass(3_000)).toBe(3_000 / FAST);
    h.pass(60_000);
    expect(h.pass(120_000)).toBe(120_000 / ALIVE);

    // A check that fails or stalls hands its part back to the heartbeat.
    state.current = false;
    h.pass(SLOW);
    expect(h.pass(30_000)).toBe(30_000 / SLOW);

    h.heartbeat.close();
    expect(state.closed).toBe(true);
  });

  test("beats at once and fast when the shared check finds the turn ended", async () => {
    const h = await listening({ timeoutMs: 120_000 });
    const { state, checks } = sharedCheck();
    h.heartbeat.checkWith(checks, { accountId: "account", ...ids });
    h.pass(60_000);
    const before = h.beats.length;
    state.ended();
    expect(h.beats.length).toBe(before + 1);
    expect(h.pass(3_000)).toBe(3_000 / FAST);
  });

  test("beats fast until live events are connected, then slowly", async () => {
    const h = harness();
    h.heartbeat.run({ phase: "starting" });
    expect(h.pass(3_000)).toBe(3_000 / FAST);
    const bus = new MemoryEventBus();
    await h.heartbeat.listen(
      shareSessionLiveEvents(bus, ids.workspaceId, ids.sessionId),
      ids.attemptId,
    );
    // A decision published while the subscription opened is still caught.
    expect(h.pass(4_500)).toBe(4_500 / FAST);
    h.pass(SLOW);
    expect(h.pass(30_000)).toBe(30_000 / SLOW);
  });

  test.each(["turn.cancelled", "turn.superseded", "turn.recovery.requested"])(
    "beats at once on %s and fast until the cancellation arrives",
    async (type) => {
      const h = await listening();
      h.pass(30_000);
      const before = h.beats.length;
      await h.publish(interruption(type));
      expect(h.beats.length).toBe(before + 1);
      expect(h.pass(3_000)).toBe(3_000 / FAST);
      h.cancel();
      expect(h.pass(30_000)).toBeLessThanOrEqual(30_000 / SLOW + 1);
    },
  );

  test("returns to the slow rate when no cancellation follows", async () => {
    const h = await listening();
    await h.publish(interruption("turn.recovery.requested"));
    h.pass(33_000);
    expect(h.pass(30_000)).toBe(30_000 / SLOW);
  });

  test("ignores other events and other attempts, but not an event without its attempt", async () => {
    const h = await listening();
    h.pass(30_000);
    const before = h.beats.length;
    await h.publish(interruption("turn.cancelled", "another-attempt"));
    await h.publish(interruption("agent.message.delta"));
    expect(h.beats.length).toBe(before);
    await h.publish(interruption("turn.cancelled", null));
    expect(h.beats.length).toBe(before + 1);
  });

  test("a lost announcement delays the next beat by one slow interval at most", async () => {
    const h = await listening();
    h.pass(30_000);
    const last = h.beats.at(-1)!.at;
    h.pass(SLOW);
    expect(h.beats.at(-1)!.at - last).toBeLessThanOrEqual(SLOW);
  });

  test("beats at once when the bus recovers", async () => {
    const h = await listening();
    h.pass(30_000);
    const before = h.beats.length;
    h.bus.emitSessionEventRecovery();
    expect(h.beats.length).toBe(before + 1);
    expect(h.pass(4_500)).toBe(4_500 / FAST);
  });

  test("a short heartbeat timeout still sees at least three beats", async () => {
    const h = await listening({ timeoutMs: 4_500 });
    h.pass(30_000);
    expect(h.pass(4_500)).toBe(3);
    const usual = await listening({ timeoutMs: 120_000 });
    usual.pass(30_000);
    expect(usual.pass(30_000)).toBe(30_000 / SLOW);
  });

  test("beats fast while the bus is disconnected and after its subscription ended", async () => {
    const bus = new MemoryEventBus();
    let connected = true;
    let end: (() => void) | undefined;
    const flaky = {
      sessionEventDurableFanout: bus.sessionEventDurableFanout,
      isConnected: () => connected,
      subscribe: async (
        _workspaceId: string,
        _sessionId: string,
        _onEvents: unknown,
        options?: { onTerminated?: (error: unknown) => void },
      ) => {
        end = () => options?.onTerminated?.(new Error("ended"));
        return () => undefined;
      },
    } as unknown as EventBus;
    const h = harness();
    h.heartbeat.run({ phase: "running" });
    await h.heartbeat.listen(
      shareSessionLiveEvents(flaky, ids.workspaceId, ids.sessionId),
      ids.attemptId,
    );
    h.pass(30_000);
    connected = false;
    expect(h.pass(3_000)).toBe(3_000 / FAST);
    connected = true;
    h.pass(SLOW);
    expect(h.pass(30_000)).toBe(30_000 / SLOW);
    end!();
    expect(h.pass(3_000)).toBe(3_000 / FAST);
  });

  test("beats at once and fast when a refused write shows the turn ended", async () => {
    const h = await listening();
    h.pass(30_000);
    const before = h.beats.length;
    h.heartbeat.expectCancellation();
    expect(h.beats.length).toBe(before + 1);
    expect(h.pass(3_000)).toBe(3_000 / FAST);
  });

  test("beats fast when its subscription ends while it opens", async () => {
    const h = harness();
    h.heartbeat.run({ phase: "running" });
    await h.heartbeat.listen(
      {
        connected: () => true,
        subscribe: async (_listener, options) => {
          options?.onTerminated?.();
          return () => undefined;
        },
      },
      ids.attemptId,
    );
    h.pass(30_000);
    expect(h.pass(3_000)).toBe(3_000 / FAST);
  });

  test("a subscription that opens after the turn ended is released", async () => {
    const h = harness();
    h.heartbeat.run({ phase: "running" });
    const opened = Promise.withResolvers<void>();
    let released = 0;
    const listen = h.heartbeat.listen(
      {
        connected: () => true,
        subscribe: async () => {
          await opened.promise;
          return () => {
            released += 1;
          };
        },
      },
      ids.attemptId,
    );
    h.heartbeat.close();
    opened.resolve();
    await listen;
    expect(released).toBe(1);
    expect(h.pass(30_000)).toBe(0);
  });

  test("one timer carries every phase, and close ends it for good", async () => {
    const h = await listening();
    const details: Record<string, unknown> = { phase: "claiming" };
    h.heartbeat.run(details);
    details.phase = "running";
    h.pass(SLOW);
    expect(h.beats.at(-1)!.details).toMatchObject({ phase: "running" });
    expect(h.timers()).toBe(1);
    h.heartbeat.stop();
    expect(h.pass(SLOW)).toBe(0);
    h.heartbeat.run(details);
    expect(h.timers()).toBe(2);
    h.heartbeat.close();
    h.heartbeat.run(details);
    const before = h.beats.length;
    h.heartbeat.expectCancellation();
    await h.publish(interruption("turn.cancelled"));
    expect(h.pass(30_000)).toBe(0);
    expect(h.beats.length).toBe(before);
    expect(h.ticking()).toBe(false);
  });
});

describe("shared session live events", () => {
  test("listeners share one bus subscription, released with the last of them", async () => {
    let opened = 0;
    let released = 0;
    let deliver: ((events: SessionEvent[]) => void) | undefined;
    const bus = {
      subscribe: async (_w: string, _s: string, onEvents: (events: SessionEvent[]) => void) => {
        opened += 1;
        deliver = onEvents;
        return () => {
          released += 1;
        };
      },
    } as unknown as EventBus;
    const events = shareSessionLiveEvents(bus, ids.workspaceId, ids.sessionId);
    const seen: string[] = [];
    const [first, second] = await Promise.all([
      events.subscribe(() => seen.push("first")),
      events.subscribe(() => seen.push("second")),
    ]);
    expect(opened).toBe(1);
    deliver!([interruption("turn.cancelled")]);
    first();
    first();
    deliver!([interruption("turn.cancelled")]);
    expect(seen).toEqual(["first", "second", "second"]);
    expect(released).toBe(0);
    second();
    await Promise.resolve();
    expect(released).toBe(1);
    await events.subscribe(() => undefined);
    expect(opened).toBe(2);
  });

  test("a subscription that cannot open fails its listener and is tried again by the next", async () => {
    let fail = true;
    const bus = {
      subscribe: async () => {
        if (fail) throw new Error("no permission");
        return () => undefined;
      },
    } as unknown as EventBus;
    const events = shareSessionLiveEvents(bus, ids.workspaceId, ids.sessionId);
    await expect(events.subscribe(() => undefined)).rejects.toThrow("no permission");
    fail = false;
    await events.subscribe(() => undefined);
  });

  test("a bus that throws at once leaves no listener behind", async () => {
    let fail = true;
    let deliver: ((events: SessionEvent[]) => void) | undefined;
    const bus = {
      subscribe: (_w: string, _s: string, onEvents: (events: SessionEvent[]) => void) => {
        if (fail) throw new Error("closed");
        deliver = onEvents;
        return Promise.resolve(() => undefined);
      },
    } as unknown as EventBus;
    const events = shareSessionLiveEvents(bus, ids.workspaceId, ids.sessionId);
    const seen: string[] = [];
    await expect(events.subscribe(() => seen.push("failed"))).rejects.toThrow("closed");
    fail = false;
    await events.subscribe(() => seen.push("second"));
    deliver!([interruption("turn.cancelled")]);
    expect(seen).toEqual(["second"]);
  });
});
