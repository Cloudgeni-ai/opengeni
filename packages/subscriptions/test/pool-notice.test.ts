import { describe, expect, test } from "bun:test";
import {
  decideSubscriptionPoolNotice,
  subscriptionPoolMayRunOutSoon,
  subscriptionPoolNoticeChanged,
} from "../src/pool-notice";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 4, 5, 12);
const REFILL = NOW + 40 * HOUR;

type Pool = Parameters<typeof decideSubscriptionPoolNotice>[0];
function weekly(
  over: Partial<Pool["windows"][number]> = {},
  forecast: Partial<Pool["windows"][number]["forecast"]> = {},
): Pool {
  return {
    windows: [
      {
        id: "weekly",
        remainingPercent: 30,
        accounts: [
          { remainingPercent: 30, resetsAt: REFILL },
          { remainingPercent: 30, resetsAt: REFILL + 20 * HOUR },
        ],
        forecast: {
          kind: "runs_out",
          runsOutAt: NOW + 5 * HOUR,
          nextResetAt: REFILL,
          utilizationPercent: 100,
          ...forecast,
        },
        ...over,
      },
    ],
  };
}
const decide = (pool: Pool, open = false) => decideSubscriptionPoolNotice(pool, NOW, open);

describe("when a pool's forecast is worth a notice", () => {
  test("a runout within hours, long before capacity returns", () => {
    expect(decide(weekly())).toEqual({
      kind: "running_out",
      runsOutAt: NOW + 5 * HOUR,
      returnsAt: REFILL,
    });
  });

  test("not a runout that is far away, and an open notice doesn't come and go", () => {
    const later = weekly({}, { runsOutAt: NOW + 8 * HOUR });
    expect(decide(later).kind).toBe("clear");
    expect(decide(later, true).kind).toBe("running_out");
    expect(decide(weekly({}, { runsOutAt: NOW + 13 * HOUR }), true).kind).toBe("clear");
  });

  test("not a pool that is empty only briefly before an account refills", () => {
    const brief = weekly({}, { runsOutAt: NOW + 5 * HOUR, nextResetAt: NOW + 6 * HOUR });
    brief.windows[0]!.accounts[0]!.resetsAt = NOW + 6 * HOUR;
    expect(decide(brief).kind).toBe("clear");
  });

  test("not capacity that a five-hour limit gives back", () => {
    expect(decide(weekly({}, { nextResetAt: NOW + 9 * HOUR })).kind).toBe("clear");
  });

  test("an empty pool is dry; one only its five-hour limits hold changes nothing", () => {
    const empty = { remainingPercent: 0 };
    expect(decide(weekly(empty, { runsOutAt: NOW }))).toEqual({
      kind: "dry",
      runsOutAt: NOW,
      returnsAt: REFILL,
    });
    expect(decide(weekly(empty, { runsOutAt: NOW, utilizationPercent: null }))).toEqual({
      kind: "unchanged",
    });
  });

  test("a recovered forecast, a missing one, and an account whose week just ended are clear", () => {
    expect(decide(weekly({}, { kind: "unused", runsOutAt: null }), true).kind).toBe("clear");
    expect(decide(weekly({ remainingPercent: null }), true).kind).toBe("clear");
    expect(decide({ windows: [] }, true).kind).toBe("clear");
    const refilled = weekly({ remainingPercent: 0 }, { runsOutAt: NOW });
    refilled.windows[0]!.accounts[1] = { remainingPercent: null, resetsAt: NOW - HOUR };
    expect(decide(refilled, true).kind).toBe("clear");
  });
});

describe("which pools are worth the full forecast", () => {
  const account = (usedPercent: number, points: number[], resetsAt = REFILL) => ({
    planWeight: 1,
    usedPercent,
    resetsAt,
    recent: [1, 2, 4, 6].map((hours, index) => ({ hours, points: points[index] ?? 0 })),
  });

  test("a pool that a burst could empty in hours", () => {
    // Sixty left, six an hour: ten hours at this pace, five at twice it.
    expect(subscriptionPoolMayRunOutSoon([account(40, [6, 12, 12, 12])], NOW)).toBe(true);
    expect(subscriptionPoolMayRunOutSoon([account(40, [1, 2, 4, 6])], NOW)).toBe(false);
  });

  test("a pool with little left, however calm, and never one without a current reading", () => {
    expect(subscriptionPoolMayRunOutSoon([account(85, [])], NOW)).toBe(true);
    expect(subscriptionPoolMayRunOutSoon([account(95, []), account(10, [])], NOW)).toBe(false);
    expect(subscriptionPoolMayRunOutSoon([account(95, [], NOW - HOUR)], NOW)).toBe(false);
    expect(subscriptionPoolMayRunOutSoon([], NOW)).toBe(false);
  });
});

test("an open notice changes when the pool runs dry or a time moves materially", () => {
  const told = { state: "running_out", runsOutAt: NOW + 8 * HOUR, returnsAt: REFILL } as const;
  const changed = (over: object) => subscriptionPoolNoticeChanged(told, { ...told, ...over }, NOW);
  expect(changed({})).toBe(false);
  expect(changed({ runsOutAt: NOW + 6.5 * HOUR })).toBe(false);
  expect(changed({ runsOutAt: NOW + 6 * HOUR })).toBe(true);
  expect(changed({ returnsAt: REFILL + 20 * HOUR })).toBe(true);
  expect(changed({ returnsAt: null })).toBe(true);
  expect(changed({ state: "dry", runsOutAt: NOW })).toBe(true);
});
