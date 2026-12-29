import { describe, expect, test } from "bun:test";
import {
  buildSubscriptionUsagePool,
  type SubscriptionUsagePoolInput as Input,
  type SubscriptionUsagePoolWindowId as WindowId,
} from "../src/pool-usage";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const NOW = Date.UTC(2026, 9, 20, 12); // Tuesday; all calendar comparisons explicitly UTC.

function input(): Input {
  return { provider: "test", now: NOW, accounts: [], readings: [], calls: [], historyStart: null };
}
function account(
  data: Input,
  id: string,
  window: WindowId = "five_hour",
  used = 25,
  resetHours = 3,
  planWeight?: number,
): Input["accounts"][number] {
  const row: Input["accounts"][number] = {
    id,
    label: `Account ${id}`,
    plan: null,
    ...(planWeight === undefined ? {} : { planWeight }),
    windows: [
      { id: window, usedPercent: used, observedAt: NOW, resetsAt: NOW + resetHours * HOUR },
    ],
  };
  data.accounts.push(row);
  return row;
}
function reading(
  data: Input,
  id: string,
  window: WindowId,
  at: number,
  usedPercent: number,
  resetsAt = data.accounts.find((row) => row.id === id)!.windows.find((row) => row.id === window)!
    .resetsAt,
) {
  data.readings.push({ connectionId: id, window, observedAt: at, usedPercent, resetsAt });
}
function pace(
  data: Input,
  id: string,
  used: number[],
  window: WindowId = "five_hour",
  stepHours = 1,
) {
  used.forEach((value, index) =>
    reading(data, id, window, NOW - (used.length - 1 - index) * stepHours * HOUR, value),
  );
}
function result(data: Input, window: WindowId = "five_hour") {
  return buildSubscriptionUsagePool(data).windows.find((row) => row.id === window)!;
}
function calibration(
  data: Input,
  id: string,
  capacity: number,
  window: WindowId = "weekly",
  fractions = [5, 5, 5, 5],
  unitScales = [1, 1, 1, 1],
) {
  let used = 0;
  reading(data, id, window, NOW - fractions.length * HOUR, used);
  fractions.forEach((fraction, index) => {
    const start = NOW - (fractions.length - index) * HOUR;
    const units = (((capacity * fraction) / 100) * (unitScales[index] ?? 1)) / 2;
    data.calls.push(
      { connectionId: id, at: start + HOUR / 3, units },
      { connectionId: id, at: start + (2 * HOUR) / 3, units },
    );
    used += fraction;
    reading(data, id, window, start + HOUR, used);
  });
  data.accounts
    .find((row) => row.id === id)!
    .windows.find((row) => row.id === window)!.usedPercent = used;
}

