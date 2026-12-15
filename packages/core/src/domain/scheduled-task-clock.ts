/**
 * Wall-clock arithmetic for calendar schedules (docs/scheduled-task-access.md,
 * "Missed and repeated fires"), from the runtime's own time zone database.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const WEEKDAYS = [
  "SUNDAY",
  "MONDAY",
  "TUESDAY",
  "WEDNESDAY",
  "THURSDAY",
  "FRIDAY",
  "SATURDAY",
] as const;

const MONTHS = [
  "JANUARY",
  "FEBRUARY",
  "MARCH",
  "APRIL",
  "MAY",
  "JUNE",
  "JULY",
  "AUGUST",
  "SEPTEMBER",
  "OCTOBER",
  "NOVEMBER",
  "DECEMBER",
] as const;

export type ScheduledTaskWeekday = (typeof WEEKDAYS)[number];
export type ScheduledTaskMonth = (typeof MONTHS)[number];

const formats = new Map<string, Intl.DateTimeFormat>();

function wallClockFormat(timeZone: string): Intl.DateTimeFormat {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    // Names come from requests too: keep the cache bounded.
    if (formats.size >= 512) formats.clear();
    formats.set(timeZone, format);
  }
  return format;
}

/**
 * Why a calendar schedule can't run in `timeZone`, in plain words, or null
 * when it can. Read with the same formatter the schedule is built with, which
 * throws for a name this runtime's zone data doesn't know. A known name in
 * other letter case can run: it is saved as scheduledTaskTimeZoneName writes it.
 * A fixed offset ("+01:00") is refused too: this runtime accepts it, but
 * Temporal loads zones by name (Go's time.LoadLocation), and an offset isn't one.
 */
export function scheduledTaskTimeZoneProblem(timeZone: string): string | null {
  let known: string;
  try {
    known = wallClockFormat(timeZone).resolvedOptions().timeZone;
  } catch {
    return `"${timeZone}" isn't a time zone the scheduler knows. Use a name such as Europe/Oslo.`;
  }
  if (/^[+-]/.test(known) || /^[+-]/.test(timeZone.trim())) {
    return `"${timeZone}" is a fixed offset, not a time zone the scheduler knows. Use a name such as Europe/Oslo.`;
  }
  return null;
}

/**
 * The name a calendar schedule's time zone is saved with: a known name in
 * other letter case ("europe/oslo") as the zone data writes it
 * ("Europe/Oslo"), since Temporal reads zone names exactly as written. Any
 * other name (an alias, or one the check refuses) is kept as given.
 */
export function scheduledTaskTimeZoneName(timeZone: string): string {
  let known: string;
  try {
    known = wallClockFormat(timeZone).resolvedOptions().timeZone;
  } catch {
    return timeZone;
  }
  return known.toLowerCase() === timeZone.toLowerCase() ? known : timeZone;
}

/**
 * The local wall time of an instant as milliseconds of a UTC calendar: the
 * instant 2027-03-28T01:00Z in Europe/Oslo is 03:00 local, returned as the
 * time of 2027-03-28T03:00Z. Whole seconds.
 */
function wallClockMs(instantMs: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const part of wallClockFormat(timeZone).formatToParts(new Date(instantMs))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
}

/** Minutes the zone is ahead of UTC at an instant. */
function offsetMinutes(instantMs: number, timeZone: string): number {
  const whole = Math.floor(instantMs / 1000) * 1000;
  return Math.round((wallClockMs(whole, timeZone) - whole) / MINUTE_MS);
}

/**
 * The local wall time of an instant to the minute, like `2027-10-31T02:30`.
 * On the night clocks go back, the two instants of a repeated local minute
 * have the same local time.
 */
export function scheduledTaskLocalMinute(instant: Date, timeZone: string): string {
  return new Date(wallClockMs(instant.getTime(), timeZone)).toISOString().slice(0, 16);
}

/**
 * Which occurrence of a calendar schedule a fire belongs to, as that
 * occurrence's local wall time to the minute (like `scheduledTaskLocalMinute`):
 * the fire's own local minute, except for the extra fires Temporal makes at a
 * clock change.
 *
 * Temporal fires at exactly these instants that show another local time
 * (packages/orchestrator/src/schedules/calculator.ts, from the server's
 * spec.go; the recorded oracle has them):
 *
 * - the night the clocks go back by S, an instant of an occurrence plus S,
 *   when that occurrence or the fire falls in the repeated hour: 01:30 in
 *   Europe/Oslo again at 02:30 summer time, or 02:30 at 03:30 winter time
 *   when Temporal's search starts inside the repeated hour;
 * - the night they go forward, a skipped local time read at the offset
 *   before the skip: Lord Howe's 02:15 at 02:45.
 *
 * Such a fire belongs to that occurrence (its local time at its first
 * instant, or for a time the clocks skip, the first minute after the skip),
 * so the fire claim merges it into the run that already happened. Every
 * other fire keeps its own local minute, also near a clock change: a fire of
 * the schedule's earlier time, processed after an edit moved it (09:01 to
 * 09:02), is not the edited schedule's run.
 */
