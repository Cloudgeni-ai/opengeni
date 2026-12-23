import { expect, test } from "bun:test";
import { createFairQueue } from "../src/fair-queue";

test("work runs one at a time, keys take turns, and a failure hands the turn on", async () => {
  const inTurn = createFairQueue();
  const ran: string[] = [];
  let running = 0;
  const run = (key: string, name: string, fails = false) =>
    inTurn(key, async () => {
      running += 1;
      expect(running).toBe(1);
      ran.push(name);
      await new Promise<void>((resolve) => setImmediate(resolve));
      running -= 1;
      if (fails) throw new Error(name);
      return name;
    });

  const results = await Promise.allSettled([
    run("a", "a1", true),
    run("a", "a2"),
    run("a", "a3"),
    run("b", "b1"),
    run("b", "b2"),
    run("c", "c1"),
  ]);
  // Never the same key twice in a row while someone else waits.
  expect(ran).toEqual(["a1", "b1", "a2", "c1", "b2", "a3"]);
  expect(results.map((result) => result.status)).toEqual([
    "rejected",
    ...Array.from({ length: 5 }, () => "fulfilled"),
  ]);
  // Free again once everything is done.
  expect(await run("a", "a4")).toBe("a4");
});