describe("subscription usage pool weights", () => {
  // Adapter integration contract: Codex Plus=1, Pro≈10; Claude Pro=1,
  // Max 5x=5, Max 20x=20; unknown=1. Provider names/tier parsing deliberately
  // stay outside the provider-neutral pure package (check:subscription-core-neutral).
  test("relative tier estimates are dimensionless, provider-owned, and unknown tiers are 1", () => {
    const data = input();
    account(data, "plus", "weekly", 80, 24, 1);
    account(data, "pro", "weekly", 20, 24, 10);
    account(data, "unknown", "weekly", 50, 24);
    const pool = result(data, "weekly");
    expect(pool.accounts.map((row) => row.weight)).toEqual([1, 10, 1]);
    expect(pool.remainingPercent).toBeCloseTo((20 + 800 + 50) / 12);
    expect(pool.accounts.every((row) => row.weightBasis === "plan_estimate")).toBe(true);
  });

  test("supplied 1/5/20 tier estimates preserve their relative capacities", () => {
    const data = input();
    for (const weight of [1, 5, 20]) account(data, String(weight), "weekly", 0, 24, weight);
    expect(result(data, "weekly").accounts.map((row) => row.weight)).toEqual([1, 5, 20]);
  });

  test("calibrates observed capacities and normalizes an unobserved tier to the known anchor", () => {
    const data = input();
    account(data, "base", "weekly", 20, 24, 1);
    account(data, "large", "weekly", 20, 24, 10);
    account(data, "estimate", "weekly", 0, 24, 5);
    calibration(data, "base", 7_000);
    calibration(data, "large", 70_000);
    const pool = result(data, "weekly");
    expect(pool.accounts.map((row) => row.weight)).toEqual([1, 10, 5]);
    expect(pool.accounts.map((row) => row.weightBasis)).toEqual([
      "observed",
      "observed",
      "plan_estimate",
    ]);
    const scaled = structuredClone(data);
    scaled.calls.forEach((call) => {
      call.units *= 1_000_000;
    });
    expect(result(scaled, "weekly")).toEqual(pool);
  });

  test("unknown-tier measured capacities normalize together rather than mixing raw units and 1", () => {
    const data = input();
    account(data, "a", "weekly", 20, 24);
    account(data, "b", "weekly", 20, 24);
    account(data, "c", "weekly", 0, 24);
    calibration(data, "a", 1_000);
    calibration(data, "b", 3_000);
    expect(result(data, "weekly").accounts.map((row) => row.weight)).toEqual([0.5, 1.5, 1]);
  });

  test("calibrated fractional weights keep aggregate percentages within exact bounds", () => {
    for (const window of ["five_hour", "weekly"] as const) {
      const data = input();
      for (const capacity of [9_000, 31_000, 69_000]) {
        const id = String(capacity);
        account(data, id, window, 20, window === "five_hour" ? 1 : 24, 1);
        calibration(data, id, capacity, window);
      }
      // Calibrate against the preceding window, then observe fresh current limits.
      // This avoids conflicting same-timestamp history and snapshot readings.
      const duration = window === "five_hour" ? 5 * HOUR : WEEK;
      for (const row of data.readings) {
        row.observedAt -= duration;
        row.resetsAt! -= duration;
      }
      for (const call of data.calls) call.at -= duration;

      for (const usedPercent of [0, 62.5, 100]) {
        for (const row of data.accounts) row.windows[0]!.usedPercent = usedPercent;
        const pool = result(data, window);
        expect(pool.accounts.map((row) => row.weightBasis)).toEqual([
          "observed",
          "observed",
          "observed",
        ]);
        expect(pool.accounts.map((row) => row.weight)).toEqual([9 / 31, 1, 69 / 31]);
        if (usedPercent === 0) {
          const raw =
            pool.accounts.reduce((total, row) => total + row.weight * row.remainingPercent!, 0) /
            pool.accounts.reduce((total, row) => total + row.weight, 0);
          expect(raw).toBeGreaterThan(100); // Reproduces the rejected API percentage.
          expect(pool.remainingPercent).toBe(100);
        } else if (usedPercent === 100) {
          expect(pool.remainingPercent).toBe(0);
        } else {
          expect(pool.remainingPercent).toBeCloseTo(37.5);
        }
        expect(pool.remainingPercent!).toBeGreaterThanOrEqual(0);
        expect(pool.remainingPercent!).toBeLessThanOrEqual(100);
      }
      data.accounts[0]!.windows[0]!.usedPercent = null;
      // An unknown account is left out; the others still total exactly.
      expect(result(data, window).accounts[0]!.remainingPercent).toBeNull();
      expect(result(data, window).remainingPercent).toBe(0);
    }
  });

  test("median calibration resists a single extreme internal-call sample", () => {
    const data = input();
    account(data, "a", "weekly", 20, 24, 1);
    account(data, "b", "weekly", 20, 24, 1);
    calibration(data, "a", 1_000);
    calibration(data, "b", 2_000, "weekly", [5, 5, 5, 5], [1, 1, 1, 100_000]);
    const weights = result(data, "weekly").accounts;
    expect(weights.every((row) => row.weightBasis === "observed")).toBe(true);
    expect(weights[1]!.weight / weights[0]!.weight).toBeCloseTo(2);
  });

  test("sample count, movement coverage and dispersion thresholds reject unreliable calibration", () => {
    for (const mode of ["few_calls", "low_coverage", "dispersion", "tiny_movement"]) {
      const data = input();
      account(data, "a", "weekly", 20, 24, 10);
      calibration(
        data,
        "a",
        1_000,
        "weekly",
        mode === "tiny_movement" ? [1, 1, 1, 1] : [5, 5, 5, 5],
        mode === "dispersion" ? [1, 10, 100, 1_000] : undefined,
      );
      if (mode === "few_calls") data.calls = data.calls.slice(0, 2);
      if (mode === "low_coverage") {
        data.calls = data.calls.slice(2);
        data.readings[1]!.usedPercent = 16;
      }
      expect(result(data, "weekly").accounts[0]!.weightBasis).toBe("plan_estimate");
      expect(result(data, "weekly").accounts[0]!.weight).toBe(10);
    }
  });

  test("the same accounts can have different relative capacities for each window", () => {
    const data = input();
    for (const id of ["a", "b"]) {
      const row = account(data, id, "five_hour", 40, 1, 1);
      row.windows.push({ id: "weekly", usedPercent: 20, observedAt: NOW, resetsAt: NOW + DAY });
      calibration(data, id, 1_000, "weekly");
      pace(data, id, id === "a" ? [0, 5, 10, 15, 20] : [0, 10, 20, 30, 40]);
      row.windows[0]!.usedPercent = id === "a" ? 20 : 40;
    }
    const short = result(data).accounts;
    const long = result(data, "weekly").accounts;
    expect(short[1]!.weight / short[0]!.weight).toBeCloseTo(0.5);
    expect(long[1]!.weight / long[0]!.weight).toBeCloseTo(1);
  });

  test("small percentage movements from frequent polls accumulate for calibration", () => {
    const data = input();
    account(data, "a", "five_hour", 20, 3, 1);
    pace(
      data,
      "a",
      Array.from({ length: 121 }, (_, index) => index / 6),
      "five_hour",
      1 / 60,
    );
    for (let minute = 1; minute <= 120; minute++) {
      data.calls.push({ connectionId: "a", at: NOW - (120 - minute) * 60_000, units: 10 });
    }
    expect(result(data).accounts[0]!.weightBasis).toBe("observed");
  });
});

