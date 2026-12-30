import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { JoinedReads } from "../src/sandbox/waiting-connection";

describe("reads joined by everyone waiting on a machine", () => {
  let clock: Mock<typeof performance.now>;
  let lastReading: number | undefined;
  beforeEach(() => {
    const now = performance.now.bind(performance);
    clock = spyOn(performance, "now").mockImplementation(() => {
      const reading = now();
      lastReading = reading;
      queueMicrotask(() => {
        lastReading = undefined;
      });
      return reading;
    });
  });
  afterEach(() => {
    clock.mockRestore();
  });
  // The time JoinedReads itself took for the read it is starting. A reading of
  // our own comes later, by however long this process was held up in between,
  // and would make the distance to the next read look too short. Only a reading
  // from this very step counts: a read that starts later than it says yields NaN,
  // which no distance passes.
  const readStartedAt = () => lastReading ?? Number.NaN;

  test("callers that ask before a read starts share it", async () => {
    const reads = new JoinedReads<number>(50);
    let loads = 0;
    const load = async () => ++loads;
    expect(await Promise.all(Array.from({ length: 100 }, () => reads.read("a", load)))).toEqual(
      Array.from({ length: 100 }, () => 1),
    );
    expect(loads).toBe(1);
  });

  test("a caller that asks once a read has started gets a later one, never its answer", async () => {
    const reads = new JoinedReads<string>(20);
    let live = "old";
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    let loads = 0;
    const load = async () => {
      const seen = live;
      if (++loads === 1) {
        started.resolve();
        await answer.promise;
      }
      return seen;
    };
    const first = reads.read("a", load);
    await started.promise;
    // The connection is replaced after the first read looked at it.
    live = "new";
    const second = reads.read("a", load);
    expect(await second).toBe("new");
    answer.resolve();
    expect(await first).toBe("old");
    expect(loads).toBe(2);
  });

  test("reads of one key keep their distance; other keys do not wait for them", async () => {
    const reads = new JoinedReads<string>(200);
    const startedAt: number[] = [];
    const load = async () => {
      startedAt.push(readStartedAt());
      return "live";
    };
    await reads.read("a", load);
    const other = performance.now();
    const again = reads.read("a", load);
    await reads.read("b", async () => "live");
    expect(performance.now() - other).toBeLessThan(150);
    await again;
    expect(startedAt).toHaveLength(2);
    // Timers may fire a fraction of a millisecond early.
    expect(startedAt[1]! - startedAt[0]!).toBeGreaterThanOrEqual(198);
  });

  test("a failed read fails for those who shared it and for nobody after", async () => {
    const reads = new JoinedReads<string>(10);
    let loads = 0;
    const load = async () => {
      if (++loads === 1) throw new Error("connection lost");
      return "live";
    };
    const shared = await Promise.allSettled([reads.read("a", load), reads.read("a", load)]);
    expect(shared.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(await reads.read("a", load)).toBe("live");
    expect(loads).toBe(2);
  });

  test("a key nobody asks for is forgotten", async () => {
    const reads = new JoinedReads<string>(20);
    await Promise.all(["a", "b", "c"].map((key) => reads.read(key, async () => key)));
    expect(reads.size).toBe(3);
    await Bun.sleep(100);
    expect(reads.size).toBe(0);
  });

  test("reads that follow each other closely keep their distance and their key", async () => {
    const spacing = 40;
    const reads = new JoinedReads<void>(spacing);
    const startedAt: number[] = [];
    // Each read is asked for just after the one before it started, so it is due
    // at the very moment that one would be forgotten, and may come first.
    const done = Promise.withResolvers<void>();
    const load = async () => {
      startedAt.push(readStartedAt());
      if (startedAt.length === 20) return done.resolve();
      setTimeout(() => void reads.read("a", load), 3);
    };
    void reads.read("a", load);
    await done.promise;
    const apart = startedAt.slice(1).map((at, index) => at - startedAt[index]!);
    // Timers may fire a fraction of a millisecond early.
    expect(Math.min(...apart)).toBeGreaterThanOrEqual(spacing - 2);
    await Bun.sleep(spacing * 4);
    expect(reads.size).toBe(0);
  });
});
