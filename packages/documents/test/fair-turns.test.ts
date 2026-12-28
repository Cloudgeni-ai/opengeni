import { describe, expect, test } from "bun:test";
import { BusyError, FairTurns } from "../src/fair-turns";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("fair turns", () => {
  test("runs up to the limit, one per key, and lets waiting keys take turns", async () => {
    const turns = new FairTurns(2);
    const started: string[] = [];
    const gates = new Map<string, ReturnType<typeof gate>>();
    const runs = ["a1", "a2", "a3", "b1", "b2", "c1"].map((name) => {
      const each = gate();
      gates.set(name, each);
      return turns.run(name[0]!, {}, async () => {
        started.push(name);
        await each.opened;
      });
    });
    const finish = async (name: string) => {
      gates.get(name)!.open();
      await settle();
    };
    await settle();
    expect(started).toEqual(["a1", "b1"]);
    await finish("a1");
    // The backlog of "a" doesn't hold up "c"; "b" is still running.
    expect(started.slice(2)).toEqual(["a2"]);
    await finish("a2");
    expect(started.slice(3)).toEqual(["c1"]);
    await finish("b1");
    await finish("c1");
    expect([...started].sort()).toEqual(["a1", "a2", "a3", "b1", "b2", "c1"]);
    await finish("a3");
    await finish("b2");
    await Promise.all(runs);
  });

  test("a cancelled wait leaves the queue and a failed task gives its turn back", async () => {
    const turns = new FairTurns(1);
    const first = gate();
    const running = turns.run("a", {}, () => first.opened);
    const stop = new AbortController();
    let ran = false;
    const cancelled = turns.run("b", { signal: stop.signal }, async () => {
      ran = true;
    });
    const failing = turns.run("c", {}, async () => {
      throw new Error("failed");
    });
    stop.abort(new Error("stopped"));
    await expect(cancelled).rejects.toThrow("stopped");
    first.open();
    await running;
    await expect(failing).rejects.toThrow("failed");
    expect(await turns.run("a", {}, async () => "next")).toBe("next");
    expect(ran).toBe(false);
  });

  test("a limited wait ends as busy, and so does a full line", async () => {
    const turns = new FairTurns(1);
    const first = gate();
    const running = turns.run("a", {}, () => first.opened);
    const wait = { milliseconds: 60_000, inLine: 2, inLinePerKey: 1 };
    const started: string[] = [];
    const join = (key: string, milliseconds = wait.milliseconds) =>
      turns.run(key, { wait: { ...wait, milliseconds } }, async () => void started.push(key));
    await expect(join("b", 5)).rejects.toBeInstanceOf(BusyError);
    const b = join("b");
    await expect(join("b")).rejects.toBeInstanceOf(BusyError);
    const c = join("c");
    await expect(join("d")).rejects.toBeInstanceOf(BusyError);
    first.open();
    await Promise.all([running, b, c]);
    expect(started.sort()).toEqual(["b", "c"]);
    // With a free place nobody waits, however short the line may get.
    await turns.run("e", { wait: { milliseconds: 0, inLine: 0, inLinePerKey: 0 } }, async () => {
      started.push("e");
    });
    expect(started).toContain("e");
  });
});
