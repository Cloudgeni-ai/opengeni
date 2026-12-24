import { describe, expect, test } from "bun:test";
import type { Database, DbClient } from "../src/database";
import { createReadinessPool } from "../src/database/readiness-pool";

const PROBE_TIMEOUT_MS = 2_000;

/** Connections whose queries stay open until the test settles them. */
function harness() {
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
    { probeTimeoutMs: PROBE_TIMEOUT_MS, now: () => clock },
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
