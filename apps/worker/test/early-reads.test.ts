import { expect, test } from "bun:test";
import {
  EARLY_READ_MAX_AGE_MS,
  EarlyRead,
  settledInOrder,
} from "../src/activities/agent-turn/early-reads";

test("an early read answers every step that takes it with one read", async () => {
  let reads = 0;
  const read = new EarlyRead(async () => ++reads);
  read.start();
  expect(reads).toBe(1);
  expect(await Promise.all([read.take(), read.take()])).toEqual([1, 1]);
  expect(await read.start().take()).toBe(1);
});

test("a read that was never started, or failed early, is made when it is taken", async () => {
  let reads = 0;
  const lazy = new EarlyRead(async () => ++reads);
  expect(reads).toBe(0);
  expect(await lazy.take()).toBe(1);
  expect(await lazy.take()).toBe(2);

  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    let tries = 0;
    const early = new EarlyRead(() => {
      tries += 1;
      if (tries === 1) throw new Error("early");
      return Promise.resolve("answer");
    }).start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Nobody has asked yet, so nobody hears about it.
    expect(unhandled).toEqual([]);
    expect(await early.take()).toBe("answer");
    expect(tries).toBe(2);

    // The step's own failure is the one that surfaces.
    let attempt = 0;
    const broken = new EarlyRead(async () => {
      throw new Error(`try ${(attempt += 1)}`);
    }).start();
    await expect(broken.take()).rejects.toThrow("try 2");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("an answer is only used while it is young", async () => {
  let now = 0;
  let reads = 0;
  const read = new EarlyRead(
    async () => ++reads,
    () => now,
  ).start();
  now = EARLY_READ_MAX_AGE_MS;
  expect(await read.take()).toBe(1);
  now += 1;
  expect(await read.take()).toBe(2);
});

test("a group reports the first failure in list order, once nothing runs any more", async () => {
  expect(await settledInOrder([Promise.resolve(1), Promise.resolve("two")])).toEqual([1, "two"]);
  const slow = Promise.withResolvers<never>();
  let outcome: unknown = "running";
  const group = settledInOrder([slow.promise, Promise.reject(new Error("second"))]).catch(
    (error: unknown) => (outcome = error),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(outcome).toBe("running");
  const first = new Error("first");
  slow.reject(first);
  await group;
  expect(outcome).toBe(first);
});
