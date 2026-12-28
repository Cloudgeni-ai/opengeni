/* ----------------------------------------------------------------------------
   Time labels, pure (no React): the relative, absolute, date, short and exact
   forms `RelativeTime` (`relative-time.tsx`) shows, for hosts without the DOM
   too. Every word comes from the host's message catalog (`time.*`), passed as
   `text` in the options, English when omitted.
   -------------------------------------------------------------------------- */
import {
  createOpenGeniText,
  type OpenGeniMessageKey,
  type OpenGeniText,
} from "../messages/runtime";

export type RelativeTimeFormat = "relative" | "absolute" | "date";

export type DateInput = Date | string | number;

export interface TimeFormatOptions {
  /** The clock to compare against. Defaults to the current time. */
  now?: DateInput | undefined;
  /** IANA time zone. Defaults to the viewer's. Ignored when `utc` is set. */
  timeZone?: string | undefined;
  /** Show and compute times in UTC, and say so. */
  utc?: boolean | undefined;
  /** The host's words, from `useOpenGeniText()`. English when omitted. */
  text?: OpenGeniText | undefined;
}

const ENGLISH = createOpenGeniText();

const MONTH_KEYS = [
  "time.month.jan",
  "time.month.feb",
  "time.month.mar",
  "time.month.apr",
  "time.month.may",
  "time.month.jun",
  "time.month.jul",
  "time.month.aug",
  "time.month.sep",
  "time.month.oct",
  "time.month.nov",
  "time.month.dec",
] as const satisfies readonly OpenGeniMessageKey[];

/** Keyed by the stable en-US short weekday the parts formatter returns. */
const WEEKDAY_KEYS = {
  Mon: "time.weekday.mon",
  Tue: "time.weekday.tue",
  Wed: "time.weekday.wed",
  Thu: "time.weekday.thu",
  Fri: "time.weekday.fri",
  Sat: "time.weekday.sat",
  Sun: "time.weekday.sun",
} as const satisfies Record<string, OpenGeniMessageKey>;

type WeekdayKey = (typeof WEEKDAY_KEYS)[keyof typeof WEEKDAY_KEYS];

/** Names that open a label and keep their case inside a sentence. */
const NAME_KEYS: readonly (WeekdayKey | (typeof MONTH_KEYS)[number])[] = [
  ...MONTH_KEYS,
  ...Object.values(WEEKDAY_KEYS),
];

/** Past and future phrase keys for each relative unit. */
const RELATIVE_KEYS = {
  minute: ["time.minutesAgo", "time.inMinutes"],
  hour: ["time.hoursAgo", "time.inHours"],
  day: ["time.daysAgo", "time.inDays"],
} as const satisfies Record<string, readonly [OpenGeniMessageKey, OpenGeniMessageKey]>;

/** The furthest calendar day a relative label still counts; later times show their date. */
export const RELATIVE_DAYS_LIMIT = 6;

export const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

interface WallClock {
  year: number;
  /** 1-12. */
  month: number;
  day: number;
  /** en-US short weekday ("Mon"), a lookup key rather than display text. */
  weekday: string;
  hour: number;
  minute: number;
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string | undefined): Intl.DateTimeFormat {
  const key = timeZone ?? "";
  let formatter = partsFormatters.get(key);
  if (!formatter) {
    // en-US parts are stable; display words come from the message catalog.
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      weekday: "short",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    });
    partsFormatters.set(key, formatter);
  }
  return formatter;
}

function zoneOf(options: TimeFormatOptions): string | undefined {
  return options.utc ? "UTC" : options.timeZone;
}

function textOf(options: TimeFormatOptions): OpenGeniText {
  return options.text ?? ENGLISH;
}

function wallClock(date: Date, timeZone: string | undefined): WallClock {
  const parts: Record<string, string> = {};
  for (const part of formatterFor(timeZone).formatToParts(date)) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    weekday: parts.weekday ?? "",
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
  };
}

/** Whole calendar days from `from` to `to` in one time zone (negative in the past). */
function calendarDays(from: WallClock, to: WallClock): number {
  return Math.round(
    (Date.UTC(to.year, to.month - 1, to.day) - Date.UTC(from.year, from.month - 1, from.day)) / DAY,
  );
}