describe("subscription usage pool forecast", () => {
  test("actual percentage movement predicts external usage even with no internal calls", () => {
    const data = input();
    account(data, "a", "five_hour", 90);
    pace(data, "a", [80, 85, 90]);
    const forecast = result(data).forecast;
    expect(forecast.kind).toBe("runs_out");
    expect(forecast.runsOutAt).toBeCloseTo(NOW + 2 * HOUR, 0);
    expect(forecast.nextResetAt).toBe(NOW + 3 * HOUR);
    expect(forecast.lowestPercent).toBeCloseTo(0);
    expect(forecast.unusedPercent).toBeNull();
  });

  test("unused capacity and lowest pool point account for the exact fractional reset", () => {
    const data = input();
    account(data, "a", "five_hour", 20, 2.5);
    pace(data, "a", [0, 10, 20]);
    const forecast = result(data).forecast;
    expect(forecast.kind).toBe("unused");
    expect(forecast.nextResetAt).toBe(NOW + 2.5 * HOUR);
    expect(forecast.unusedPercent).toBeCloseTo(55);
    expect(forecast.lowestPercent).toBeCloseTo(55);
  });

  test("redistributes from depleted accounts instead of projecting negative individual limits", () => {
    const data = input();
    account(data, "a", "five_hour", 100, 2);
    account(data, "b", "five_hour", 0, 3);
    pace(data, "a", [80, 90, 100]);
    pace(data, "b", [0, 0, 0]);
    const forecast = result(data).forecast;
    expect(forecast.kind).toBe("unused");
    // B serves 20% before A resets, then both serve 5%; B expires with 75%.
    expect(forecast.unusedPercent).toBeCloseTo(37.5);
    expect(forecast.lowestPercent).toBeCloseTo(40);
  });

  test("an early account refill can prevent exhaustion before the later account reset", () => {
    const data = input();
    account(data, "a", "five_hour", 95, 0.5);
    account(data, "b", "five_hour", 95, 3);
    pace(data, "a", [85, 90, 95]);
    pace(data, "b", [85, 90, 95]);
    expect(result(data).forecast.kind).toBe("unused");
    expect(result(data).forecast.lowestPercent).toBeCloseTo(2.5);
  });

  test("reports the first exhaustion and next reset even if a later refill recovers the pool", () => {
    const data = input();
    account(data, "a", "five_hour", 99, 0.5);
    account(data, "b", "five_hour", 99, 3);
    pace(data, "a", [89, 94, 99]);
    pace(data, "b", [89, 94, 99]);
    const forecast = result(data).forecast;
    expect(forecast.kind).toBe("runs_out");
    expect(forecast.runsOutAt).toBeCloseTo(NOW + 0.2 * HOUR, 0);
    expect(forecast.nextResetAt).toBe(NOW + 0.5 * HOUR);
    expect(forecast.lowestPercent).toBe(0);
  });

  test("current exhaustion is observable without historical demand", () => {
    const data = input();
    account(data, "a", "five_hour", 100, 0.25);
    expect(result(data).forecast).toMatchObject({
      kind: "runs_out",
      runsOutAt: NOW,
      lowestPercent: 0,
    });
  });

  test("explicit zero movement is evidence, whereas an empty call log is not", () => {
    const data = input();
    account(data, "a", "five_hour", 0);
    expect(result(data).forecast.kind).toBe("insufficient_history");
    pace(data, "a", [0, 0, 0]);
    expect(result(data).forecast).toMatchObject({
      kind: "unused",
      unusedPercent: 100,
      lowestPercent: 100,
    });
  });

  test("a flat exhausted account cannot assert zero demand in a partly usable pool", () => {
    const data = input();
    account(data, "a", "five_hour", 100, 3);
    account(data, "b", "five_hour", 0, 3);
    pace(data, "a", [100, 100, 100]);
    pace(data, "b", [0, 0, 0]);
    expect(result(data).forecast.kind).toBe("runs_out");
    expect(result(data).forecast.basis).toContain("Last-reset average fallback");
  });

  test("an exhausted observed pool reports runout even without a known reset", () => {
    const data = input();
    account(data, "a", "five_hour", 100).windows[0]!.resetsAt = null;
    expect(result(data).forecast).toMatchObject({
      kind: "runs_out",
      runsOutAt: NOW,
      nextResetAt: null,
    });
  });

  test("sparse history uses last-reset pace only when positive usage and elapsed time are known", () => {
    const data = input();
    account(data, "a", "five_hour", 20, 3);
    expect(result(data).forecast.kind).toBe("unused");
    expect(result(data).forecast.unusedPercent).toBeCloseTo(50);
    expect(result(data).forecast.basis).toContain("Last-reset average fallback");
    data.accounts[0]!.windows[0]!.resetsAt = null;
    expect(result(data).remainingPercent).toBe(80);
    expect(result(data).forecast.kind).toBe("insufficient_history");
  });

  test("frequent polls accumulate into useful stable samples", () => {
    const data = input();
    account(data, "a", "five_hour", 20, 3);
    pace(
      data,
      "a",
      Array.from({ length: 121 }, (_, index) => index / 6),
      "five_hour",
      1 / 60,
    );
    expect(result(data).forecast.basis).toStartWith("Observed percentage movements");
    expect(result(data).forecast.unusedPercent).toBeCloseTo(50);
  });

  test("historical reset changes and downward corrections are never negative demand", () => {
    const data = input();
    account(data, "a", "five_hour", 20, 3);
    reading(data, "a", "five_hour", NOW - 4 * HOUR, 80, NOW - 2 * HOUR);
    reading(data, "a", "five_hour", NOW - 3 * HOUR, 90, NOW - 2 * HOUR);
    pace(data, "a", [40, 10, 20]);
    const pool = result(data);
    expect(pool.accounts[0]!.weightBasis).toBe("plan_estimate");
    expect(pool.forecast.lowestPercent).toBeGreaterThanOrEqual(0);
    expect(pool.forecast.unusedPercent ?? 0).toBeLessThanOrEqual(100);
  });

  test("calls shape intervals without replacing observed movement with internal usage magnitude", () => {
    const data = input();
    account(data, "a", "five_hour", 40, 1);
    pace(data, "a", [0, 20, 40], "five_hour", 2);
    for (const start of [NOW - 4 * HOUR, NOW - 2 * HOUR]) {
      for (const minutes of [10, 20, 30])
        data.calls.push({ connectionId: "a", at: start + minutes * 60_000, units: 10 });
    }
    const shaped = result(data);
    expect(shaped.forecast.basis).toContain("Observed percentage movements");
    expect(shaped.forecast.basis).toContain("last-hour adjustment 0.50x");
    const scaled = structuredClone(data);
    scaled.calls.forEach((call) => {
      call.units *= 1e9;
    });
    expect(result(scaled)).toEqual(shaped);
  });

  test("one call-size outlier does not dominate hourly shape", () => {
    const data = input();
    account(data, "a", "five_hour", 20, 1);
    pace(data, "a", [0, 10, 20], "five_hour", 2);
    for (let hours = 3.5; hours > 0; hours -= 0.5)
      data.calls.push({ connectionId: "a", at: NOW - hours * HOUR, units: 1 });
    data.calls[0]!.units = 1e12;
    expect(result(data).forecast.unusedPercent).toBeGreaterThan(65);
    expect(result(data).forecast.unusedPercent).toBeLessThan(80);
  });

  test("a weekly pool walks through all staggered resets, not just the earliest", () => {
    const data = input();
    account(data, "a", "weekly", 20, 1.25);
    account(data, "b", "weekly", 20, 30.5);
    pace(data, "a", [18, 19, 20], "weekly");
    pace(data, "b", [18, 19, 20], "weekly");
    const forecast = result(data, "weekly").forecast;
    expect(forecast.kind).toBe("unused");
    expect(forecast.nextResetAt).toBe(NOW + 1.25 * HOUR);
    expect(forecast.unusedPercent).toBeCloseTo((78.75 + 49.5) / 2);
    expect(forecast.lowestPercent).toBeCloseTo((70.75 + 49.5) / 2);
  });
});

