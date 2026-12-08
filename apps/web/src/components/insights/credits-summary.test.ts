import { expect, test } from "bun:test";

import {
  creditsHourWords,
  creditsSearchParams,
  creditsSummary,
  creditsWindow,
  dailyCredits,
  parseCreditsSearch,
  usualDay,
} from "./credits-summary";

const NOW = new Date("2026-12-07T15:30:00Z");
const spendDays = (window: ReturnType<typeof creditsWindow>, values: number[]) =>
  window.days
    .map((day, index) => ({ day, spendMicros: values[index] ?? 0, nonModelMicros: 0 }))
    .filter((day) => day.spendMicros > 0);

test("the window is 14 UTC days ending today, or a week after an older spike", () => {
  const plain = creditsWindow(undefined, NOW);
  expect(plain).toMatchObject({ from: "2026-11-24", to: "2026-12-07", focus: null, hour: null });
  expect(plain.days).toHaveLength(14);
  // The spike is the detector's hour up to and including the notice; the
  // dashboard link gets the whole minutes that cover it.
  expect(creditsWindow("2026-12-07T13:07:15Z", NOW)).toMatchObject({
    from: "2026-11-24",
    to: "2026-12-07",
    focus: "2026-12-07",
    hour: {
      start: "2026-12-07T12:07:15.000Z",
      end: "2026-12-07T13:07:15.001Z",
      at: "2026-12-07T13:07:15.000Z",
      minutes: { start: "2026-12-07T12:07Z", end: "2026-12-07T13:08Z" },
    },
  });
  // A spike two weeks ago sits mid-chart, with the week after it.
  expect(creditsWindow("2026-11-20T23:59Z", NOW)).toMatchObject({
    from: "2026-11-13",
    to: "2026-11-26",
    focus: "2026-11-20",
  });
  // A notice just after midnight is about the day before, where most of its hour was.
  expect(creditsWindow("2026-12-07T00:20:00Z", NOW)).toMatchObject({
    focus: "2026-12-06",
    hour: { start: "2026-12-06T23:20:00.000Z", end: "2026-12-07T00:20:00.001Z" },
  });
  // A viewer's clock a little behind the server keeps the hour; the far future and past don't.
  expect(creditsWindow("2026-12-07T15:32:00Z", NOW).hour?.at).toBe("2026-12-07T15:32:00.000Z");
  expect(creditsWindow("2026-12-08T00:00Z", NOW)).toMatchObject({ focus: null, hour: null });
  expect(creditsWindow("2024-01-01T00:00Z", NOW).focus).toBeNull();
});

test("daily credits fill days without spend with zero", () => {
  const window = creditsWindow(undefined, NOW);
  const values = dailyCredits(
    {
      days: [
        { day: "2026-12-06", spendMicros: 2_000_000, nonModelMicros: 0 },
        { day: "2026-12-07", spendMicros: 5, nonModelMicros: 5 },
      ],
    },
    window.days,
  );
  expect(values.slice(-3)).toEqual([0, 2_000_000, 5]);
  expect(values.reduce((sum, value) => sum + value, 0)).toBe(2_000_005);
});

test("a usual day is the median of whole days before the spike, from the first day with spend", () => {
  const window = creditsWindow("2026-12-05T10:00:00Z", NOW);
  // Nothing before Nov 25, a spike on Dec 5, and busy days after it.
  const values = window.days.map((day) => {
    if (day < "2026-11-25") return 0;
    if (day === "2026-12-05") return 90_000_000;
    if (day > "2026-12-05") return 50_000_000;
    return day === "2026-11-30" ? 9_000_000 : 2_000_000;
  });
  expect(usualDay(values, window, NOW)).toBe(2_000_000);
  // Without a spike the unfinished day doesn't count.
  const plain = creditsWindow(undefined, NOW);
  expect(usualDay([...Array(13).fill(1_000_000), 40_000_000], plain, NOW)).toBe(1_000_000);
  expect(usualDay([...Array(12).fill(0), 3_000_000, 5_000_000], plain, NOW)).toBe(3_000_000);
  expect(usualDay(Array(14).fill(0), plain, NOW)).toBe(0);
});

test("the summary states the noticed hour against a usual day, in the notice's unit", () => {
  const window = creditsWindow("2026-12-07T13:07:15Z", NOW);
  const when = creditsHourWords(window.hour!, NOW);
  expect(when).toBe(
    `in the hour to ${new Date("2026-12-07T13:07:15Z").toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`,
  );
  const days = spendDays(window, [...Array(13).fill(2_000_000), 31_200_000]);
  const hour = (spendMicros: number) => ({
    start: "2026-12-07T12:07:15.000Z",
    end: "2026-12-07T13:07:15.000Z",
    spendMicros,
    nonModelMicros: 0,
  });
  const summary = creditsSummary({ days, hour: hour(26_100_000) }, window, NOW);
  expect(summary.usual).toBe(2_000_000);
  expect(summary.sentence).toBe(`$26.10 ${when}, more than a usual day ($2.00).`);
  expect(creditsSummary({ days, hour: hour(1_000_000) }, window, NOW).sentence).toBe(
    `$1.00 ${when}.`,
  );
  expect(creditsSummary({ days, hour: hour(0) }, window, NOW).sentence).toBe(
    `No credits were used ${when}.`,
  );
  expect(
    creditsSummary(
      { days: spendDays(window, [...Array(13).fill(0), 4_000_000]), hour: hour(4_000_000) },
      window,
      NOW,
    ).sentence,
  ).toBe(`$4.00 ${when}.`);
  // Another day names its date.
  const older = creditsWindow("2026-11-20T10:00:00Z", NOW);
  expect(creditsHourWords(older.hour!, NOW)).toMatch(/^in the hour to .+ on Nov 20$/);
  const plain = creditsWindow(undefined, NOW);
  expect(
    creditsSummary({ days: spendDays(plain, Array(14).fill(1_000_000)), hour: null }, plain, NOW)
      .sentence,
  ).toBe("$14.00 in the last 14 days, about $1.00 on a usual day.");
  expect(creditsSummary({ days: [], hour: null }, plain, NOW).sentence).toBe(
    "No credits were used in the last 14 days.",
  );
});

test("the URL state keeps the moment, grouping and drill-down but never a payer", () => {
  const search = parseCreditsSearch({
    view: "credits",
    at: "2026-12-07T13:07:15Z",
    group: "person",
    who: "user:ada",
    payer: "own_key",
    range: "90d",
  });
  expect(search).toEqual({
    at: "2026-12-07T13:07:15Z",
    group: "person",
    filters: { person: ["user:ada"] },
  });
  // Links carry milliseconds; older ones whole seconds or minutes.
  expect(parseCreditsSearch({ at: "2026-12-07T13:07:15.508Z" }).at).toBe(
    "2026-12-07T13:07:15.508Z",
  );
  // Older links carry whole minutes.
  expect(parseCreditsSearch({ at: "2026-12-07T13:07Z" }).at).toBe("2026-12-07T13:07Z");
  expect(parseCreditsSearch({ at: "yesterday", group: "provider" })).toEqual({
    group: "rootSession",
    filters: {},
  });
  const params = creditsSearchParams({ ...search, group: "rootSession" });
  expect(params).toMatchObject({ view: "credits", at: "2026-12-07T13:07:15Z", who: "user:ada" });
  expect(params.group).toBeUndefined();
  expect(params.range).toBeUndefined();
  expect(params.payer).toBeUndefined();
});
