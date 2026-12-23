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

test("work whose client leaves while it waits never runs, and the rest keep their turn", async () => {
  const inTurn = createFairQueue();
  const ran: string[] = [];
  const gone = new AbortController();
  let finishFirst = () => {};
  const first = inTurn("a", () => new Promise<void>((resolve) => (finishFirst = resolve)));
  const add = (key: string, name: string, signal?: AbortSignal) =>
    inTurn(key, async () => void ran.push(name), signal);
  const left = [add("b", "b1", gone.signal), add("c", "c1", gone.signal)];
  const stay = [add("b", "b2"), add("d", "d1", new AbortController().signal)];

  gone.abort(new Error("gone"));
  expect((await Promise.allSettled(left)).map((result) => result.status)).toEqual([
    "rejected",
    "rejected",
  ]);
  finishFirst();
  await Promise.all([first, ...stay]);
  expect(ran).toEqual(["b2", "d1"]);
  // Already gone: it doesn't take a free turn either.
  await expect(add("a", "a2", gone.signal)).rejects.toThrow("gone");
  await add("a", "a3");
  expect(ran).toEqual(["b2", "d1", "a3"]);
});