describe("weekly included utilization", () => {
  test("sums leftover at each account's own staggered reset rather than at the pool horizon", () => {
    const data = input();
    account(data, "a", "weekly", 20, 1.25);
    account(data, "b", "weekly", 20, 30.5);
    pace(data, "a", [18, 19, 20], "weekly");
    pace(data, "b", [18, 19, 20], "weekly");
    const forecast = result(data, "weekly").forecast;
    expect(forecast.utilizationPercent).toBeCloseTo(100 - (78.75 + 49.5) / 2);
    expect(forecast.kind).toBe("unused");
  });

  test("uses plan size for the weighted reset remainder, including usage already consumed", () => {
    const data = input();
    account(data, "large", "weekly", 20, 1, 10);
    account(data, "small", "weekly", 20, 3, 1);
    pace(data, "large", [18, 19, 20], "weekly");
    pace(data, "small", [18, 19, 20], "weekly");
    expect(result(data, "weekly").forecast.utilizationPercent).toBeCloseTo(
      100 - (10 * 79 + 77) / 11,
    );
  });

  test("all-unused pools have zero utilization only with observed zero movement", () => {
    const data = input();
    for (const [id, reset, weight] of [
      ["a", 3, 10],
      ["b", 48, 1],
    ] as const) {
      account(data, id, "weekly", 0, reset, weight);
      pace(data, id, [0, 0, 0], "weekly");
    }
    expect(result(data, "weekly").forecast).toMatchObject({
      kind: "unused",
      utilizationPercent: 0,
      unusedPercent: 100,
    });
    data.readings = [];
    expect(result(data, "weekly").forecast.utilizationPercent).toBeNull();
  });

  test("runout precedes relief and still computes each first-reset remainder", () => {
    const data = input();
    account(data, "a", "weekly", 99, 0.5);
    account(data, "b", "weekly", 99, 1);
    pace(data, "a", [89, 94, 99], "weekly");
    pace(data, "b", [89, 94, 99], "weekly");
    const forecast = result(data, "weekly").forecast;
    expect(forecast.kind).toBe("runs_out");
    expect(forecast.runsOutAt).toBeCloseTo(NOW + 0.2 * HOUR, 0);
    expect(forecast.nextResetAt).toBe(NOW + 0.5 * HOUR);
    expect(forecast.utilizationPercent).toBe(100);
  });

  test("exhaustion exactly at a replenishing reset is not a runout before relief", () => {
    const data = input();
    account(data, "a", "weekly", 98, 2);
    pace(data, "a", [96, 97, 98], "weekly");
    expect(result(data, "weekly").forecast).toMatchObject({
      kind: "unused",
      runsOutAt: null,
      utilizationPercent: 100,
    });
  });
});

