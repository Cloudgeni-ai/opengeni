import { expect, test } from "bun:test";
import {
  reviewAllDay,
  reviewInstant,
  reviewTime,
  reviewTimeZone,
  toolReviewArgumentTimes,
  toolReviewContextForViewer,
  toolReviewDetails,
  toolReviewFields,
} from "../src";
import { WINDOWS_TIME_ZONES } from "../src/windows-time-zones";

const iso = (at: number | undefined) => (at === undefined ? undefined : new Date(at).toISOString());

test("a moment reads in its own zone and always names it", () => {
  const at = Date.parse("2026-12-28T09:00:00Z");
  const hour = 3_600_000;
  expect(reviewTime(at, at + hour, "Europe/Oslo")).toEqual({
    text: "Mon 28 Dec 2026, 10:00–11:00 (Europe/Oslo)",
    start: "2026-12-28T09:00:00.000Z",
    end: "2026-12-28T10:00:00.000Z",
    zone: "Europe/Oslo",
  });
  expect(reviewTime(at)).toEqual({
    text: "Mon 28 Dec 2026, 09:00 (UTC)",
    start: "2026-12-28T09:00:00.000Z",
  });
  // Another day at the end, or none at all in between.
  expect(reviewTime(at, at + 20 * hour, "Asia/Tokyo")?.text).toBe(
    "Mon 28 Dec 2026, 18:00 – Tue 29 Dec 2026, 14:00 (Asia/Tokyo)",
  );
  expect(reviewTime(at, at)?.text).toBe("Mon 28 Dec 2026, 09:00 (UTC)");
  for (const odd of [Number.NaN, Infinity, -1, 8.64e15]) expect(reviewTime(odd)).toBeUndefined();
});

test("a local time is the right moment on both sides of a clock change", () => {
  const at = (local: string) => iso(reviewInstant(local, "Europe/Oslo"));
  expect(at("2026-03-29T01:30:00.0000000")).toBe("2026-03-29T00:30:00.000Z");
  expect(at("2026-03-29T03:30:00")).toBe("2026-03-29T01:30:00.000Z");
  expect(at("2026-10-25T00:30:00")).toBe("2026-10-24T22:30:00.000Z");
  expect(at("2026-10-25T04:00:00")).toBe("2026-10-25T03:00:00.000Z");
  // Its own offset wins over the zone.
  expect(at("2026-12-28T10:00:00-0500")).toBe("2026-12-28T15:00:00.000Z");
  for (const odd of ["2026-12-28", "tomorrow", "", null, 7, "2026-13-40T10:00:00"])
    expect(at(odd as string)).toBeUndefined();
});

test("zones are known by the names calendars use, and a made-up one is none", () => {
  expect(reviewTimeZone("W. Europe Standard Time")).toBe("Europe/Berlin");
  expect(reviewTimeZone(" Europe/Oslo ")).toBe("Europe/Oslo");
  expect(reviewTimeZone("Etc/UTC")).toBe("UTC");
  for (const odd of ["tzone://Microsoft/Custom", "+02:00", "constructor", "Mars/Base", "", null, 3])
    expect(reviewTimeZone(odd)).toBeUndefined();
  for (const zone of Object.keys(WINDOWS_TIME_ZONES)) expect(reviewTimeZone(zone)).toBeDefined();
});

test("the days of an all-day event have no zone", () => {
  expect(reviewAllDay("2026-12-28")).toBe("Mon 28 Dec 2026, all day");
  expect(reviewAllDay("2026-12-28", "2026-12-30")).toBe(
    "Mon 28 Dec 2026 – Wed 30 Dec 2026, all day",
  );
  expect(reviewAllDay("")).toBe("");
});

test("a new event's own start and end are exact moments, unless they may be whole days", () => {
  const at = (dateTime: string, timeZone?: string) => ({ dateTime, timeZone });
  const oslo = {
    start: at("2027-01-05T10:00:00", "W. Europe Standard Time"),
    end: at("2027-01-05T11:00:00", "Europe/Oslo"),
  };
  const times = toolReviewArgumentTimes({ body: oslo });
  expect(times.map((time) => [time.start, time.zone])).toEqual([
    ["2027-01-05T09:00:00.000Z", "Europe/Berlin"],
    ["2027-01-05T10:00:00.000Z", "Europe/Oslo"],
  ]);
  // Each is worded exactly as its row is.
  const rows = toolReviewFields({ body: oslo }, { kind: "api" }).fields.map((row) => row.preview);
  for (const { text } of times) expect(rows).toContain(text);
  for (const body of [
    { ...oslo, isAllDay: true },
    // Midnight to midnight may be days sent without saying so.
    { start: at("2027-01-05T00:00:00", "UTC"), end: at("2027-01-06T00:00:00", "UTC") },
    { start: at("2027-01-05T10:00:00"), end: at("2027-01-05T11:00:00", "Mars/Base") },
    { start: "2027-01-05T10:00:00" },
    [],
    undefined,
  ])
    expect(toolReviewArgumentTimes({ body })).toEqual([]);
});

test("who isn't told what an ID names keeps the ID on their card", () => {
  const context = (shared?: string) => ({
    kind: "api" as const,
    detailsOnly: ["/path/event-id"],
    affected: {
      facts: [{ label: "Event", value: "Budget", ...(shared ? { shared } : {}) }],
    },
  });
  expect(toolReviewContextForViewer(context(), false)).not.toHaveProperty("detailsOnly");
  expect(toolReviewContextForViewer(context(), true)?.detailsOnly).toEqual(["/path/event-id"]);
  expect(toolReviewContextForViewer(context("Budget"), false)?.detailsOnly).toEqual([
    "/path/event-id",
  ]);
});

test("Details names each selected email with when it came, and still gives its ID", () => {
  const page = toolReviewDetails(
    { messageIds: ["m-1", "m-2", "m-3"] },
    {
      kind: "gmail",
      selectionLabels: [
        {
          id: "m-1",
          title: "Roof offer",
          subtitle: "Kari <kari@example.test>",
          at: "2026-12-28T09:12:00.000Z",
          provenance: "provider_metadata",
        },
        { id: "m-2", title: "Old", provenance: "provider_metadata" },
      ],
    },
    "/messageIds",
    0,
  );
  const when = "Mon 28 Dec 2026, 09:12 (UTC)";
  expect(page.items.map(({ value, detail }) => [value, detail])).toEqual([
    ["Roof offer", `Kari <kari@example.test> · ${when} · m-1`],
    ["Old", "m-2"],
    ["m-3", undefined],
  ]);
  expect(page.times).toEqual([{ text: when, start: "2026-12-28T09:12:00.000Z" }]);
});
