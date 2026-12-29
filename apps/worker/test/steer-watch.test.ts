import { afterEach, expect, spyOn, test } from "bun:test";
import * as opengeniDb from "@opengeni/db";
import type { SessionEvent } from "@opengeni/contracts";
import { ModelPreemption } from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { startSteerWatch, type SteerWatch } from "../src/activities/agent-turn/steer-watch";
import { shareSessionLiveEvents } from "../src/activities/session-live-events";
import { RunningTurnChecks } from "../src/activities/running-turn-checks";

const ids = {
  accountId: "account-steer-watch",
  workspaceId: "workspace-steer-watch",
  sessionId: "session-steer-watch",
  turnId: "turn-steer-watch",
  attemptId: "attempt-steer-watch",
};
const steerRequested = [{ type: "session.control.steer_requested" }] as unknown as SessionEvent[];

let watch: SteerWatch | null = null;
let restore: (() => void) | null = null;
afterEach(() => {
  watch?.close();
  watch = null;
  restore?.();
  restore = null;
});

async function until(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await Bun.sleep(5);
  }
}

test("a re-armed watch notices a Steer committed while it was tripped, without waiting for the safety recheck", async () => {
  let pending = false;
  const read = spyOn(opengeniDb, "hasPendingSteerForTurn").mockImplementation(async () => pending);
  restore = () => read.mockRestore();
  const bus = new MemoryEventBus();
  const yields: boolean[] = [];
  watch = await startSteerWatch({
    db: {} as opengeniDb.Database,
    events: shareSessionLiveEvents(bus, ids.workspaceId, ids.sessionId),
    checks: null,
    ...ids,
    onPending: (value) => yields.push(value),
  });

  // A Steer trips the watch.
  pending = true;
  await bus.publish(ids.workspaceId, ids.sessionId, steerRequested);
  await until(() => watch!.signal().aborted);
  expect(watch.signal().reason).toBeInstanceOf(ModelPreemption);

  // It is withdrawn, and a new Steer lands while the watch is still tripped:
  // its live event finds the watch already aborted and is not acted on.
  pending = false;
  await bus.publish(ids.workspaceId, ids.sessionId, steerRequested);
  pending = true;
  await bus.publish(ids.workspaceId, ids.sessionId, steerRequested);

  // The turn re-arms after it found no Steer at its boundary. The Steer that
  // is waiting now must cut the next request short at once, not after the
  // ten-second safety recheck.
  watch.rearm();
  await until(() => watch!.signal().aborted, 1_000);
  expect(yields).toEqual([true, false, true]);
});

test("re-arming with no Steer waiting keeps the watch listening", async () => {
  let pending = true;
  const read = spyOn(opengeniDb, "hasPendingSteerForTurn").mockImplementation(async () => pending);
  restore = () => read.mockRestore();
  const bus = new MemoryEventBus();
  watch = await startSteerWatch({
    db: {} as opengeniDb.Database,
    events: shareSessionLiveEvents(bus, ids.workspaceId, ids.sessionId),
    checks: null,
    ...ids,
    onPending: () => {},
  });
  await bus.publish(ids.workspaceId, ids.sessionId, steerRequested);
  await until(() => watch!.signal().aborted);

  pending = false;
  watch.rearm();
  await Bun.sleep(50);
  expect(watch.signal().aborted).toBe(false);
  // The next live Steer event still wakes it.
  pending = true;
  await bus.publish(ids.workspaceId, ids.sessionId, steerRequested);
  await until(() => watch!.signal().aborted);
});

test("a Steer whose live event was dropped is noticed when the bus recovers", async () => {
  let pending = false;
  const read = spyOn(opengeniDb, "hasPendingSteerForTurn").mockImplementation(async () => pending);
  restore = () => read.mockRestore();
  const bus = new MemoryEventBus();
  watch = await startSteerWatch({
    db: {} as opengeniDb.Database,
    events: shareSessionLiveEvents(bus, ids.workspaceId, ids.sessionId),
    checks: null,
    ...ids,
    onPending: () => {},
  });
  // The Steer is durable but its live event never arrived (a broken NATS
  // route drops it without disconnecting anyone).
  pending = true;
  bus.emitSessionEventRecovery();
  await until(() => watch!.signal().aborted, 500);
  expect(watch.signal().reason).toBeInstanceOf(ModelPreemption);

  // A closed watch stops listening for recoveries.
  watch.close();
  const reads = read.mock.calls.length;
  bus.emitSessionEventRecovery();
  await Bun.sleep(10);
  expect(read.mock.calls.length).toBe(reads);
});