export function toDate(input: DateInput): Date {
  return input instanceof Date ? input : new Date(input);
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function clockTime(wall: WallClock): string {
  return `${pad(wall.hour)}:${pad(wall.minute)}`;
}

function weekdayName(wall: WallClock, text: OpenGeniText): string {
  const keys: Readonly<Record<string, WeekdayKey | undefined>> = WEEKDAY_KEYS;
  const key = keys[wall.weekday];
  return key ? text(key) : wall.weekday;
}

function monthName(wall: WallClock, text: OpenGeniText): string {
  return text(MONTH_KEYS[wall.month - 1] ?? "time.month.jan");
}

/** The calendar parts the date templates interpolate. */
function dateParts(wall: WallClock, text: OpenGeniText) {
  return {
    weekday: weekdayName(wall, text),
    day: wall.day,
    month: monthName(wall, text),
    year: wall.year,
    time: clockTime(wall),
  };
}

/** UTC times say so: "Today, 14:00 UTC". */
function inZone(label: string, options: TimeFormatOptions, text: OpenGeniText): string {
  return options.utc ? text("time.inUtc", { label }) : label;
}

/** A readable name for a time zone: "Oslo time", "UTC". */
export function timeZoneLabel(timeZone: string | undefined, text: OpenGeniText = ENGLISH): string {
  const zone = timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!zone || zone === "UTC" || zone === "Etc/UTC") return text("time.utc");
  const city = zone.split("/").pop()?.replaceAll("_", " ");
  return city ? text("time.zoneTime", { city }) : zone;
}

/**
 * How far a time is from now, in the one unit every relative label uses: under
 * a minute is `now`; then whole minutes, then whole hours; from a day away,
 * calendar days in the viewer's time zone (1 is yesterday or tomorrow) up to
 * `RELATIVE_DAYS_LIMIT`; beyond that the label is the date. Never weeks,
 * months or years.
 */
export type RelativeTimeSpan =
  | { unit: "now" }
  | { unit: "minute" | "hour" | "day"; count: number; future: boolean }
  | { unit: "date" };

/** The unit and count a relative label shows for `input`; see `RelativeTimeSpan`. */
export function relativeTimeSpan(
  input: DateInput,
  options: Omit<TimeFormatOptions, "text"> = {},
): RelativeTimeSpan {
  const date = toDate(input);
  const now = toDate(options.now ?? Date.now());
  const elapsed = now.getTime() - date.getTime();
  const future = elapsed < 0;
  const distance = Math.abs(elapsed);

  if (distance < MINUTE) return { unit: "now" };
  if (distance < HOUR) return { unit: "minute", count: Math.floor(distance / MINUTE), future };
  if (distance < DAY) return { unit: "hour", count: Math.floor(distance / HOUR), future };

  const zone = zoneOf(options);
  // A day or more apart is at least one calendar day, even across a 25-hour day.
  const days = Math.max(1, Math.abs(calendarDays(wallClock(date, zone), wallClock(now, zone))));
  if (days <= RELATIVE_DAYS_LIMIT) return { unit: "day", count: days, future };
  return { unit: "date" };
}

/**
 * "Just now", "48 min ago", "2 hours ago", "Yesterday", "3 days ago", then the
 * date from a week away ("14 Aug", "3 Jan 2027" in another year); future
 * times read "In 5 min", "In 3 hours", "Tomorrow", "In 5 days". Sentence case
 * for standalone labels; use `inSentence` to lowercase the leading word.
 */
export function formatRelativeTime(input: DateInput, options: TimeFormatOptions = {}): string {
  const text = textOf(options);
  const span = relativeTimeSpan(input, options);
  switch (span.unit) {
    case "now":
      return text("time.justNow");
    case "date":
      return formatDate(input, options);
    case "day":
      if (span.count === 1) return text(span.future ? "time.tomorrow" : "time.yesterday");
      return text(RELATIVE_KEYS.day[span.future ? 1 : 0], { count: span.count });
    default:
      return text(RELATIVE_KEYS[span.unit][span.future ? 1 : 0], { count: span.count });
  }
}

