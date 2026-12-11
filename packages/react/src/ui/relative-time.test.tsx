import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  OpenGeniMessagesProvider,
  createOpenGeniText,
  type OpenGeniMessages,
} from "../messages/runtime";
import {
  RelativeTime,
  formatAbsoluteTime,
  formatDate,
  formatExactTime,
  formatRelativeTime,
  formatShortTime,
  inSentence,
  relativeTimeSpan,
  timeZoneLabel,
} from "./relative-time";

/** Saturday 26 September 2026, 13:48 in Oslo (CEST, UTC+2). */
const NOW = new Date("2026-09-26T11:48:00Z");
const OSLO = { now: NOW, timeZone: "Europe/Oslo" } as const;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function before(ms: number) {
  return new Date(NOW.getTime() - ms);
}

describe("formatRelativeTime", () => {
  test("uses the short past phrases the copy rules ask for", () => {
    expect(formatRelativeTime(before(20_000), OSLO)).toBe("Just now");
    expect(formatRelativeTime(before(59_999), OSLO)).toBe("Just now");
    expect(formatRelativeTime(before(MINUTE), OSLO)).toBe("1\u00a0min ago");
    expect(formatRelativeTime(before(48 * MINUTE), OSLO)).toBe("48\u00a0min ago");
    expect(formatRelativeTime(before(HOUR), OSLO)).toBe("1\u00a0hour ago");
    expect(formatRelativeTime(before(2 * HOUR + 10 * MINUTE), OSLO)).toBe("2\u00a0hours ago");
  });

  test("whole minutes up to 59, whole hours up to 23, never rounded up", () => {
    expect(formatRelativeTime(before(59 * MINUTE + 59_999), OSLO)).toBe("59\u00a0min ago");
    expect(formatRelativeTime(before(HOUR + 59 * MINUTE), OSLO)).toBe("1\u00a0hour ago");
    expect(formatRelativeTime(before(23 * HOUR + 59 * MINUTE), OSLO)).toBe("23\u00a0hours ago");
  });

  test("counts calendar days in the viewer's zone up to 6, then shows the date", () => {
    // Fri 25 Sep, 08:00 Oslo is more than 24 hours ago and on the previous day.
    expect(formatRelativeTime("2026-09-25T06:00:00Z", OSLO)).toBe("Yesterday");
    expect(formatRelativeTime("2026-09-23T09:12:00Z", OSLO)).toBe("3\u00a0days ago");
    // Sun 20 Sep, 00:05 Oslo: six calendar days back, still counted.
    expect(formatRelativeTime("2026-09-19T22:05:00Z", OSLO)).toBe("6\u00a0days ago");
    // Sat 19 Sep, 23:55 Oslo is seven calendar days back, so it is a date.
    expect(formatRelativeTime("2026-09-19T21:55:00Z", OSLO)).toBe("19\u00a0Sep");
    expect(formatRelativeTime("2026-09-18T08:15:00Z", OSLO)).toBe("18\u00a0Sep");
    // Thirteen and fifty-nine days back read as their dates, never "1 week" or "1 month".
    expect(formatRelativeTime(before(13 * DAY), OSLO)).toBe("13\u00a0Sep");
    expect(formatRelativeTime(before(59 * DAY), OSLO)).toBe("29\u00a0Jul");
  });

  test("another year adds the year", () => {
    expect(formatRelativeTime("2025-12-30T10:00:00Z", OSLO)).toBe("30\u00a0Dec 2025");
    expect(formatRelativeTime(before(400 * DAY), OSLO)).toBe("22\u00a0Aug 2025");
    expect(formatRelativeTime("2027-01-03T10:00:00Z", OSLO)).toBe("3\u00a0Jan 2027");
  });

  test("yesterday follows the viewer's midnight, not 24 hours", () => {
    // 23:50 Oslo on Fri 25 Sep, seen at 00:10 on Sat 26 Sep: 20 minutes ago.
    const lateEvening = "2026-09-25T21:50:00Z";
    const pastMidnight = { now: new Date("2026-09-25T22:10:00Z"), timeZone: "Europe/Oslo" };
    expect(formatRelativeTime(lateEvening, pastMidnight)).toBe("20\u00a0min ago");
    // The same evening seen a day and 5 minutes later, at 23:55 Oslo on Sat 26 Sep: yesterday.
    const nextNight = { now: new Date("2026-09-26T21:55:00Z"), timeZone: "Europe/Oslo" };
    expect(formatRelativeTime(lateEvening, nextNight)).toBe("Yesterday");
    // 23:00 Oslo on Thu 24 Sep, seen at 00:30 on Sat 26 Sep (25.5 hours): two calendar days.
    const lateThursday = "2026-09-24T21:00:00Z";
    const earlySaturday = { now: new Date("2026-09-25T22:30:00Z"), timeZone: "Europe/Oslo" };
    expect(formatRelativeTime(lateThursday, earlySaturday)).toBe("2\u00a0days ago");
    // In UTC the same two moments are on consecutive days.
    expect(formatRelativeTime(lateThursday, { now: earlySaturday.now, utc: true })).toBe(
      "Yesterday",
    );
  });

  test("reads future times forward", () => {
    expect(formatRelativeTime(new Date(NOW.getTime() + 14 * MINUTE), OSLO)).toBe("In 14\u00a0min");
    expect(formatRelativeTime(new Date(NOW.getTime() + 3 * HOUR), OSLO)).toBe("In 3\u00a0hours");
    expect(formatRelativeTime(new Date(NOW.getTime() + 20_000), OSLO)).toBe("Just now");
    expect(formatRelativeTime(new Date(NOW.getTime() + 59 * MINUTE + 59_999), OSLO)).toBe(
      "In 59\u00a0min",
    );
    expect(formatRelativeTime(new Date(NOW.getTime() + 23 * HOUR + 59 * MINUTE), OSLO)).toBe(
      "In 23\u00a0hours",
    );
    // Sun 27 Sep, 23:00 Oslo: more than a day away, on the next calendar day.
    expect(formatRelativeTime("2026-09-27T21:00:00Z", OSLO)).toBe("Tomorrow");
    expect(formatRelativeTime(new Date(NOW.getTime() + 5 * DAY), OSLO)).toBe("In 5\u00a0days");
    expect(formatRelativeTime(new Date(NOW.getTime() + 6 * DAY), OSLO)).toBe("In 6\u00a0days");
    // A week ahead and beyond show the date.
    expect(formatRelativeTime(new Date(NOW.getTime() + 7 * DAY), OSLO)).toBe("3\u00a0Oct");
    expect(formatRelativeTime(new Date(NOW.getTime() + 45 * DAY), OSLO)).toBe("10\u00a0Nov");
  });

  test("the calendar day follows the time zone, not UTC", () => {
    // 23:30 UTC on 24 Sep is already 25 Sep in Tokyo but still 24 Sep in New York.
    const late = "2026-09-24T23:30:00Z";
    const now = new Date("2026-09-26T10:00:00Z");
    expect(formatRelativeTime(late, { now, timeZone: "Asia/Tokyo" })).toBe("Yesterday");
    expect(formatRelativeTime(late, { now, timeZone: "America/New_York" })).toBe("2\u00a0days ago");
  });

  test("the span names the one unit every relative label uses", () => {
    expect(relativeTimeSpan(before(59_999), OSLO)).toEqual({ unit: "now" });
    expect(relativeTimeSpan(before(59 * MINUTE), OSLO)).toEqual({
      unit: "minute",
      count: 59,
      future: false,
    });
    expect(relativeTimeSpan(new Date(NOW.getTime() + 23 * HOUR), OSLO)).toEqual({
      unit: "hour",
      count: 23,
      future: true,
    });
    expect(relativeTimeSpan("2026-09-19T22:05:00Z", OSLO)).toEqual({
      unit: "day",
      count: 6,
      future: false,
    });
    expect(relativeTimeSpan("2026-09-19T21:55:00Z", OSLO)).toEqual({ unit: "date" });
  });
});

