import { expect, test } from "bun:test";
import { formatWrittenTime } from "../src/ui/time-format";

test("an event's time keeps the clock and zone it was written with", () => {
  for (const [value, zone, shown] of [
    // No zone: nothing is converted and none is made up.
    ["2027-01-05T10:00", undefined, "Tue 5 Jan 2027, 10:00"],
    ["2027-01-05T10:00:00.000", " ", "Tue 5 Jan 2027, 10:00"],
    // The event's own zone, beside the time or in it.
    ["2027-01-05T10:00", "Europe/Oslo", "Tue 5 Jan 2027, 10:00 Oslo time"],
    ["2027-01-05 10:00 (America/New_York)", undefined, "Tue 5 Jan 2027, 10:00 New York time"],
    [
      "2027-01-05 10:00 (Pacific Standard Time)",
      undefined,
      "Tue 5 Jan 2027, 10:00 Pacific Standard Time",
    ],
    ["2027-01-05T10:00", "Etc/UTC", "Tue 5 Jan 2027, 10:00 UTC"],
    ["2027-01-05T10:00", "Etc/GMT+5", "Tue 5 Jan 2027, 10:00 Etc/GMT+5"],
    ["2027-01-05T10:00", "Nowhere/Oslo", "Tue 5 Jan 2027, 10:00 Nowhere/Oslo"],
    // An offset in the value says which moment it is, whatever zone is beside it.
    ["2027-01-05T10:00:00Z", undefined, "Tue 5 Jan 2027, 10:00 UTC"],
    ["2027-01-05 10:00 UTC", undefined, "Tue 5 Jan 2027, 10:00 UTC"],
    ["2027-07-05T23:30:00-05:00", "Europe/Oslo", "Mon 5 Jul 2027, 23:30 UTC-05:00"],
    // A clock time the viewer's own zone skips in spring stays as written.
    ["2027-03-28T02:30", undefined, "Sun 28 Mar 2027, 02:30"],
    // An all-day date has no time and no zone.
    ["2027-01-05", "Europe/Oslo", "5 Jan 2027"],
  ] as const)
    // The app's dates hold their parts together with no-break spaces.
    expect(formatWrittenTime(value, zone).replaceAll("\u00a0", " ")).toBe(shown);
});

test("text that isn't exactly a real date or time stays as it is", () => {
  for (const value of [
    "",
    "next Tuesday",
    "12 Nov 09:00",
    "2027-02-30",
    "2027-13-01T10:00",
    "2027-01-05T25:00",
    "2027-01-05T10:00:30",
    "2027-01-05T10:00 or later",
  ])
    expect(formatWrittenTime(value, "Europe/Oslo")).toBe(value);
});
