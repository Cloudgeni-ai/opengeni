import { describe, expect, test } from "bun:test";
import {
  planSubscriptionShortages,
  type SubscriptionShortagePool,
  type SubscriptionShortageTold,
} from "../src/shortage";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 4, 5, 12);

const pool = (
  connections: string,
  over: Partial<SubscriptionShortagePool> = {},
): SubscriptionShortagePool => ({
  state: "running_out",
  runsOutAt: NOW + 3 * HOUR,
  returnsAt: NOW + 20 * HOUR,
  connectionIds: [...connections],
  workspaceIds: [`workspace-${connections}`],
  sees: [`workspace-${connections}`],
  ...over,
});
const low = (...sets: string[]) => Object.fromEntries(sets.map((set) => [set, pool(set)]));
const told = (
  key: string,
  sets: string[],
  over: Partial<SubscriptionShortageTold> = {},
): SubscriptionShortageTold => ({
  key,
  open: true,
  startedAt: NOW - HOUR,
  endsAt: NOW + 20 * HOUR,
  pools: low(...sets),
  ...over,
});
/** Which shortages are written, by key and pools. */
const plan = (
  pools: Record<string, SubscriptionShortagePool>,
  ...known: SubscriptionShortageTold[]
) => {
  const { close, tell } = planSubscriptionShortages(pools, known, NOW);
  return {
    close: close.sort(),
    tell: tell
      .map((entry) => [entry.key, ...Object.keys(entry.pools).sort()].map(String).join(" "))
      .sort(),
  };
};

describe("one person's low pools as shortages", () => {
  test("pools that share accounts are one, also through a third", () => {
    expect(plan(low("ab", "cd", "bc", "xy"))).toEqual({
      close: [],
      tell: ["null ab bc cd", "null xy"],
    });
  });

  test("an open shortage is written only when it says something else", () => {
    expect(plan(low("ab", "bc"), told("A", ["ab", "bc"]))).toEqual({ close: [], tell: [] });
    // One joins, one leaves, one more workspace, a pool that ran dry.
    expect(plan(low("ab", "bc"), told("A", ["ab"])).tell).toEqual(["A ab bc"]);
    expect(plan(low("ab"), told("A", ["ab", "bc"])).tell).toEqual(["A ab"]);
    const known = told("A", ["ab"]);
    expect(
      plan({ ab: pool("ab", { workspaceIds: ["workspace-ab", "more"] }) }, known).tell,
    ).toEqual(["A ab"]);
    expect(plan({ ab: pool("ab", { state: "dry" }) }, known).tell).toEqual(["A ab"]);
    // The reader left a workspace: its name must go.
    expect(plan({ ab: pool("ab", { sees: [] }) }, known).tell).toEqual(["A ab"]);
    expect(plan({ ab: pool("ab", { runsOutAt: NOW + 3.5 * HOUR }) }, known).tell).toEqual([]);
  });

  test("a changed set of accounts stays in the shortage it shares accounts with", () => {
    expect(plan(low("abc"), told("A", ["ab"]))).toEqual({ close: [], tell: ["A abc"] });
    expect(plan(low("cd"), told("A", ["ab"]))).toEqual({ close: ["A"], tell: ["null cd"] });
    // Any pool it was told about counts, not only the first.
    expect(plan(low("de"), told("A", ["ab", "cd"]))).toEqual({ close: [], tell: ["A de"] });
  });

  test("a pool that joins two shortages leaves the older one", () => {
    const older = told("old", ["ab"], { startedAt: NOW - 5 * HOUR });
    expect(plan(low("ab", "bc", "cd"), told("new", ["cd"]), older)).toEqual({
      close: ["new"],
      tell: ["old ab bc cd"],
    });
    // It takes over what the other one told, also when nothing else changed.
    const joined = told("old", ["ab", "bc", "cd"], { startedAt: NOW - 5 * HOUR });
    expect(
      planSubscriptionShortages(low("ab", "bc", "cd"), [told("new", ["cd"]), joined], NOW).tell,
    ).toMatchObject([{ key: "old", absorbed: ["new"] }]);
    // And what closed ones told that share an account with it, until their end.
    const closed = [
      told("closed", ["bc"], { open: false }),
      told("apart", ["xy"], { open: false }),
      told("over", ["bc"], { open: false, endsAt: NOW }),
    ];
    expect(
      planSubscriptionShortages(low("ab", "abc"), [told("old", ["ab"]), ...closed], NOW).tell,
    ).toMatchObject([{ key: "old", absorbed: ["closed"] }]);
    // They are no reason to write a notice that says the same.
    expect(plan(low("ab"), told("old", ["ab"]), ...closed).tell).toEqual([]);
  });

  test("nothing low closes it; low again before its end reopens it", () => {
    expect(plan({}, told("A", ["ab"]))).toEqual({ close: ["A"], tell: [] });
    const closed = told("A", ["ab", "bc"], { open: false });
    expect(plan(low("ab"), closed)).toEqual({ close: [], tell: ["A ab"] });
    // Another pool with some of the same accounts is news.
    expect(plan(low("bd"), closed).tell).toEqual(["null bd"]);
    // Two separate pools can't both be the one notice.
    expect(plan(low("a", "b"), told("A", ["a", "b"], { open: false })).tell).toEqual([
      "A a",
      "null b",
    ]);
    expect(plan(low("ab"), told("A", ["ab"], { open: false, endsAt: NOW })).tell).toEqual([
      "null ab",
    ]);
  });

  test("what is low after the shortage's end is told anew", () => {
    expect(plan(low("ab"), told("A", ["ab"], { endsAt: NOW }))).toEqual({
      close: ["A"],
      tell: ["null ab"],
    });
  });
});
