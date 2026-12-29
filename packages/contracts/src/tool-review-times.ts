// How a review writes an exact moment for a reader whose time zone it doesn't
// know, and the moment itself beside it (`ToolReviewTime`). Pure: no DOM.
import type { ToolReviewTime } from "./tool-action-review";
import { WINDOWS_TIME_ZONES } from "./windows-time-zones";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

const clocks = new Map<string, Intl.DateTimeFormat>();
function clock(zone: string): Intl.DateTimeFormat {
  let known = clocks.get(zone);
  if (!known) {
    known = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    clocks.set(zone, known);
  }
  return known;
}

/** The IANA zone a provider's name stands for: "Europe/Oslo", "W. Europe Standard Time", "UTC". */
export function reviewTimeZone(name: unknown): string | undefined {
  if (typeof name !== "string" || name.length > 64) return undefined;
  const written = name.trim();
  if (/^(utc|z|gmt|etc\/utc)$/i.test(written)) return "UTC";
  const zone = Object.hasOwn(WINDOWS_TIME_ZONES, written) ? WINDOWS_TIME_ZONES[written]! : written;
  // An offset ("+02:00") isn't a zone: it says nothing about the other half of the year.
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone)) return undefined;
  try {
    clock(zone);
    return zone;
  } catch {
    return undefined;
  }
}

/** What a clock in the zone shows at the moment, as if it were UTC. */
function wallClock(at: number, zone: string): number {
  const part: Record<string, number> = {};
  for (const { type, value } of clock(zone).formatToParts(at)) part[type] = Number(value);
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
}

/**
 * The moment a provider writes as a local time ("2026-12-28T10:00:00.0000000")
 * in a zone, or with its own offset. Undefined when it isn't one.
 */
export function reviewInstant(dateTime: unknown, zone: string): number | undefined {
  const match =
    typeof dateTime === "string"
      ? /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(
          dateTime.trim(),
        )
      : null;
  if (!match) return undefined;
  const [, day, time, seconds = ":00", offset] = match;
  if (offset) {
    const colon = /^[+-]\d{4}$/.test(offset) ? `${offset.slice(0, 3)}:${offset.slice(3)}` : offset;
    const at = Date.parse(`${day}T${time}${seconds}${colon.toUpperCase()}`);
    return Number.isFinite(at) ? at : undefined;
  }
  const written = Date.parse(`${day}T${time}${seconds}Z`);
  if (!Number.isFinite(written)) return undefined;
  // The zone's offset at the moment itself, which a first guess may miss by an hour.
  let at = written - (wallClock(written, zone) - written);
  at = written - (wallClock(at, zone) - at);
  return at;
}

const date = (wall: number) => {
  const day = new Date(wall);
  return `${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]} ${day.getUTCFullYear()}`;
};

/**
 * A moment, or the time from one to another, in its own zone and always with
 * the zone's name: "Mon 28 Dec 2026, 10:00–11:00 (Europe/Oslo)". Without a
 * zone it is written in UTC. Undefined for a moment that can't be written.
 */
export function reviewTime(
  start: number,
  end?: number | undefined,
  zone?: string | undefined,
): ToolReviewTime | undefined {
  const from = new Date(start);
  const to = end === undefined ? undefined : new Date(end);
  // Years beyond four digits aren't written the way a card reads them back.
  const writes = (at: Date) => at.getTime() > 0 && at.getUTCFullYear() < 9999;
  if (!writes(from) || (to && !writes(to))) return undefined;
  const shown = zone ?? "UTC";
  const first = wallClock(start, shown);
  const last = to && wallClock(to.getTime(), shown);
  const time = (wall: number) => new Date(wall).toISOString().slice(11, 16);
  const until =
    last === undefined || end === start
      ? ""
      : date(last) === date(first)
        ? `–${time(last)}`
        : ` – ${date(last)}, ${time(last)}`;
  return {
    text: `${date(first)}, ${time(first)}${until} (${shown})`,
    start: from.toISOString(),
    ...(to ? { end: to.toISOString() } : {}),
    ...(zone ? { zone } : {}),
  };
}

/**
 * The days of an all-day event, from its first to its last (`YYYY-MM-DD`):
 * "Mon 28 Dec 2026, all day". They have no zone and no moment, so no surface
 * ever moves them.
 */
export function reviewAllDay(first: string, last: string = first): string {
  const [from, to] = [first, last].map((day) => Date.parse(`${day}T00:00:00Z`)) as [number, number];
  if (!Number.isFinite(from)) return "";
  return to > from ? `${date(from)} – ${date(to)}, all day` : `${date(from)}, all day`;
}
