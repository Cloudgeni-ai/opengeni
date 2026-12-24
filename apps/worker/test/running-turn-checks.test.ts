import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, expect, spyOn, test } from "bun:test";
import { RUNNING_TURN_CHECK_INTERVAL_MS } from "@opengeni/core";
import * as opengeniDb from "@opengeni/db";
import { RunningTurnChecks } from "../src/activities/running-turn-checks";

const db = {} as opengeniDb.Database;
const turn = (attemptId: string, workspaceId = "ws") => ({
  accountId: "account",
  workspaceId,
  attemptId,
});
const running = (attemptId: string) => ({ attemptId, ended: false, mayHaveSteer: false });

const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

function reads(answer: (attemptIds: string[]) => Promise<opengeniDb.RunningTurnSignals[]>) {
  const read = spyOn(opengeniDb, "readRunningTurnSignals").mockImplementation(
    async (_db, input) => await answer(input.attemptIds),
  );
  restores.push(() => read.mockRestore());
  return read;
}

test("one read covers every turn of a workspace, however many listen to it", async () => {
  const read = reads(async (ids) => ids.map(running));
  const checks = new RunningTurnChecks(db);
  const watched = Array.from({ length: 20 }, (_, index) => checks.watch(turn(`a${index}`), {}));
  watched.push(checks.watch(turn("a0"), {}), checks.watch(turn("b0", "other"), {}));
  expect(watched.some((check) => check.current())).toBe(false);
  await checks.check();
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[0]![1]).toEqual({
    accountId: "account",
    workspaceId: "ws",
    attemptIds: Array.from({ length: 20 }, (_, index) => `a${index}`),
  });
  expect(read.mock.calls[1]![1].attemptIds).toEqual(["b0"]);
  expect(watched.every((check) => check.current())).toBe(true);
  for (const check of watched) check.close();
});

test("an ended turn is reported once and no longer checked; the others are", async () => {
  const read = reads(async (ids) => ids.map((id) => ({ ...running(id), ended: id === "gone" })));
  const checks = new RunningTurnChecks(db);
  let ended = 0;
  const gone = checks.watch(turn("gone"), { onEnded: () => (ended += 1) });
  const other = checks.watch(turn("other"), { onEnded: () => (ended += 100) });
  await checks.check();
  await checks.check();
  expect(ended).toBe(1);
  // Nothing vouches for it now, so its heartbeat falls back to its own rate.
  expect(gone.current()).toBe(false);
  expect(other.current()).toBe(true);
  expect(read.mock.calls[1]![1].attemptIds).toEqual(["other"]);
  other.close();
});

test("a turn that ended is not also asked about a Steer", async () => {
  reads(async (ids) => ids.map((attemptId) => ({ attemptId, ended: true, mayHaveSteer: true })));
  const checks = new RunningTurnChecks(db);
  const seen: string[] = [];
  checks.watch(turn("a"), {
    onEnded: () => seen.push("ended"),
    onMayHaveSteer: () => seen.push("steer"),
  });
  await checks.check();
  expect(seen).toEqual(["ended"]);
});

test("a workspace whose read hangs or fails delays no other, and is not read twice", async () => {
  const errors: unknown[] = [];
  let resume = () => {};
  const read = spyOn(opengeniDb, "readRunningTurnSignals").mockImplementation(
    async (_db, { workspaceId, attemptIds }) => {
      if (workspaceId === "hangs") await new Promise<void>((resolve) => (resume = resolve));
      if (workspaceId === "fails") throw new Error("no connection");
      return attemptIds.map((id) => ({ ...running(id), ended: id === "stopped" }));
    },
  );
  restores.push(() => read.mockRestore());
  const checks = new RunningTurnChecks(db, { onError: (error) => errors.push(error) });
  const hanging = checks.watch(turn("a", "hangs"), {});
  const failing = checks.watch(turn("b", "fails"), {});
  const healthy = checks.watch(turn("c", "works"), {});
  const first = checks.check();
  await Bun.sleep(1);
  expect(healthy.current()).toBe(true);

  // A Stop there arrives with the next check, though the first still hangs.
  let ended = false;
  checks.watch(turn("stopped", "works"), { onEnded: () => (ended = true) });
  await checks.check();
  expect(ended).toBe(true);
  expect(hanging.current()).toBe(false);
  expect(failing.current()).toBe(false);
  // One report for the workspace that keeps failing.
  expect(errors).toHaveLength(1);
  const readsOf = (workspaceId: string) =>
    read.mock.calls.filter(([, input]) => input.workspaceId === workspaceId).length;
  expect([readsOf("hangs"), readsOf("fails"), readsOf("works")]).toEqual([1, 2, 2]);

  resume();
  await first;
  expect(hanging.current()).toBe(true);
  for (const check of [hanging, failing, healthy]) check.close();
});