describe("formatAbsoluteTime", () => {
  test("one format: weekday, day, month and 24-hour time, never 'Sept' or seconds", () => {
    expect(formatAbsoluteTime("2026-09-28T06:00:00Z", OSLO)).toBe("Mon 28\u00a0Sep, 08:00");
    expect(formatAbsoluteTime("2026-10-01T07:00:00Z", OSLO)).toBe("Thu 1\u00a0Oct, 09:00");
  });

  test("names today, tomorrow and yesterday", () => {
    expect(formatAbsoluteTime("2026-09-26T12:00:00Z", OSLO)).toBe("Today, 14:00");
    expect(formatAbsoluteTime("2026-09-27T07:30:00Z", OSLO)).toBe("Tomorrow, 09:30");
    expect(formatAbsoluteTime("2026-09-25T15:30:00Z", OSLO)).toBe("Yesterday, 17:30");
  });

  test("adds the year only outside the current one", () => {
    expect(formatAbsoluteTime("2027-03-30T07:00:00Z", OSLO)).toBe("Tue 30\u00a0Mar 2027, 09:00");
  });

  test("the UTC variant computes and says UTC", () => {
    expect(formatAbsoluteTime("2026-09-23T09:12:00Z", { now: NOW, utc: true })).toBe(
      "Wed 23\u00a0Sep, 09:12 UTC",
    );
  });
});