test("a possible Steer the shared check sees is read, and nothing else wakes the watch", async () => {
  let pending = false;
  const read = spyOn(opengeniDb, "hasPendingSteerForTurn").mockImplementation(async () => pending);
  const signals = spyOn(opengeniDb, "readRunningTurnSignals").mockImplementation(async () => [
    { attemptId: ids.attemptId, ended: false, mayHaveSteer: pending },
  ]);
  restore = () => {
    read.mockRestore();
    signals.mockRestore();
  };
  const db = {} as opengeniDb.Database;
  const checks = new RunningTurnChecks(db);
  watch = await startSteerWatch({
    db,
    events: shareSessionLiveEvents(new MemoryEventBus(), ids.workspaceId, ids.sessionId),
    checks,
    ...ids,
    onPending: () => {},
  });
  await checks.check();
  expect(read).not.toHaveBeenCalled();

  // The Steer's live event was lost; the exact predicate still decides.
  pending = true;
  await checks.check();
  await until(() => watch!.signal().aborted, 500);
  expect(read).toHaveBeenCalledTimes(1);

  // A closed watch is no longer checked.
  watch.close();
  signals.mockClear();
  await checks.check();
  expect(signals).not.toHaveBeenCalled();
});

test("something that waits but is no Steer is read once per safety interval", async () => {
  const read = spyOn(opengeniDb, "hasPendingSteerForTurn").mockImplementation(async () => false);
  const signals = spyOn(opengeniDb, "readRunningTurnSignals").mockImplementation(async () => [
    { attemptId: ids.attemptId, ended: false, mayHaveSteer: true },
  ]);
  restore = () => {
    read.mockRestore();
    signals.mockRestore();
  };
  const db = {} as opengeniDb.Database;
  const checks = new RunningTurnChecks(db);
  watch = await startSteerWatch({
    db,
    events: shareSessionLiveEvents(new MemoryEventBus(), ids.workspaceId, ids.sessionId),
    checks,
    ...ids,
    onPending: () => {},
  });
  for (let index = 0; index < 3; index += 1) await checks.check();
  expect(read).toHaveBeenCalledTimes(1);
  expect(watch.signal().aborted).toBe(false);
});

test("the safety recheck reads by itself only while the shared check is not up to date", async () => {
  const read = spyOn(opengeniDb, "hasPendingSteerForTurn").mockImplementation(async () => false);
  const realSetTimeout = globalThis.setTimeout;
  let recheck: (() => void) | undefined;
  const timeouts = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: () => void,
    ms?: number,
  ) => {
    if (ms !== 10_000) return realSetTimeout(callback, ms);
    recheck = callback;
    return { unref() {} };
  }) as unknown as typeof setTimeout);
  restore = () => {
    read.mockRestore();
    timeouts.mockRestore();
  };
  let current = true;
  watch = await startSteerWatch({
    db: {} as opengeniDb.Database,
    events: shareSessionLiveEvents(new MemoryEventBus(), ids.workspaceId, ids.sessionId),
    checks: {
      watch: () => ({ current: () => current, close: () => undefined }),
    } as unknown as RunningTurnChecks,
    ...ids,
    onPending: () => {},
  });
  recheck!();
  recheck!();
  expect(read).not.toHaveBeenCalled();
  current = false;
  recheck!();
  expect(read).toHaveBeenCalledTimes(1);
});

test("once live events are lost the watch reads every 2 seconds, even beside a current check", async () => {
  const read = spyOn(opengeniDb, "hasPendingSteerForTurn").mockImplementation(async () => false);
  const realSetTimeout = globalThis.setTimeout;
  const scheduled: Array<{ ms: number | undefined; run: () => void }> = [];
  const timeouts = spyOn(globalThis, "setTimeout").mockImplementation(((
    run: () => void,
    ms?: number,
  ) => {
    if (ms !== 10_000 && ms !== 2_000) return realSetTimeout(run, ms);
    scheduled.push({ ms, run });
    return { unref() {} };
  }) as unknown as typeof setTimeout);
  restore = () => {
    read.mockRestore();
    timeouts.mockRestore();
  };
  let lose: (() => void) | undefined;
  watch = await startSteerWatch({
    db: {} as opengeniDb.Database,
    events: {
      connected: () => true,
      subscribe: async (_listener: unknown, options: { onTerminated?: () => void }) => {
        lose = options.onTerminated;
        return () => {};
      },
    } as unknown as Parameters<typeof startSteerWatch>[0]["events"],
    checks: {
      watch: () => ({ current: () => true, close: () => undefined }),
    } as unknown as RunningTurnChecks,
    ...ids,
    onPending: () => {},
  });
  expect(scheduled.at(-1)!.ms).toBe(10_000);
  lose!();
  expect(scheduled.at(-1)!.ms).toBe(2_000);
  scheduled.at(-1)!.run();
  await Bun.sleep(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(scheduled).toHaveLength(3);
  expect(scheduled.at(-1)!.ms).toBe(2_000);
});