test("reads that hang take at most four connections, and the rest is read once they end", async () => {
  const waiting: Array<() => void> = [];
  const read = reads(async (ids) => {
    await new Promise<void>((resolve) => waiting.push(resolve));
    return ids.map(running);
  });
  const checks = new RunningTurnChecks(db);
  const watched = Array.from({ length: 6 }, (_, i) => checks.watch(turn(`a${i}`, `ws${i}`), {}));
  const first = checks.check();
  await checks.check();
  expect(read).toHaveBeenCalledTimes(4);
  while (read.mock.calls.length < 6) {
    waiting.shift()!();
    await Bun.sleep(1);
    expect(waiting.length).toBeLessThanOrEqual(4);
  }
  for (const resolve of waiting) resolve();
  await first;
  expect(watched.every((check) => check.current())).toBe(true);
  for (const check of watched) check.close();
});

test("a turn whose claim has not committed is neither taken for ended nor vouched for", async () => {
  reads(async () => []);
  const checks = new RunningTurnChecks(db);
  let ended = false;
  const check = checks.watch(turn("claiming"), { onEnded: () => (ended = true) });
  await checks.check();
  expect(ended).toBe(false);
  expect(check.current()).toBe(false);
  check.close();
});

test("a check that fails or stalls stops vouching, and vouches again once it works", async () => {
  let clock = 0;
  let behaviour: "works" | "fails" | "stalls" = "works";
  let resume = () => {};
  const read = reads(async (ids) => {
    if (behaviour === "fails") throw new Error("no connection");
    if (behaviour === "stalls") await new Promise<void>((resolve) => (resume = resolve));
    return ids.map(running);
  });
  const errors: unknown[] = [];
  const checks = new RunningTurnChecks(db, { now: () => clock, onError: (e) => errors.push(e) });
  const check = checks.watch(turn("a"), {});
  await checks.check();
  expect(check.current()).toBe(true);

  behaviour = "fails";
  for (let index = 0; index < 3; index += 1) {
    clock += RUNNING_TURN_CHECK_INTERVAL_MS;
    await checks.check();
  }
  expect(check.current()).toBe(false);
  expect(errors).toHaveLength(1);

  behaviour = "works";
  await checks.check();
  expect(check.current()).toBe(true);

  behaviour = "stalls";
  const stalled = checks.check();
  const before = read.mock.calls.length;
  clock += 3 * RUNNING_TURN_CHECK_INTERVAL_MS;
  await checks.check();
  expect(read.mock.calls.length).toBe(before);
  expect(check.current()).toBe(false);
  // The answer is as old as its read, however late it arrives.
  resume();
  await stalled;
  expect(check.current()).toBe(false);
  check.close();
});

test("the timer runs only while turns are watched, outside the context of the turn that started it", async () => {
  const context = new AsyncLocalStorage<string>();
  const seen: Array<string | undefined> = [];
  reads(async (ids) => {
    seen.push(context.getStore());
    return ids.map(running);
  });
  const cleared = spyOn(globalThis, "clearInterval");
  restores.push(() => cleared.mockRestore());
  const realSetInterval = globalThis.setInterval;
  const intervals = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
    ms?: number,
  ) => {
    expect(ms).toBe(RUNNING_TURN_CHECK_INTERVAL_MS);
    return realSetInterval(callback, 5);
  }) as unknown as typeof setInterval);
  restores.push(() => intervals.mockRestore());
  const checks = new RunningTurnChecks(db);
  const first = context.run("first turn", () => checks.watch(turn("a"), {}));
  const second = checks.watch(turn("b"), {});
  expect(intervals).toHaveBeenCalledTimes(1);
  while (seen.length < 2) await Bun.sleep(5);
  expect(seen.every((value) => value === undefined)).toBe(true);
  const timer = intervals.mock.results[0]!.value;
  first.close();
  expect(cleared).not.toHaveBeenCalledWith(timer);
  second.close();
  expect(cleared).toHaveBeenCalledWith(timer);
  await Bun.sleep(10);
  const settled = seen.length;
  await Bun.sleep(30);
  expect(seen.length).toBe(settled);
  // The next turn starts it again.
  checks.watch(turn("c"), {}).close();
  expect(intervals).toHaveBeenCalledTimes(2);
});