describe("calendar profiles and bounded trend", () => {
  function calendar(currentRate: number, previousRate: number, hours = 12): Input {
    const data = input();
    const monday = NOW - 36 * HOUR;
    account(data, "a", "weekly", hours * currentRate, 24);
    for (let week = 0; week <= 1; week++) {
      for (let hour = 0; hour <= hours; hour++) {
        reading(
          data,
          "a",
          "weekly",
          monday - week * WEEK + hour * HOUR,
          hour * (week ? previousRate : currentRate),
          NOW + DAY - week * WEEK,
        );
      }
    }
    data.historyStart = NOW - 14 * DAY;
    return data;
  }

  test("compares this UTC calendar week's completed hours against exactly the same prior hours", () => {
    const pool = result(calendar(0.2, 0.1), "weekly");
    expect(pool.forecast.basis).toContain("same-hours weekly trend 1.41x");
    expect(pool.forecast.basis).not.toContain("last-hour adjustment");
  });

  test("weekly trend changes projected consumption, not just its explanation", () => {
    const data = calendar(0.2, 0.1);
    const trended = result(data, "weekly");
    data.readings = data.readings.filter((row) => row.observedAt >= NOW - WEEK);
    const untrended = result(data, "weekly");
    expect(trended.forecast.kind).toBe("unused");
    expect(untrended.forecast.kind).toBe("unused");
    const trendDemand = trended.remainingPercent! - trended.forecast.unusedPercent!;
    const plainDemand = untrended.remainingPercent! - untrended.forecast.unusedPercent!;
    expect(trendDemand / plainDemand).toBeCloseTo(Math.sqrt(2));
  });

  test("last-seven-day hour-of-week shape changes the exact projected exhaustion time", () => {
    function shaped(values: number[]) {
      const data = input();
      account(data, "a", "weekly", 99, 24);
      // The hours just ahead follow the pool's recent pace; the usual week shapes the rest.
      values.forEach((used, index) =>
        reading(data, "a", "weekly", NOW - WEEK + (12 + index) * HOUR, used, NOW - WEEK + DAY),
      );
      pace(data, "a", [99, 99, 99], "weekly");
      return result(data, "weekly").forecast;
    }
    const early = shaped([0, 5, 5, 5]);
    const late = shaped([0, 0, 0, 5]);
    expect(early.runsOutAt).toBeCloseTo(NOW + 12.2 * HOUR, 0);
    expect(late.runsOutAt).toBeCloseTo(NOW + 14.2 * HOUR, 0);
  });

  test("trend is bounded and incomplete paired coverage does not establish a trend", () => {
    expect(result(calendar(4, 0.1), "weekly").forecast.basis).toContain(
      "same-hours weekly trend 2.00x",
    );
    expect(result(calendar(0.1, 4), "weekly").forecast.basis).toContain(
      "same-hours weekly trend 0.50x",
    );
    expect(result(calendar(0.2, 0.1, 2), "weekly").forecast.basis).toContain(
      "same-hours weekly trend 1.00x",
    );
  });

  test("future observations and unrelated accounts cannot affect profile or trend", () => {
    const data = calendar(0.2, 0.1);
    const expected = result(data, "weekly");
    reading(data, "a", "weekly", NOW + HOUR, 100);
    data.readings.push({
      connectionId: "not_in_pool",
      window: "weekly",
      usedPercent: 100,
      observedAt: NOW,
      resetsAt: NOW + HOUR,
    });
    data.calls.push({ connectionId: "not_in_pool", at: NOW, units: 1e20 });
    expect(result(data, "weekly")).toEqual(expected);
  });

  test("history is bounded to 14 days and honors the actual retention start", () => {
    const data = calendar(0.2, 0.1);
    reading(data, "a", "weekly", NOW - 30 * DAY, 0, NOW - 24 * DAY);
    expect(result(data, "weekly").forecast.historyDays).toBe(8.5);
    data.historyStart = NOW - 2 * DAY;
    expect(result(data, "weekly").forecast.historyDays).toBe(1.5);
    expect(result(data, "weekly").forecast.basis).toContain("same-hours weekly trend 1.00x");
  });

  /** Calm days, then `points` percentage points in each of the last hours. */
  function burst(points: number[], left = 60, ids = ["a"]) {
    const data = input();
    const calm = 96 - points.length;
    const before = 100 - left - points.reduce((sum, value) => sum + value, 0);
    for (const id of ids) {
      account(data, id, "weekly", 100 - left, 72);
      for (let hour = 0; hour <= calm; hour++) {
        reading(data, id, "weekly", NOW - (96 - hour) * HOUR, (before * hour) / calm);
      }
      points.reduce((used, value, index) => {
        reading(data, id, "weekly", NOW - (points.length - 1 - index) * HOUR, used + value);
        return used + value;
      }, before);
    }
    data.historyStart = NOW - 14 * DAY;
    return result(data, "weekly").forecast;
  }

  test("a burst that lasts moves the weekly forecast to when it really runs out", () => {
    // Six points an hour from forty left is under seven hours, however calm it was before.
    const forecast = burst([6, 6, 6, 6, 6], 40);
    expect(forecast.kind).toBe("runs_out");
    expect(forecast.runsOutAt!).toBeGreaterThan(NOW + 6 * HOUR);
    expect(forecast.runsOutAt!).toBeLessThan(NOW + 8 * HOUR);
    // It says less while it is short, and a pool's accounts are followed together.
    expect(burst([6, 6], 40).runsOutAt!).toBeGreaterThan(forecast.runsOutAt!);
    expect(burst([6, 6, 6, 6, 6], 40, ["a", "b"]).runsOutAt! / HOUR).toBeCloseTo(
      forecast.runsOutAt! / HOUR,
    );
  });

  test("one busy hour does not rewrite the week", () => {
    const calm = burst([0]);
    const busy = burst([6]);
    expect(calm.kind).toBe("unused");
    expect(busy.kind).toBe("unused");
    // It counts for about three more hours like it, spread over the next twelve.
    expect(calm.lowestPercent! - busy.lowestPercent!).toBeLessThan(18);
  });

  test("once a burst is over the weekly forecast settles again", () => {
    expect(burst([6, 6, 6, 6, 0, 0, 0, 0, 0, 0, 0, 0]).kind).toBe("unused");
  });

  test("a newly observed account is paced over the time it was observed", () => {
    const data = input();
    account(data, "a", "weekly", 60, 24);
    pace(data, "a", [40, 50, 60], "weekly");
    expect(result(data, "weekly").forecast.runsOutAt).toBeCloseTo(NOW + 4 * HOUR, 0);
  });
});