export function scheduledTaskCalendarOccurrence(
  schedule: { timeZone: string; hour: number; minute: number },
  firedAt: Date,
): string {
  const timeZone = schedule.timeZone;
  const firedMs = firedAt.getTime();
  const changes = clockChanges(timeZone, firedMs - DAY_MS, firedMs + DAY_MS);
  if (changes.length > 0) {
    const scheduledMs = (schedule.hour * 60 + schedule.minute) * MINUTE_MS;
    const firedDayMs = Math.floor(wallClockMs(firedMs, timeZone) / DAY_MS) * DAY_MS;
    for (const day of [-1, 0, 1]) {
      const wallMs = firedDayMs + day * DAY_MS + scheduledMs;
      const instants = wallTimeInstantsMs(wallMs, timeZone);
      for (const change of changes) {
        const shiftMs = Math.abs(change.afterOffset - change.beforeOffset) * MINUTE_MS;
        const extra =
          change.afterOffset < change.beforeOffset
            ? // Clocks went back: an instant of the occurrence plus the shift,
              // the occurrence or the fire in the repeated hour.
              firedMs >= change.atMs - shiftMs &&
              firedMs < change.atMs + 2 * shiftMs &&
              instants.some((instantMs) => instantMs + shiftMs === firedMs)
            : // Clocks went forward: a skipped time at the offset before.
              wallMs >= change.atMs + change.beforeOffset * MINUTE_MS &&
              wallMs < change.atMs + change.afterOffset * MINUTE_MS &&
              wallMs - change.beforeOffset * MINUTE_MS === firedMs;
        if (extra) return scheduledTaskLocalMinute(new Date(instants[0]!), timeZone);
      }
    }
  }
  return scheduledTaskLocalMinute(firedAt, timeZone);
}

/**
 * The instant a calendar schedule fires next after one of its fires: its
 * local time on the next local day it runs on. A local time the clocks go
 * back over fires at its first instant; one they skip fires at the first
 * minute after the skip, as the schedule's spec says. Days between two fires
 * are not all 24 hours long: a daily schedule can fire again 22 hours later
 * where the clocks move forward by two.
 */
export function scheduledTaskNextCalendarFire(
  schedule: {
    timeZone: string;
    hour: number;
    minute: number;
    daysOfWeek?: readonly string[] | undefined;
  },
  firedAt: Date,
): Date | null {
  const scheduledMs = (schedule.hour * 60 + schedule.minute) * MINUTE_MS;
  const firedDayMs =
    Math.floor(wallClockMs(firedAt.getTime(), schedule.timeZone) / DAY_MS) * DAY_MS;
  for (let day = 1; day <= 7; day += 1) {
    const dayMs = firedDayMs + day * DAY_MS;
    const weekday = WEEKDAYS[new Date(dayMs).getUTCDay()]!;
    if (schedule.daysOfWeek && !schedule.daysOfWeek.includes(weekday)) continue;
    return new Date(wallTimeInstantMs(dayMs + scheduledMs, schedule.timeZone));
  }
  return null;
}

/**
 * The first instant a zone's clocks show a local wall time, or for a time the
 * clocks skip, the instant they moved forward.
 */
function wallTimeInstantMs(wallMs: number, timeZone: string): number {
  return wallTimeInstantsMs(wallMs, timeZone)[0]!;
}

/**
 * Every instant a zone's clocks show a local wall time, earliest first (two
 * on the night they go back over it), or for a time the clocks skip, the
 * instant they moved forward.
 */