/**
 * The one absolute format: "Mon 28 Sep, 08:00". Same-day and adjacent days
 * read "Today, 14:00", "Tomorrow, 09:00", "Yesterday, 17:30"; other years add
 * the year: "Tue 30 Mar 2027, 09:00". UTC times end in " UTC".
 */
export function formatAbsoluteTime(input: DateInput, options: TimeFormatOptions = {}): string {
  const text = textOf(options);
  const zone = zoneOf(options);
  const wall = wallClock(toDate(input), zone);
  const today = wallClock(toDate(options.now ?? Date.now()), zone);
  const offset = calendarDays(today, wall);
  const time = clockTime(wall);
  const label =
    offset === 0
      ? text("time.todayAt", { time })
      : offset === 1
        ? text("time.tomorrowAt", { time })
        : offset === -1
          ? text("time.yesterdayAt", { time })
          : wall.year === today.year
            ? text("time.dateTime", dateParts(wall, text))
            : text("time.dateTimeWithYear", dateParts(wall, text));
  return inZone(label, options, text);
}

/**
 * Lowercases the leading word of a label for use inside a sentence:
 * "Yesterday" becomes "yesterday", "Today, 14:00" becomes "today, 14:00".
 * Weekdays, months, numbers and acronyms ("PR opened", "API") keep their
 * case. Pass the same `text` the label was formatted with, so its weekday
 * and month names are recognized.
 */
export function inSentence(label: string, text: OpenGeniText = ENGLISH): string {
  const codePoint = label.codePointAt(0);
  if (codePoint === undefined) return label;
  const first = String.fromCodePoint(codePoint);
  const lower = lowerCase(first, text.locale);
  if (lower === first) return label;
  const second = label.slice(first.length).codePointAt(0);
  if (second !== undefined) {
    const next = String.fromCodePoint(second);
    if (lowerCase(next, text.locale) !== next) return label;
  }
  for (const key of NAME_KEYS) {
    if (label.startsWith(text(key))) return label;
  }
  return lower + label.slice(first.length);
}

function lowerCase(value: string, locale: string | undefined): string {
  try {
    return value.toLocaleLowerCase(locale);
  } catch {
    return value.toLowerCase();
  }
}

/** A date without the time: "14 Aug", or "31 Mar 2027" in another year. */
export function formatDate(input: DateInput, options: TimeFormatOptions = {}): string {
  const text = textOf(options);
  const zone = zoneOf(options);
  const wall = wallClock(toDate(input), zone);
  const today = wallClock(toDate(options.now ?? Date.now()), zone);
  const parts = dateParts(wall, text);
  return wall.year === today.year ? text("time.date", parts) : text("time.dateWithYear", parts);
}

/**
 * The shortest unambiguous label for an upcoming time, for a dense row: the
 * clock alone later today ("14:20"), the weekday within the coming week
 * ("Thu 09:00"), otherwise the date ("16 Oct", "3 Jan 2027"). Use
 * `formatAbsoluteTime` wherever there is room for the full label.
 */
export function formatShortTime(input: DateInput, options: TimeFormatOptions = {}): string {
  const text = textOf(options);
  const zone = zoneOf(options);
  const wall = wallClock(toDate(input), zone);
  const today = wallClock(toDate(options.now ?? Date.now()), zone);
  const offset = calendarDays(today, wall);
  if (offset === 0) return inZone(clockTime(wall), options, text);
  if (offset > 0 && offset < 7) {
    return inZone(text("time.weekdayTime", dateParts(wall, text)), options, text);
  }
  return formatDate(input, options);
}

/** The exact time for tooltips, always with the year and zone: "Wed 23 Sep 2026, 11:12 Oslo time". */
export function formatExactTime(input: DateInput, options: TimeFormatOptions = {}): string {
  const text = textOf(options);
  const zone = zoneOf(options);
  const wall = wallClock(toDate(input), zone);
  const label = options.utc ? text("time.utc") : timeZoneLabel(zone, text);
  return text("time.exact", { ...dateParts(wall, text), zone: label });
}