describe("capacity usable across both limits", () => {
  function short(row: Input["accounts"][number], used: number, resetHours: number | null) {
    row.windows.push({
      id: "five_hour",
      usedPercent: used,
      observedAt: NOW,
      resetsAt: resetHours === null ? null : NOW + resetHours * HOUR,
    });
  }

  test("reported six-account Claude case has no usable capacity despite 44% weekly on one Max", () => {
    const data = input();
    for (let index = 0; index < 6; index++) {
      const row = account(
        data,
        `${index}`,
        "weekly",
        index === 3 ? 56 : 100,
        48 + index,
        index === 0 ? 1 : 5,
      );
      short(row, index === 3 ? 100 : 0, index === 3 ? 2 : null);
    }
    const weekly = result(data, "weekly");
    expect(weekly.accounts[3]!.remainingPercent).toBe(44);
    expect(weekly.remainingPercent).toBe(0);
    expect(weekly.forecast.utilizationPercent).toBeNull();
    expect(weekly.forecast).toMatchObject({
      kind: "runs_out",
      runsOutAt: NOW,
      nextResetAt: NOW + 2 * HOUR,
    });
    // The weekly-only total used to be 8.46%, rounded to the screenshot's 8%.
    data.accounts[3]!.windows.pop();
    expect(result(data, "weekly").remainingPercent).toBeCloseTo((44 * 5) / 26);
  });

  test("mixed pool keeps blocked capacity in the denominator but not the available numerator", () => {
    const data = input();
    account(data, "open", "weekly", 40, 48, 1);
    short(account(data, "held", "weekly", 10, 48, 5), 100, 2);
    expect(result(data, "weekly").remainingPercent).toBe(10);
    expect(result(data, "weekly").accounts[1]!.remainingPercent).toBe(90);
  });

  test("both limits must end before an account returns, then choose the earliest usable account", () => {
    const data = input();
    short(account(data, "both", "weekly", 100, 1), 100, 3);
    short(account(data, "other", "weekly", 100, 2), 100, 0.5);
    for (const window of buildSubscriptionUsagePool(data).windows) {
      expect(window.remainingPercent).toBe(0);
      expect(window.forecast.nextResetAt).toBe(NOW + 2 * HOUR);
    }
  });

  test("unknown-duration rejection blocks capacity without inventing a return time", () => {
    const data = input();
    const row = account(data, "held", "weekly", 56, 48);
    row.blocked = { five_hour: null };
    expect(result(data, "weekly")).toMatchObject({
      remainingPercent: 0,
      forecast: { nextResetAt: null },
    });
    expect(result(data, "five_hour").accounts[0]).toMatchObject({
      remainingPercent: 0,
      resetsAt: null,
    });
  });

  test("a known binding limit is zero usable capacity even when the weekly reading is missing", () => {
    const data = input();
    account(data, "held", "five_hour", 100, 2);
    expect(result(data, "weekly")).toMatchObject({
      remainingPercent: 0,
      forecast: { nextResetAt: null },
    });
    expect(result(data, "weekly").accounts[0]!.remainingPercent).toBeNull();
  });

  test("an expired short-window block does not keep withholding current weekly capacity", () => {
    const data = input();
    const row = account(data, "held", "weekly", 56, 48);
    short(row, 100, 0);
    row.blocked = { five_hour: NOW - 1 };
    expect(result(data, "weekly").remainingPercent).toBe(44);
    expect(result(data, "five_hour").remainingPercent).toBeNull();
  });

  test("forecast cannot consume held capacity and names its return rather than a weekly reset", () => {
    const data = input();
    account(data, "open", "weekly", 90, 48);
    short(account(data, "held", "weekly", 80, 48), 100, 2);
    pace(data, "open", [70, 80, 90], "weekly");
    pace(data, "held", [60, 70, 80], "weekly");
    expect(result(data, "weekly")).toMatchObject({
      remainingPercent: 5,
      forecast: { kind: "runs_out", nextResetAt: NOW + 2 * HOUR },
    });
    expect(result(data, "weekly").forecast.runsOutAt).toBeCloseTo(NOW + 0.5 * HOUR, 0);
  });

  test("a short-window return reopens remaining weekly capacity in a mixed pool", () => {
    const data = input();
    account(data, "open", "weekly", 90, 4);
    short(account(data, "held", "weekly", 0, 4), 100, 0.25);
    pace(data, "open", [70, 80, 90], "weekly");
    pace(data, "held", [0, 0, 0], "weekly");
    expect(result(data, "weekly").forecast.kind).toBe("unused");
  });

  test("weekly-only plans never read as five-hour exhaustion when one is at its weekly limit", () => {
    const data = input();
    account(data, "open", "weekly", 30, 5 * 24, 10).absentWindows = ["five_hour"];
    account(data, "spent", "weekly", 100, 3 * 24, 10).absentWindows = ["five_hour"];
    const fiveHour = result(data, "five_hour");
    expect(fiveHour.remainingPercent).toBeNull();
    expect(fiveHour.forecast).toMatchObject({
      kind: "insufficient_history",
      basis: "No account has this limit.",
      runsOutAt: null,
    });
    expect(fiveHour.accounts.map((row) => row.remainingPercent)).toEqual([null, null]);
    // Without the hint the spent account alone used to read as the whole window.
    for (const row of data.accounts) delete row.absentWindows;
    expect(result(data, "five_hour")).toMatchObject({
      remainingPercent: 0,
      forecast: { basis: "Observed pool exhaustion." },
    });
    for (const row of data.accounts) row.absentWindows = ["five_hour"];
    expect(result(data, "weekly").remainingPercent).toBe(35);
  });

  test("a five-hour window covers only the accounts that have one", () => {
    const data = input();
    short(account(data, "plus", "weekly", 20, 5 * 24, 1), 40, 2);
    account(data, "weekly-only", "weekly", 100, 3 * 24, 10).absentWindows = ["five_hour"];
    expect(result(data, "five_hour").remainingPercent).toBe(60);
    // The weekly total still counts the spent account as nothing usable.
    expect(result(data, "weekly").remainingPercent).toBeCloseTo((80 * 1) / 11);
  });

  test("a refusal of a window outranks a reading that said the account has none", () => {
    const data = input();
    const row = account(data, "refused", "weekly", 30, 5 * 24);
    row.absentWindows = ["five_hour"];
    row.blocked = { five_hour: NOW + 2 * HOUR };
    expect(result(data, "five_hour")).toMatchObject({
      remainingPercent: 0,
      accounts: [{ remainingPercent: 0, resetsAt: NOW + 2 * HOUR }],
    });
    expect(result(data, "weekly").remainingPercent).toBe(0);
  });
});