describe("formatDate and formatExactTime", () => {
  test("dates drop the time and the current year", () => {
    expect(formatDate("2026-08-14T10:02:00Z", OSLO)).toBe("14\u00a0Aug");
    expect(formatDate("2027-03-31T10:00:00Z", OSLO)).toBe("31\u00a0Mar 2027");
  });

  test("the exact time always has the year and names the zone in words", () => {
    expect(formatExactTime("2026-09-23T09:12:00Z", OSLO)).toBe(
      "Wed 23\u00a0Sep 2026, 11:12 Oslo time",
    );
    expect(formatExactTime("2026-09-23T09:12:00Z", { utc: true })).toBe(
      "Wed 23\u00a0Sep 2026, 09:12 UTC",
    );
    expect(timeZoneLabel("America/Los_Angeles")).toBe("Los Angeles time");
    expect(timeZoneLabel("Etc/UTC")).toBe("UTC");
  });
});

describe("formatShortTime", () => {
  test("later today is the clock alone, this week the weekday, then the date", () => {
    expect(formatShortTime("2026-09-26T15:10:00Z", OSLO)).toBe("17:10");
    expect(formatShortTime("2026-09-27T07:00:00Z", OSLO)).toBe("Sun 09:00");
    expect(formatShortTime("2026-10-02T07:00:00Z", OSLO)).toBe("Fri 09:00");
    expect(formatShortTime("2026-10-03T07:00:00Z", OSLO)).toBe("3\u00a0Oct");
    expect(formatShortTime("2027-01-03T07:00:00Z", OSLO)).toBe("3\u00a0Jan 2027");
    expect(formatShortTime("2026-09-26T15:10:00Z", { now: NOW, utc: true })).toBe("15:10 UTC");
  });
});

describe("inSentence", () => {
  test("lowercases only the leading relative word", () => {
    expect(inSentence("Yesterday")).toBe("yesterday");
    expect(inSentence("Just now")).toBe("just now");
    expect(inSentence("In 5 days")).toBe("in 5 days");
    expect(inSentence("Today, 14:00")).toBe("today, 14:00");
    expect(inSentence("Mon 28 Sep, 08:00")).toBe("Mon 28 Sep, 08:00");
    expect(inSentence("3 days ago")).toBe("3 days ago");
  });
});

describe("RelativeTime", () => {
  test("renders a machine-readable time and a prefixed, sentence-cased label", () => {
    const html = renderToStaticMarkup(
      <RelativeTime date="2026-09-25T06:00:00Z" prefix="Updated" {...OSLO} />,
    );
    expect(html).toContain('dateTime="2026-09-25T06:00:00.000Z"');
    expect(html).toContain("Updated yesterday");
    expect(html).toContain('tabindex="0"');
  });

  test("renders nothing for an invalid date", () => {
    expect(renderToStaticMarkup(<RelativeTime date="not a date" {...OSLO} />)).toBe("");
  });

  test("without a tab stop, screen readers still get the exact time", () => {
    const html = renderToStaticMarkup(
      <RelativeTime date="2026-09-23T09:12:00Z" focusable={false} {...OSLO} />,
    );
    expect(html).not.toContain("tabindex");
    expect(html).toContain("Wed 23\u00a0Sep 2026, 11:12 Oslo time");
  });
});

