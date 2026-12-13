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
    formats.set(timeZone, format);
  }
  return format;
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
 * normally the fire's own local minute.
 *
 * Temporal also fires around a clock change at instants that are not the
 * schedule's local time: 01:30 in Europe/Oslo fires again at 02:30 summer
 * time on the night clocks go back, and a skipped time can fire both at the
 * first minute after the skip and later. Such a fire belongs to the
 * schedule's nearest occurrence (its local time at its first instant, or for
 * a time the clocks skip, the first minute after the skip), so the fire claim
 * merges it into the run that already happened. Only a fire within a day of
 * a clock change, and no further from an instant the occurrence's local time
 * is shown (or from the first minute after its skip) than the clocks moved,
 * is such a fire. Any other fire keeps its own local minute: a fire of the
 * schedule's earlier time, processed after an edit moved it (09:00 to
 * 15:00), is not the edited schedule's run.
 */
export function scheduledTaskCalendarOccurrence(
  schedule: { timeZone: string; hour: number; minute: number },
  firedAt: Date,
): string {
  const own = scheduledTaskLocalMinute(firedAt, schedule.timeZone);
  const firedMs = firedAt.getTime();
  const shiftMs = clockShiftNearMinutes(firedMs, schedule.timeZone) * MINUTE_MS;
  if (shiftMs === 0) return own;
  const scheduledMs = (schedule.hour * 60 + schedule.minute) * MINUTE_MS;
  const firedDayMs = Math.floor(wallClockMs(firedMs, schedule.timeZone) / DAY_MS) * DAY_MS;
  let occurrenceMs = firedMs;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const day of [-1, 0, 1]) {
    const instants = wallTimeInstantsMs(firedDayMs + day * DAY_MS + scheduledMs, schedule.timeZone);
    for (const instantMs of instants) {
      const distance = Math.abs(instantMs - firedMs);
      if (distance < nearestDistance) {
        occurrenceMs = instants[0]!;
        nearestDistance = distance;
      }
    }
  }
  if (nearestDistance > shiftMs) return own;
  return scheduledTaskLocalMinute(new Date(occurrenceMs), schedule.timeZone);
}

/**
 * How far, in minutes, a zone's clocks move within a day either side of an
 * instant: 0 away from a clock change, 60 around most daylight saving changes.
 */
function clockShiftNearMinutes(instantMs: number, timeZone: string): number {
  const offsets = [instantMs - DAY_MS, instantMs, instantMs + DAY_MS].map((atMs) =>
    offsetMinutes(atMs, timeZone),
  );
  return Math.max(...offsets) - Math.min(...offsets);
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
  const gaps: ClockGap[] = [];
  // Whole minutes throughout, so the search below always halves its range.
  let before = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS;
  const until = Math.ceil(untilMs / MINUTE_MS) * MINUTE_MS;
  let beforeOffset = offsetMinutes(before, timeZone);
  while (before < until) {
    const after = Math.min(before + DAY_MS, until);
    const afterOffset = offsetMinutes(after, timeZone);
    if (afterOffset > beforeOffset) {
      // The first minute with the later offset: clocks moved forward then.
      let low = before;
      let high = after;
      while (high - low > MINUTE_MS) {
        const middle = low + Math.floor((high - low) / 2 / MINUTE_MS) * MINUTE_MS;
        if (offsetMinutes(middle, timeZone) === beforeOffset) low = middle;
        else high = middle;
      }
      const oldOffset = offsetMinutes(low, timeZone);
      const newOffset = offsetMinutes(high, timeZone);
      if (newOffset > oldOffset) {
        gaps.push({
          startWallMs: high + oldOffset * MINUTE_MS,
          endWallMs: high + newOffset * MINUTE_MS,
        });
      }
    }
    before = after;
    beforeOffset = afterOffset;
  }
  return gaps;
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