describe("unknown and stale coverage", () => {
  test("both limits remain visible when every window is absent", () => {
    const data = input();
    data.accounts.push({ id: "a", label: "Absent", plan: null, windows: [] });
    const pool = buildSubscriptionUsagePool(data);
    expect(pool.observedAt).toBeNull();
    expect(pool.windows.map((window) => window.id)).toEqual(["five_hour", "weekly"]);
    for (const window of pool.windows) {
      expect(window.remainingPercent).toBeNull();
      expect(window.accounts).toHaveLength(1);
      expect(window.accounts[0]!.remainingPercent).toBeNull();
      expect(window.forecast.kind).toBe("insufficient_history");
    }
  });

  test("one missing account is left out of the total and forecast, and stays listed as unknown", () => {
    const data = input();
    account(data, "known", "five_hour", 0, 3, 10);
    data.accounts.push({ id: "missing", label: "Missing", plan: null, windows: [] });
    const pool = result(data);
    expect(pool.remainingPercent).toBe(100);
    expect(pool.accounts[0]!.remainingPercent).toBe(100);
    expect(pool.accounts[1]!.remainingPercent).toBeNull();
  });

  test("a past or exact-now reset never fabricates a full account", () => {
    for (const offset of [-HOUR, 0]) {
      const data = input();
      account(data, "a", "five_hour", 100);
      data.accounts[0]!.windows[0]!.resetsAt = NOW + offset;
      expect(result(data).remainingPercent).toBeNull();
      expect(result(data).forecast.kind).toBe("insufficient_history");
    }
  });

  test("a reading stays current until its reset; without a reset, freshness is bounded by window policy", () => {
    for (const [window, ttl] of [
      ["five_hour", HOUR],
      ["weekly", DAY],
    ] as const) {
      const data = input();
      account(data, "a", window, 20, 1);
      data.accounts[0]!.windows[0]!.observedAt = NOW - ttl - 1;
      // Usage only grows within a window: the older reading is still what the list shows.
      expect(result(data, window).remainingPercent).toBe(80);
      data.accounts[0]!.windows[0]!.resetsAt = null;
      expect(result(data, window).remainingPercent).toBeNull();
      expect(result(data, window).accounts[0]!.observedAt).toBe(NOW - ttl - 1);
    }
  });

  test("a usage-limit block counts as nothing left until it ends, whatever the last percentage said", () => {
    const data = input();
    account(data, "open", "weekly", 40, 48, 1);
    const blocked = account(data, "blocked", "weekly", 10, 48, 1);
    blocked.blocked = { weekly: NOW + 30 * HOUR };
    const pool = result(data, "weekly");
    expect(pool.accounts[1]!.remainingPercent).toBe(0);
    expect(pool.accounts[1]!.resetsAt).toBe(NOW + 30 * HOUR);
    expect(pool.remainingPercent).toBe(30);
    blocked.blocked = { weekly: NOW - 1 };
    expect(result(data, "weekly").remainingPercent).toBe(75);
  });

  test("a newer explicit unknown does not resurrect historical remaining", () => {
    const data = input();
    const row = account(data, "a");
    row.windows[0]!.usedPercent = null;
    reading(data, "a", "five_hour", NOW - 10_000, 0);
    expect(result(data).remainingPercent).toBeNull();
  });

  test("invalid numeric observations are unknown and cannot leak NaN into output", () => {
    for (const used of [NaN, Infinity, -1, 101]) {
      const data = input();
      account(data, "a", "five_hour", used);
      const pool = result(data);
      expect(pool.remainingPercent).toBeNull();
      expect(pool.accounts[0]!.remainingPercent).toBeNull();
    }
  });

  test("a future timestamp or reset beyond the window duration is not fresh coverage", () => {
    const data = input();
    const row = account(data, "a");
    row.windows[0]!.observedAt = NOW + 1;
    expect(result(data).remainingPercent).toBeNull();
    row.windows[0]!.observedAt = NOW;
    row.windows[0]!.resetsAt = NOW + 6 * HOUR;
    expect(result(data).remainingPercent).toBeNull();
  });

  test("identical duplicate reads are harmless and conflicting duplicates do not calibrate", () => {
    const data = input();
    account(data, "a", "weekly", 20, 24, 1);
    calibration(data, "a", 1_000);
    const expected = result(data, "weekly");
    data.readings.push(...structuredClone(data.readings));
    expect(result(data, "weekly")).toEqual(expected);
    data.readings.push({ ...data.readings[2]!, usedPercent: 99 });
    expect(result(data, "weekly").accounts[0]!.weightBasis).toBe("plan_estimate");
  });

  test("empty pools are unknown, inputs are not mutated, and output contains no call units", () => {
    expect(result(input()).remainingPercent).toBeNull();
    const data = input();
    account(data, "a", "weekly", 20, 24, 1);
    calibration(data, "a", 1_000);
    const before = structuredClone(data);
    const pool = buildSubscriptionUsagePool(data);
    expect(data).toEqual(before);
    expect(JSON.stringify(pool)).not.toContain('"units"');
    expect(JSON.stringify(pool)).not.toContain('"calls"');
  });

  test("duplicate account ids and invalid clocks fail explicitly", () => {
    const data = input();
    account(data, "a");
    account(data, "a");
    expect(() => buildSubscriptionUsagePool(data)).toThrow("account ids must be unique");
    expect(() => buildSubscriptionUsagePool({ ...input(), now: NaN })).toThrow("timestamp");
  });

  test("constant demand conserves pool capacity across differing weights and depleted accounts", () => {
    for (let seed = 0; seed < 60; seed++) {
      const data = input();
      const horizonHours = 1 + (seed % 9) / 4;
      let capacity = 0;
      let remaining = 0;
      let rate = 0;
      for (let index = 0; index < 3; index++) {
        const weight = [1, 5, 10][index]!;
        const used = 30 + ((seed * 7 + index * 17) % 66);
        const hourly = 1 + ((seed + index * 3) % 10);
        const id = String(index);
        account(data, id, "five_hour", used, horizonHours, weight);
        pace(data, id, [used - 2 * hourly, used - hourly, used]);
        capacity += weight;
        remaining += (weight * (100 - used)) / 100;
        rate += (weight * hourly) / 100;
      }
      const forecast = result(data).forecast;
      const exhaustHours = remaining / rate;
      if (exhaustHours <= horizonHours) {
        expect(forecast.kind).toBe("runs_out");
        expect(forecast.runsOutAt).toBeCloseTo(NOW + exhaustHours * HOUR, 0);
        expect(forecast.lowestPercent).toBeCloseTo(0);
      } else {
        const unused = ((remaining - rate * horizonHours) / capacity) * 100;
        expect(forecast.kind).toBe("unused");
        expect(forecast.unusedPercent).toBeCloseTo(unused);
        expect(forecast.lowestPercent).toBeCloseTo(unused);
      }
    }
  });
});

