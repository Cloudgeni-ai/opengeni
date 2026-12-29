import { describe, expect, test } from "bun:test";
import { createObservability } from "../src";
import {
  installEventLoopBlockLog,
  markEventLoopStep,
  runInEventLoopSlices,
  trackEventLoopStep,
  watchEventLoopBlocks,
  type EventLoopBlock,
} from "../src/event-loop-steps";

function hold(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until);
}

async function blocksDuring(work: () => void | Promise<void>): Promise<EventLoopBlock[]> {
  const blocks: EventLoopBlock[] = [];
  const stop = watchEventLoopBlocks((block) => blocks.push(block), {
    intervalMs: 20,
    reportMs: 100,
  });
  try {
    await Bun.sleep(50);
    await work();
    await Bun.sleep(50);
  } finally {
    stop();
  }
  return blocks;
}

/** A busy test machine can add blocks of its own; the work's is the longest. */
async function longestBlockDuring(work: () => void): Promise<EventLoopBlock | undefined> {
  return (await blocksDuring(work)).sort((a, b) => b.blockedMs - a.blockedMs)[0];
}

describe("event loop blocks", () => {
  test("a block names the tracked step that took most of it", async () => {
    const block = await longestBlockDuring(() => {
      markEventLoopStep("tool call");
      trackEventLoopStep("outer step", () => trackEventLoopStep("slow step", () => hold(400)));
      trackEventLoopStep("quick step", () => undefined);
    });
    expect(block).toMatchObject({ step: "slow step", stepBefore: "slow step" });
    expect(block!.blockedMs).toBeGreaterThan(150);
    expect(block!.stepMs).toBeGreaterThanOrEqual(399);
    expect(block!.cpuMs).toBeGreaterThan(50);
  });

  test("an untracked block names the step recorded before it, not one after it", async () => {
    const block = await longestBlockDuring(() => {
      markEventLoopStep("earlier step");
      hold(5);
      markEventLoopStep("tool exec_command");
      hold(400);
      markEventLoopStep("later step");
    });
    expect(block).toMatchObject({ step: null, stepMs: 0, stepBefore: "tool exec_command" });
  });

  test("an idle stretch before the block is not taken for it", async () => {
    markEventLoopStep("long ago");
    await Bun.sleep(700);
    const block = await longestBlockDuring(() => {
      markEventLoopStep("tool call");
      hold(400);
    });
    expect(block).toMatchObject({ stepBefore: "tool call" });
  });

  test("a free loop reports nothing", async () => {
    const reported: EventLoopBlock[] = [];
    const stop = watchEventLoopBlocks((block) => reported.push(block), { intervalMs: 10 });
    await Bun.sleep(150);
    stop();
    expect(reported).toEqual([]);
  });

  test("the logged fields pass the public log projection", async () => {
    const lines: string[] = [];
    const original = console.warn;
    console.warn = (line: string) => lines.push(line);
    try {
      const observability = createObservability(
        {
          observabilityStructuredLogs: true,
          serviceName: "opengeni",
          environment: "test",
        } as never,
        { component: "worker" },
      );
      const stop = installEventLoopBlockLog({
        log: (message, fields) => observability.warn(message, fields),
      });
      trackEventLoopStep("secret leak scan", () => hold(2_700));
      await Bun.sleep(20);
      stop();
    } finally {
      console.warn = original;
    }
    expect(lines).toHaveLength(1);
    const logged = JSON.parse(lines[0]!);
    expect(logged).toMatchObject({
      eventLoopStep: "secret leak scan",
      eventLoopStepBefore: "secret leak scan",
    });
    for (const field of ["BlockedMs", "CpuMs", "StepMs", "StepBeforeMs"]) {
      expect(logged[`eventLoop${field}`]).toBeGreaterThan(500);
    }
  });
});

describe("runInEventLoopSlices", () => {
  function* work(pieces: number, pieceMs: number): Generator<void, string, void> {
    for (let piece = 0; piece < pieces; piece += 1) {
      hold(pieceMs);
      yield;
    }
    return "done";
  }

  test("gives the loop back between slices", async () => {
    let turns = 0;
    const timer = setInterval(() => (turns += 1), 1);
    expect(await runInEventLoopSlices("work", work(100, 1))).toBe("done");
    clearInterval(timer);
    expect(turns).toBeGreaterThan(5);
  });

  test("stops at an abort, and passes on a failure", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 10);
    const run = runInEventLoopSlices("work", work(10_000, 1), { signal: stop.signal });
    expect(await run).toBeNull();
    const failing = (function* (): Generator<void, string, void> {
      yield;
      throw new Error("broken");
    })();
    await expect(runInEventLoopSlices("work", failing)).rejects.toThrow("broken");
  });

  test("many at once take turns, one slice per turn of the loop", async () => {
    const order: number[] = [];
    let turns = 0;
    let counting = true;
    const count = () => {
      turns += 1;
      if (counting) setImmediate(count);
    };
    setImmediate(count);
    const slicesPerTurn = new Map<number, number>();
    const job = (id: number) =>
      (function* (): Generator<void, number, void> {
        for (let piece = 0; piece < 5; piece += 1) {
          order.push(id);
          slicesPerTurn.set(turns, (slicesPerTurn.get(turns) ?? 0) + 1);
          hold(2);
          yield;
        }
        return id;
      })();
    // A slice of 1 ms fits one piece.
    const done = await Promise.all(
      [0, 1, 2].map((id) => runInEventLoopSlices("work", job(id), { sliceMs: 1 })),
    );
    counting = false;
    expect(done).toEqual([0, 1, 2]);
    // The first starts at once; from then on no job goes twice before the others.
    const round = [0, 1, 2];
    expect(order).toEqual([0, ...round, ...round, ...round, ...round, 1, 2]);
    slicesPerTurn.delete(0);
    expect(Math.max(...slicesPerTurn.values())).toBeLessThanOrEqual(2);
  });

  test("a job that fails or is aborted does not hold up the others", async () => {
    const stop = new AbortController();
    const failing = (function* (): Generator<void, string, void> {
      hold(2);
      yield;
      throw new Error("broken");
    })();
    const jobs = [
      runInEventLoopSlices("work", failing, { sliceMs: 1 }),
      runInEventLoopSlices("work", work(1_000, 1), { signal: stop.signal, sliceMs: 1 }),
      runInEventLoopSlices("work", work(20, 1), { sliceMs: 1 }),
    ];
    setTimeout(() => stop.abort(), 10);
    expect(
      (await Promise.allSettled(jobs)).map((job) => job.status === "fulfilled" && job.value),
    ).toEqual([false, null, "done"]);
  });
});
