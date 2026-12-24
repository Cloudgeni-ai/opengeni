import { describe, expect, test } from "bun:test";
import type { Database, DbClient } from "../src/database";
import { createReadinessPool } from "../src/database/readiness-pool";

const PROBE_TIMEOUT_MS = 2_000;

/** Connections whose queries stay open until the test settles them. */
function harness(options: { askShared?: () => Promise<unknown>; probeTimeoutMs?: number } = {}) {
  let clock = 0;
  const connections: {
    db: Database;
    terminated: number;
    settle: { resolve: () => void; reject: (error: Error) => void }[];
  }[] = [];
  const pool = createReadinessPool(
    (): DbClient => {
      const connection = { db: {} as Database, terminated: 0, settle: [] as never[] };
      connections.push(connection);
      return {
        db: connection.db,
        close: async () => {},
        terminate: async () => {
          connection.terminated += 1;
        },
      };
    },
    { probeTimeoutMs: PROBE_TIMEOUT_MS, now: () => clock, ...options },
  );
  const check = pool.check((db) => () => {
    const connection = connections.find((candidate) => candidate.db === db)!;
    return new Promise<void>((resolve, reject) => connection.settle.push({ resolve, reject }));
  });
  /** A probe, and whether it has passed or failed yet. */
  const probe = () => {
    const result = { state: "pending" as "pending" | "passed" | "failed" };
    check().then(
      () => (result.state = "passed"),
      () => (result.state = "failed"),
    );
    return result;
  };
  return {
    pool,
    connections,
    probe,
    advance: (ms: number) => (clock += ms),
  };
}

const settled = () => Bun.sleep(0);

describe("a readiness connection that stops answering", () => {
  test("is replaced by the first probe after one that timed out", async () => {
    const { connections, probe, advance } = harness();
    probe();
    advance(PROBE_TIMEOUT_MS - 1);
    probe();
    expect(connections).toHaveLength(1);
    expect(connections[0]!.settle).toHaveLength(1);
    advance(1);
    const next = probe();
    expect(connections).toHaveLength(2);
    connections[1]!.settle[0]!.resolve();
    await settled();
    expect(next.state).toBe("passed");
  });

  test("a late answer never counts for the connection that replaced it", async () => {
    for (const late of ["resolve", "reject"] as const) {
      const { connections, probe, advance } = harness();
      probe();
      advance(PROBE_TIMEOUT_MS);
      const newer = probe();
      connections[0]!.settle[0]![late](new Error("late"));
      await settled();
      expect(newer.state).toBe("pending");
      // The newer check is still the one later probes share.
      const shared = probe();
      expect(connections[1]!.settle).toHaveLength(1);
      connections[1]!.settle[0]!.resolve();
      await settled();
      expect([newer.state, shared.state]).toEqual(["passed", "passed"]);
    }
  });

  test("a slow check that ends between probes keeps its connection", async () => {
    const { connections, probe, advance } = harness();
    const slow = probe();
    advance(PROBE_TIMEOUT_MS * 2);
    connections[0]!.settle[0]!.resolve();
    await settled();
    expect(slow.state).toBe("passed");
    probe();
    expect(connections).toHaveLength(1);
  });

  test("replacements are 30 s apart, then twice as far each time, up to 5 minutes", () => {
    const { connections, probe, advance } = harness();
    const openedAt: number[] = [];
    for (let at = 0; at <= 1_300_000; at += 2_000) {
      const before = connections.length;
      probe();
      if (connections.length > before) openedAt.push(at / 1_000);
      advance(2_000);
    }
    expect(openedAt).toEqual([0, 2, 32, 92, 212, 452, 752, 1052]);
  });

  test("a pass brings the interval back to 30 s", async () => {
    const { connections, probe, advance } = harness();
    for (const wait of [PROBE_TIMEOUT_MS, 30_000, 60_000]) {
      probe();
      advance(wait);
    }
    probe();
    expect(connections).toHaveLength(4);
    connections[3]!.settle[0]!.resolve();
    await settled();
    probe();
    advance(29_999);
    probe();
    expect(connections).toHaveLength(4);
    advance(1);
    probe();
    expect(connections).toHaveLength(5);
  });

  test("a quick check that passes leaves a stuck one its growing interval", async () => {
    const { pool, connections, probe, advance } = harness();
    const quick = pool.check(() => async () => {});
    const openedAt: number[] = [];
    for (let at = 0; at <= 460_000; at += 2_000) {
      const before = connections.length;
      await quick();
      probe();
      if (connections.length > before) openedAt.push(at / 1_000);
      advance(2_000);
    }
    expect(openedAt).toEqual([0, 2, 32, 92, 212, 452]);
  });

  test("a late pass on a replaced connection does not bring the interval back", async () => {
    const { connections, probe, advance } = harness();
    probe();
    advance(PROBE_TIMEOUT_MS);
    probe();
    connections[0]!.settle[0]!.resolve();
    await settled();
    advance(30_000);
    probe();
    expect(connections).toHaveLength(3);
    advance(59_999);
    probe();
    expect(connections).toHaveLength(3);
  });

  test("checks share one connection, and each starts over on the next", async () => {
    const { pool, connections, probe, advance } = harness();
    let builds = 0;
    const other = pool.check(() => {
      builds += 1;
      return async () => {};
    });
    probe();
    await other();
    await other();
    expect([connections.length, builds]).toEqual([1, 1]);
    advance(PROBE_TIMEOUT_MS);
    await other();
    expect([connections.length, builds]).toEqual([2, 2]);
  });

  test("close drops every connection, also one being replaced, and opens no more", async () => {
    const { pool, connections, probe, advance } = harness();
    probe();
    advance(PROBE_TIMEOUT_MS);
    probe();
    await pool.close();
    expect(connections.map(({ terminated }) => terminated)).toEqual([1, 1]);
    const refused = probe();
    await settled();
    expect(refused.state).toBe("failed");
    expect(connections).toHaveLength(2);
  });
});

