import { expect, test } from "bun:test";
import type { ToolActionReview } from "@opengeni/sdk";
import { reviewTime } from "@opengeni/contracts";
import { createOpenGeniText } from "../src/messages/runtime";
import { wordedToolActionReview } from "../src/tool-action-wording";
import { localTimes } from "../src/tool-review-local-times";
import { formatTimeRange } from "../src/ui/time-format";

const t = createOpenGeniText();
/** The day and month never part at a line end; read here as an ordinary space. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll("\u00a0", " "));
const hour = 3_600_000;
const at = Date.parse("2026-12-28T09:00:00Z");
const meeting = reviewTime(at, at + hour, "Europe/Oslo")!;
const later = reviewTime(at + 2 * hour, at + 3 * hour, "Europe/Oslo")!;
const arrived = reviewTime(at)!;

const review = (more: Partial<ToolActionReview>) =>
  ({
    version: 1,
    id: "a",
    status: "pending",
    title: "Delete email",
    toolName: "me_deletemessages",
    effects: [],
    fields: [],
    approveLabel: "Approve",
    reason: "",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
    ...more,
  }) as unknown as ToolActionReview;
const row = (path: string, preview: string, more: object = {}) => ({
  path,
  label: "",
  preview,
  truncated: false,
  ...more,
});

test("a time reads in the reader's zone, named only when the event is kept in another", () => {
  const range = (timeZone: string, keptIn?: string, end = at + hour) =>
    plain(formatTimeRange(at, end, { timeZone, keptIn }));
  expect(range("Europe/Oslo", "Europe/Oslo")).toBe("Mon 28 Dec 2026, 10:00–11:00");
  // Berlin's clocks show the same, so there is nothing to tell apart.
  expect(range("Europe/Oslo", "Europe/Berlin")).toBe("Mon 28 Dec 2026, 10:00–11:00");
  expect(range("America/New_York", "Europe/Oslo")).toBe(
    "Mon 28 Dec 2026, 04:00–05:00 New York time",
  );
  expect(range("Asia/Tokyo")).toBe("Mon 28 Dec 2026, 18:00–19:00");
  expect(range("Asia/Tokyo", undefined, at + 9 * hour)).toBe(
    "Mon 28 Dec 2026, 18:00 – Tue 29 Dec 2026, 03:00",
  );
  expect(plain(formatTimeRange(at, undefined, { timeZone: "Asia/Tokyo" }))).toBe(
    "Mon 28 Dec 2026, 18:00",
  );
  // The same length across a night when the clocks go back.
  const night = Date.parse("2026-10-24T22:30:00Z");
  expect(plain(formatTimeRange(night, night + 4 * hour, { timeZone: "Europe/Oslo" }))).toBe(
    "Sun 25 Oct 2026, 00:30–03:30",
  );
});

test("a review's exact times move to the reader's zone wherever they stand, and nothing else does", () => {
  const saved = review({
    times: [meeting, later, arrived],
    fields: [
      row("/$event/when", meeting.text),
      row("/$target/0", `${meeting.text} → ${later.text}`),
      row("/note", `The meeting is ${meeting.text}`),
      row("/secret", meeting.text, { protected: true }),
      row("/day", "Mon 28 Dec 2026, all day"),
    ],
    samples: [
      {
        id: "m1",
        title: arrived.text,
        subtitle: `Ann <ann@example.com> · ${arrived.text}`,
        provenance: "provider_metadata",
      },
    ],
    changes: [
      { key: "when", label: "When", format: "value", before: meeting.text, after: later.text },
      { key: "where", label: "Where", format: "value", before: null, after: "Oslo" },
    ],
  } as Partial<ToolActionReview>);
  const before = structuredClone(saved);
  const tokyo = wordedToolActionReview(saved, t, "Asia/Tokyo");
  expect(plain(tokyo.fields.map((field) => field.preview))).toEqual([
    "Mon 28 Dec 2026, 18:00–19:00 Tokyo time",
    "Mon 28 Dec 2026, 18:00–19:00 Tokyo time → Mon 28 Dec 2026, 20:00–21:00 Tokyo time",
    `The meeting is ${meeting.text}`,
    meeting.text,
    "Mon 28 Dec 2026, all day",
  ]);
  // A subject that looks like a time is the sender's own.
  expect(plain(tokyo.samples)).toEqual([
    {
      ...saved.samples![0]!,
      subtitle: "Ann <ann@example.com> · Mon 28 Dec 2026, 18:00",
    },
  ]);
  expect(plain(tokyo.changes!.map((change) => [change.before, change.after]))).toEqual([
    ["Mon 28 Dec 2026, 18:00–19:00 Tokyo time", "Mon 28 Dec 2026, 20:00–21:00 Tokyo time"],
    [null, "Oslo"],
  ]);
  expect(saved).toEqual(before);
  // Cards word a review more than once.
  const again = wordedToolActionReview(tokyo, t, "Asia/Tokyo");
  expect(again).toBe(tokyo);
});

test("a time this device can't place keeps the server's words, zone and all", () => {
  const odd = { ...meeting, zone: "Mars/Base" };
  expect(localTimes([odd], t, "Asia/Tokyo")(odd.text)).toBe(meeting.text);
  expect(localTimes([{ ...arrived, start: "soon" }], t)(arrived.text)).toBe(arrived.text);
  expect(localTimes(undefined, t)(arrived.text)).toBe(arrived.text);
});

test("a host words the time, the zone and an email that couldn't be read", () => {
  const norwegian = createOpenGeniText({
    messages: {
      "time.month.dec": "des.",
      "time.weekday.mon": "man.",
      "time.zoneTime": "({city}-tid)",
      "toolActionReview.unreadEmail": "Fikk ikke lest denne e-posten",
      "toolActionReview.unreadInDetails": "ID-en står i Detaljer.",
    },
  });
  expect(plain(localTimes([meeting], norwegian, "America/New_York")(meeting.text))).toBe(
    "man. 28 des. 2026, 04:00–05:00 (New York-tid)",
  );
  const unread = {
    id: "m1",
    title: "Couldn't read this email",
    subtitle: "Its ID is in Details.",
    provenance: "provider_metadata" as const,
    unread: "message" as const,
  };
  expect(wordedToolActionReview(review({ samples: [unread] }), norwegian).samples).toEqual([
    { ...unread, title: "Fikk ikke lest denne e-posten", subtitle: "ID-en står i Detaljer." },
  ]);
  // Without a Details page the card doesn't send anyone there.
  const [bare] = wordedToolActionReview(
    review({ samples: [{ ...unread, unread: "conversation" }], detailsAvailable: false }),
    t,
  ).samples!;
  expect(bare!.title).toBe("Couldn't read this conversation");
  expect(bare).not.toHaveProperty("subtitle");
});