/** A host's Norwegian (Bokmål) words for times. */
const NORWEGIAN: OpenGeniMessages = {
  "time.justNow": "Akkurat nå",
  "time.minutesAgo_other": "For {count} min siden",
  "time.inMinutes_other": "Om {count} min",
  "time.hoursAgo_one": "For {count} time siden",
  "time.hoursAgo_other": "For {count} timer siden",
  "time.yesterday": "I går",
  "time.tomorrow": "I morgen",
  "time.daysAgo_other": "For {count} dager siden",
  "time.inDays_other": "Om {count} dager",
  "time.todayAt": "I dag kl. {time}",
  "time.dateTime": "{weekday} {day}. {month} kl. {time}",
  "time.date": "{day}. {month}",
  "time.dateWithYear": "{day}. {month} {year}",
  "time.exact": "{weekday} {day}. {month} {year} kl. {time} ({zone})",
  "time.zoneTime": "{city}-tid",
  "time.weekday.mon": "man.",
  "time.weekday.wed": "ons.",
  "time.month.sep": "sep.",
  "time.month.mar": "mars",
};
const NB = { ...OSLO, text: createOpenGeniText({ locale: "nb", messages: NORWEGIAN }) };

describe("times in the host's language", () => {
  test("relative phrases use the catalog and its plural forms", () => {
    expect(formatRelativeTime(before(20_000), NB)).toBe("Akkurat nå");
    expect(formatRelativeTime(before(48 * MINUTE), NB)).toBe("For 48\u00a0min siden");
    expect(formatRelativeTime(before(HOUR), NB)).toBe("For 1\u00a0time siden");
    expect(formatRelativeTime(before(2 * HOUR), NB)).toBe("For 2\u00a0timer siden");
    expect(formatRelativeTime("2026-09-25T06:00:00Z", NB)).toBe("I går");
    expect(formatRelativeTime("2026-09-23T09:12:00Z", NB)).toBe("For 3\u00a0dager siden");
    expect(formatRelativeTime(new Date(NOW.getTime() + 5 * DAY), NB)).toBe("Om 5\u00a0dager");
  });

  test("absolute times, dates and the exact time use the catalog's layouts and names", () => {
    expect(formatAbsoluteTime("2026-09-26T12:00:00Z", NB)).toBe("I dag kl. 14:00");
    expect(formatAbsoluteTime("2026-09-28T06:00:00Z", NB)).toBe("man. 28. sep. kl. 08:00");
    expect(formatDate("2027-03-31T10:00:00Z", NB)).toBe("31. mars 2027");
    expect(formatExactTime("2026-09-23T09:12:00Z", NB)).toBe(
      "ons. 23. sep. 2026\u00a0kl. 11:12 (Oslo-tid)",
    );
  });

  test("keys a host leaves out stay English", () => {
    // No Norwegian "time.weekdayTime" or Sunday name was supplied.
    expect(formatShortTime("2026-09-27T07:00:00Z", NB)).toBe("Sun 09:00");
  });

  test("mid-sentence lowercasing spares the host's weekday and month names", () => {
    const german = createOpenGeniText({
      locale: "de",
      messages: {
        "time.yesterday": "Gestern",
        "time.weekday.mon": "Mo.",
        "time.month.sep": "Sept.",
      },
    });
    expect(inSentence("Gestern", german)).toBe("gestern");
    expect(inSentence("Mo. 28 Sept., 08:00", german)).toBe("Mo. 28 Sept., 08:00");
    expect(inSentence("I går", NB.text)).toBe("i går");
  });

  test("the component reads the nearest messages provider", () => {
    const html = renderToStaticMarkup(
      <OpenGeniMessagesProvider locale="nb" messages={NORWEGIAN}>
        <RelativeTime date="2026-09-25T06:00:00Z" prefix="Oppdatert" focusable={false} {...OSLO} />
      </OpenGeniMessagesProvider>,
    );
    expect(html).toContain("Oppdatert i går");
    expect(html).toContain("(Oslo-tid)");
  });
});