describe("after a silent connection, the shared pool", () => {
  /** A replacement whose own check passed, with the pool's questions recorded. */
  async function doubted(options: { probeTimeoutMs?: number } = {}) {
    const asked: { resolve: () => void; reject: (error: Error) => void }[] = [];
    const h = harness({
      ...options,
      askShared: () => new Promise<void>((resolve, reject) => asked.push({ resolve, reject })),
    });
    h.probe();
    h.advance(PROBE_TIMEOUT_MS);
    const next = async () => {
      const result = h.probe();
      h.connections[1]!.settle.at(-1)!.resolve();
      await settled();
      return result;
    };
    return { ...h, asked, first: await next(), next };
  }

  test("is not asked while no connection went silent", async () => {
    let asked = 0;
    const { connections, probe } = harness({ askShared: async () => (asked += 1) });
    const passed = probe();
    connections[0]!.settle[0]!.resolve();
    await settled();
    expect([passed.state, asked]).toEqual(["passed", 0]);
  });

  test("has to answer once, and is not asked again after that", async () => {
    const { asked, first, next } = await doubted();
    expect([first.state, asked.length]).toEqual(["pending", 1]);
    asked[0]!.resolve();
    await settled();
    expect(first.state).toBe("passed");
    expect([(await next()).state, asked.length]).toEqual(["passed", 1]);
  });

  test("clears it with any answer, also to a request or an earlier question", async () => {
    const request = await doubted();
    request.pool.sharedAnswered();
    await settled();
    expect(request.first.state).toBe("passed");

    const earlier = await doubted();
    earlier.advance(10_000);
    const later = await earlier.next();
    expect(earlier.asked).toHaveLength(2);
    earlier.asked[0]!.resolve();
    await settled();
    expect(later.state).toBe("passed");
  });

  test("is asked again when a question fails or hangs, ever less often", async () => {
    const { asked, advance, next } = await doubted();
    asked[0]!.reject(new Error("connection lost"));
    const askedAt = [0];
    for (let at = 2_000; at <= 600_000; at += 2_000) {
      advance(2_000);
      const before = asked.length;
      expect((await next()).state).toBe("pending");
      if (asked.length > before) askedAt.push(at / 1_000);
    }
    expect(askedAt).toEqual([0, 8, 24, 56, 120, 248, 504]);
  });

  test("is not doubted when the replaced connection was only slow", async () => {
    const { connections, first } = await doubted();
    expect(first.state).toBe("pending");
    connections[0]!.settle[0]!.reject(new Error("cancelled"));
    await settled();
    expect(first.state).toBe("passed");
  });

  test("is not doubted once the replaced connection answers, however late", async () => {
    // Real time passes here: the pool gives the cancel one probe timeout.
    const { connections, first, next } = await doubted({ probeTimeoutMs: 20 });
    await Bun.sleep(40);
    expect(first.state).toBe("failed");
    // Kept, because its answer is what would show that it was only slow.
    expect(connections[0]!.terminated).toBe(0);
    connections[0]!.settle[0]!.reject(new Error("cancelled"));
    await settled();
    expect(connections[0]!.terminated).toBe(1);
    expect((await next()).state).toBe("passed");
  });

  test("ends the replaced connection when it answers", async () => {
    const { asked, connections, first } = await doubted({ probeTimeoutMs: 20 });
    asked[0]!.resolve();
    await settled();
    expect(first.state).toBe("passed");
    await Bun.sleep(40);
    expect(connections[0]!.terminated).toBe(1);
  });

  test("stays in doubt when a later replaced connection answers", async () => {
    const { connections, probe, advance } = await doubted({ probeTimeoutMs: 20 });
    advance(30_000);
    probe();
    advance(30_000);
    probe();
    expect(connections).toHaveLength(3);
    connections[1]!.settle.at(-1)!.reject(new Error("cancelled"));
    await settled();
    expect(connections.map(({ terminated }) => terminated)).toEqual([0, 1, 0]);
    const third = probe();
    connections[2]!.settle[0]!.resolve();
    await settled();
    expect(third.state).toBe("pending");
  });
});