/**
 * The history read's call totals: a connection's calls between two consecutive
 * readings (of any window) within one UTC hour, at the last of them.
 */
function callTotals(data: Input): Input {
  const totals = new Map<string, Input["calls"][number]>();
  for (const call of [...data.calls].sort((a, b) => a.at - b.at)) {
    const stretch = data.readings.filter(
      (row) => row.connectionId === call.connectionId && row.observedAt < call.at,
    ).length;
    const key = `${call.connectionId}:${stretch}:${Math.floor(call.at / HOUR)}`;
    const total = totals.get(key);
    totals.set(
      key,
      total
        ? {
            ...total,
            at: call.at,
            units: total.units + call.units,
            count: (total.count ?? 1) + (call.count ?? 1),
          }
        : { ...call },
    );
  }
  return { ...data, calls: [...totals.values()] };
}

describe("call totals", () => {
  test("totals of equal calls forecast exactly as the single calls", () => {
    const data = input();
    account(data, "a", "five_hour", 40, 1);
    pace(data, "a", [0, 20, 40], "five_hour", 2);
    for (const start of [NOW - 4 * HOUR, NOW - 2 * HOUR]) {
      for (const minutes of [10, 20, 30])
        data.calls.push({ connectionId: "a", at: start + minutes * 60_000, units: 10 });
    }
    account(data, "base", "weekly", 20, 24, 1);
    account(data, "large", "weekly", 20, 24, 10);
    calibration(data, "base", 7_000);
    calibration(data, "large", 70_000);
    const totals = callTotals(data);
    expect(totals.calls.length).toBeLessThan(data.calls.length);
    expect(totals.calls.some((call) => (call.count ?? 1) > 1)).toBe(true);
    for (const window of ["five_hour", "weekly"] as const)
      expect(result(totals, window)).toEqual(result(data, window));
    expect(result(totals, "weekly").accounts.map((row) => row.weightBasis)).toEqual([
      "plan_estimate",
      "observed",
      "observed",
    ]);
  });

  test("a total counts its calls toward the evidence needed for calibration", () => {
    const data = input();
    account(data, "a", "weekly", 20, 24);
    account(data, "b", "weekly", 20, 24);
    calibration(data, "a", 1_000);
    calibration(data, "b", 3_000);
    const totals = callTotals(data);
    expect(totals.calls).toHaveLength(8);
    expect(totals.calls.every((call) => call.count === 2)).toBe(true);
    expect(result(totals, "weekly").accounts.map((row) => row.weight)).toEqual([0.5, 1.5]);
  });

  test("an outlier in a total is capped at its average call", () => {
    const data = input();
    account(data, "a", "five_hour", 20, 1);
    pace(data, "a", [0, 10, 20], "five_hour", 2);
    for (let hours = 3.5; hours > 0; hours -= 0.5)
      data.calls.push({ connectionId: "a", at: NOW - hours * HOUR, units: 1 });
    data.calls[0]!.units = 1e12;
    const forecast = result(callTotals(data)).forecast;
    expect(forecast.unusedPercent).toBeGreaterThan(65);
    expect(forecast.unusedPercent).toBeLessThan(80);
  });

  test("a total that is not a whole number of calls is ignored", () => {
    const data = input();
    account(data, "a", "weekly", 20, 24);
    account(data, "b", "weekly", 20, 24);
    calibration(data, "a", 1_000);
    calibration(data, "b", 3_000);
    const broken = structuredClone(data);
    for (const call of broken.calls) call.count = 0.5;
    expect(result(broken, "weekly").accounts.map((row) => row.weightBasis)).toEqual([
      "plan_estimate",
      "plan_estimate",
    ]);
  });
});