function wallTimeInstantsMs(wallMs: number, timeZone: string): number[] {
  const offsetBefore = offsetMinutes(wallMs - DAY_MS, timeZone);
  const offsetAfter = offsetMinutes(wallMs + DAY_MS, timeZone);
  const shown = [...new Set([wallMs - offsetBefore * MINUTE_MS, wallMs - offsetAfter * MINUTE_MS])]
    .filter((instantMs) => wallClockMs(instantMs, timeZone) === wallMs)
    .sort((left, right) => left - right);
  if (shown.length > 0) return shown;
  const gap = clockGaps(
    timeZone,
    wallMs - offsetBefore * MINUTE_MS - DAY_MS,
    wallMs - offsetAfter * MINUTE_MS + DAY_MS,
  ).find((candidate) => wallMs >= candidate.startWallMs && wallMs < candidate.endWallMs);
  return [gap ? gap.endWallMs - offsetAfter * MINUTE_MS : wallMs - offsetAfter * MINUTE_MS];
}

/** A local time the clocks skip, `[start, end)`, as wall-clock milliseconds. */
type ClockGap = { startWallMs: number; endWallMs: number };

/** Every gap the clocks of a zone skip between two instants. */
function clockGaps(timeZone: string, fromMs: number, untilMs: number): ClockGap[] {
  return clockChanges(timeZone, fromMs, untilMs)
    .filter((change) => change.afterOffset > change.beforeOffset)
    .map((change) => ({
      startWallMs: change.atMs + change.beforeOffset * MINUTE_MS,
      endWallMs: change.atMs + change.afterOffset * MINUTE_MS,
    }));
}

/** A change of a zone's UTC offset: the first minute with the new offset. */
type ClockChange = { atMs: number; beforeOffset: number; afterOffset: number };

/** Every change of a zone's UTC offset between two instants. */
function clockChanges(timeZone: string, fromMs: number, untilMs: number): ClockChange[] {
  const changes: ClockChange[] = [];
  // Whole minutes throughout, so the search below always halves its range.
  let before = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS;
  const until = Math.ceil(untilMs / MINUTE_MS) * MINUTE_MS;
  let beforeOffset = offsetMinutes(before, timeZone);
  while (before < until) {
    const after = Math.min(before + DAY_MS, until);
    const afterOffset = offsetMinutes(after, timeZone);
    if (afterOffset !== beforeOffset) {
      // The first minute with the later offset: clocks moved then.
      let low = before;
      let high = after;
      while (high - low > MINUTE_MS) {
        const middle = low + Math.floor((high - low) / 2 / MINUTE_MS) * MINUTE_MS;
        if (offsetMinutes(middle, timeZone) === beforeOffset) low = middle;
        else high = middle;
      }
      const oldOffset = offsetMinutes(low, timeZone);
      const newOffset = offsetMinutes(high, timeZone);
      if (newOffset !== oldOffset) {
        changes.push({ atMs: high, beforeOffset: oldOffset, afterOffset: newOffset });
      }
    }
    before = after;
    beforeOffset = afterOffset;
  }
  return changes;
}

export type ScheduledTaskSpringForwardFire = {
  year: number;
  month: ScheduledTaskMonth;
  dayOfMonth: number;
  hour: number;
  minute: number;
};

/**
 * Where a calendar schedule runs on the days its local time does not exist:
 * the first local minute after the clocks moved forward. A schedule at 02:30
 * in Europe/Oslo runs at 03:00 on the last Sunday of March. Days the schedule
 * does not run on (`daysOfWeek`) are left out.
 */
export function scheduledTaskSpringForwardFires(
  schedule: {
    timeZone: string;
    hour: number;
    minute: number;
    daysOfWeek?: readonly string[] | undefined;
  },
  from: Date,
  until: Date,
): ScheduledTaskSpringForwardFire[] {
  const fires: ScheduledTaskSpringForwardFire[] = [];
  const scheduledMs = (schedule.hour * 60 + schedule.minute) * MINUTE_MS;
  for (const gap of clockGaps(schedule.timeZone, from.getTime(), until.getTime())) {
    // A gap can cross midnight: try its first and last local day.
    const days = new Set([
      Math.floor(gap.startWallMs / DAY_MS) * DAY_MS,
      Math.floor((gap.endWallMs - 1) / DAY_MS) * DAY_MS,
    ]);
    for (const dayMs of days) {
      const wallMs = dayMs + scheduledMs;
      if (wallMs < gap.startWallMs || wallMs >= gap.endWallMs) continue;
      const weekday = WEEKDAYS[new Date(dayMs).getUTCDay()]!;
      if (schedule.daysOfWeek && !schedule.daysOfWeek.includes(weekday)) continue;
      const end = new Date(gap.endWallMs);
      fires.push({
        year: end.getUTCFullYear(),
        month: MONTHS[end.getUTCMonth()]!,
        dayOfMonth: end.getUTCDate(),
        hour: end.getUTCHours(),
        minute: end.getUTCMinutes(),
      });
    }
  }
  return fires;
}