/**
 * An exact time, or the time from one to another, always with the year:
 * "Mon 28 Dec 2026, 10:00–11:00", "Mon 28 Dec 2026, 23:00 – Tue 29 Dec 2026,
 * 01:00". It names the viewer's zone only when a clock in `keptIn` (the zone
 * the time belongs to) shows something else then.
 */
export function formatTimeRange(
  start: DateInput,
  end: DateInput | undefined,
  { keptIn, ...options }: TimeFormatOptions & { keptIn?: string | undefined } = {},
): string {
  const text = textOf(options);
  const zone = zoneOf(options);
  const moments = [start, ...(end === undefined ? [] : [end])].map(toDate);
  const [from, to] = moments.map((moment) => wallClock(moment, zone)) as [WallClock, WallClock?];
  const day = (wall: WallClock) => text("time.dateTimeWithYear", dateParts(wall, text));
  const label =
    !to || moments[0]!.getTime() === moments[1]!.getTime()
      ? day(from)
      : calendarDays(from, to) === 0
        ? text("time.range", { start: day(from), end: clockTime(to) })
        : text("time.rangeAcrossDays", { start: day(from), end: day(to) });
  const moved =
    keptIn !== undefined &&
    moments.some((moment) => {
      const there = wallClock(moment, keptIn);
      const here = wallClock(moment, zone);
      return calendarDays(there, here) !== 0 || clockTime(there) !== clockTime(here);
    });
  return moved
    ? text("time.labelInZone", { label, zone: timeZoneLabel(zone, text) })
    : inZone(label, options, text);
}

/** "2027-01-05", "2027-01-05T10:00:00+01:00" and the "2027-01-05 10:00 (Europe/Oslo)" of a review. */
const WRITTEN_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::00(?:\.0+)?)?(?: ?(Z|UTC|[+-]\d{2}:?\d{2}))?(?: \(([^()]+)\))?)?$/i;

/** A zone as people read it ("Oslo time"); a name the calendar alone knows stays as written. */
function writtenZoneLabel(zone: string, text: OpenGeniText): string {
  if (/^(etc\/)?(z|utc)$/i.test(zone)) return text("time.utc");
  // "Etc/GMT+5" is UTC-05:00; read as "GMT+5" it would say the opposite.
  if (/^etc\//i.test(zone)) return zone;
  if (/^[+-]\d/.test(zone)) return `${text("time.utc")}${zone}`;
  if (!zone.includes("/")) return zone;
  try {
    // Throws for a zone nobody knows.
    formatterFor(zone);
    return timeZoneLabel(zone, text);
  } catch {
    return zone;
  }
}

/**
 * A date or time someone wrote for an event, readable but never converted:
 * "Tue 5 Jan 2027, 10:00 Oslo time". The clock time stays the one written. The
 * zone is the value's own, else `zone` (the event's), and none is made up when
 * neither has one. Text that isn't exactly a date or time comes back as it is.
 */
export function formatWrittenTime(
  value: string,
  zone: string | undefined,
  text: OpenGeniText = ENGLISH,
): string {
  const parsed = WRITTEN_TIME.exec(value.trim());
  if (!parsed) return value;
  const [year, month, day, hour = 0, minute = 0] = parsed.slice(1, 6).map((part) => {
    return part === undefined ? undefined : Number(part);
  }) as [number, number, number, number?, number?];
  // The written clock read as UTC, so formatting it in UTC gives it back unshifted.
  const wall = wallClock(new Date(Date.UTC(year, month - 1, day, hour, minute)), "UTC");
  const real =
    wall.year === year &&
    wall.month === month &&
    wall.day === day &&
    wall.hour === hour &&
    wall.minute === minute;
  if (!real) return value;
  const parts = dateParts(wall, text);
  if (parsed[4] === undefined) return text("time.dateWithYear", parts);
  const own = parsed[6] ?? parsed[7] ?? zone?.trim();
  return own
    ? text("time.exact", { ...parts, zone: writtenZoneLabel(own, text) })
    : text("time.dateTimeWithYear", parts);
}
