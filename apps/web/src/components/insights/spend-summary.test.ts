import { expect, test } from "bun:test";

import {
  dailyCredits,
  parseSpendSearch,
  spendSearchParams,
  spendSummary,
  spendWindow,
} from "./spend-summary";
import { emptyMeasures } from "./usage-contract";

const NOW = new Date("2026-12-07T15:30:00Z");

test("the window is 14 UTC days ending today, or a week after an older focus day", () => {
  const plain = spendWindow(undefined, NOW);
  expect(plain).toMatchObject({ from: "2026-11-24", to: "2026-12-07", focus: null });
  expect(plain.days).toHaveLength(14);
  expect(spendWindow("2026-12-07T13:07Z", NOW)).toMatchObject({
    from: "2026-11-24",
    to: "2026-12-07",
    focus: "2026-12-07",
  });
  // A spike two weeks ago sits mid-chart, with the week after it.
  expect(spendWindow("2026-11-20T23:59Z", NOW)).toMatchObject({
    from: "2026-11-13",
    to: "2026-11-26",
    focus: "2026-11-20",
  });
  // Future and ancient moments are ignored.
  expect(spendWindow("2026-12-08T00:00Z", NOW).focus).toBeNull();
  expect(spendWindow("2024-01-01T00:00Z", NOW).focus).toBeNull();
});

test("daily credits fill missing days with zero and sum the charged credits per UTC day", () => {
  const window = spendWindow(undefined, NOW);
  const point = (start: string, chargedMicros: number) => ({
    start,
    measures: { ...emptyMeasures(), chargedMicros },
  });
  const values = dailyCredits(
    { series: [point("2026-12-06T00:00:00.000Z", 2_000_000), point("2026-12-07T00:00:00Z", 5)] },
    window.days,
  );
  expect(values.slice(-3)).toEqual([0, 2_000_000, 5]);
  expect(values.reduce((sum, value) => sum + value, 0)).toBe(2_000_005);
});

test("the summary compares the focus day with a usual day in the notice's unit", () => {
  const window = spendWindow("2026-12-07T13:07Z", NOW);
  const values = [...Array.from({ length: 13 }, () => 2_000_000), 31_200_000];
  const summary = spendSummary(values, window, NOW);
  expect(summary.usual).toBe(2_000_000);
  expect(summary.focus).toBe(31_200_000);
  expect(summary.sentence).toBe("$31.20 today, 16× a usual day.");
  expect(spendSummary([...values.slice(0, 13), 2_500_000], window, NOW).sentence).toBe(
    "$2.50 today, close to a usual day.",
  );
  expect(spendSummary([...values.slice(0, 13), 0], window, NOW).sentence).toBe(
    "No credits were used today.",
  );
  expect(spendSummary([...Array(13).fill(0), 4_000_000], window, NOW).sentence).toBe(
    "$4.00 today, with almost none on other days.",
  );
  const older = spendWindow("2026-11-20T10:00Z", NOW);
  const spike = older.days.map((day) => (day === "2026-11-20" ? 9_000_000 : 3_000_000));
  expect(spendSummary(spike, older, NOW).sentence).toBe("$9.00 on Nov 20, 3× a usual day.");
  const plain = spendWindow(undefined, NOW);
  expect(spendSummary(Array(14).fill(1_000_000), plain, NOW).sentence).toBe(
    "$14.00 in the last 14 days, about $1.00 a day.",
  );
  expect(spendSummary(Array(14).fill(0), plain, NOW).sentence).toBe(
    "No credits were used in the last 14 days.",
  );
});

test("the URL state keeps the focus, grouping and drill-down but never a payer", () => {
  const search = parseSpendSearch({
    view: "spend",
    at: "2026-12-07T13:07Z",
    group: "person",
    who: "user:ada",
    payer: "own_key",
    range: "90d",
  });
  expect(search).toEqual({
    at: "2026-12-07T13:07Z",
    group: "person",
    filters: { person: ["user:ada"] },
  });
  expect(parseSpendSearch({ at: "yesterday", group: "provider" })).toEqual({
    group: "rootSession",
    filters: {},
  });
  const params = spendSearchParams({ ...search, group: "rootSession" });
  expect(params).toMatchObject({ view: "spend", at: "2026-12-07T13:07Z", who: "user:ada" });
  expect(params.group).toBeUndefined();
  expect(params.range).toBeUndefined();
  expect(params.payer).toBeUndefined();
});
