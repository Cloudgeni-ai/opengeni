import type { ScheduledTaskScheduleSpec } from "@opengeni/contracts";

/**
 * Temporal Schedule time computation, ported for the Postgres orchestrator's
 * `next_fire_at` tick (docs/postgres-orchestrator.md §2.4).
 *
 * Opengeni creates exactly the Temporal ScheduleSpec built by
 * `temporalScheduleSpec` in apps/api: a calendar (one hour, one minute,
 * second 0, optional days of week, a time zone), an interval (every N
 * seconds, phase = startAt mod every, optional startAt/endAt) or a single
 * UTC calendar for `once`. This module reproduces what the Temporal server
 * (service/worker/scheduler spec.go and calendar.go, 1.28 and 1.31 are
 * identical here) computes for those specs, including its daylight saving
 * behaviour:
 *
 * - all times are whole seconds; `after` is truncated to its second and the
 *   next match is strictly later;
 * - a wall time inside a spring-forward gap does not exist and is skipped;
 * - a wall time inside a fall-back repeated hour resolves the way Go's
 *   `time.Date` resolves it, and the second copy of the repeated hour is
 *   also visited when the search enters that hour from the hour before it,
 *   exactly as `compiledCalendar.next` does (`dstoffset`);
 * - interval and phase are truncated to whole seconds (a startAt with
 *   milliseconds keeps only its second within the period);
 * - startAt filters by moving the search to one second before it, endAt by
 *   refusing a match strictly after it; nothing past year 2100 matches;
 * - no jitter (Opengeni never sets one).
 *
 * Opengeni calendar schedules (not run-once ones) fire across clock changes
 * as docs/scheduled-task-access.md, "Missed and repeated fires", says, from
 * each local day's own wall time rather than by Temporal's literal search:
 *
 * - a local time the clocks skip fires at the instant they moved forward, on
 *   the days the schedule runs: the spring-forward entries the API writes
 *   into the Temporal spec (Temporal alone skips the day, and fires Lord
 *   Howe's 02:15 at 02:45);
 * - a repeated local time fires where Go's `time.Date` puts it and at its
 *   later copy, as Temporal does (both 01:30s in New York, the second 02:30
 *   in Oslo); the fire claim merges a second copy into the first. Temporal's
 *   extra pass can also fire a time that shows another local time (Oslo's
 *   01:30 again at 02:30 summer time, or 02:30 at 03:30 when its search
 *   starts inside the repeated hour); those are not fires here.
 *
 * So every fire is one the Temporal Schedule makes, the answer does not
 * depend on where the search starts, and a handover between the two never
 * loses a day.
 */

const MAX_CALENDAR_YEAR = 2100;
const HOUR_SECONDS = 3_600;
/** ListScheduleMatchingTimes answers at most this many times. */
const SCHEDULE_MATCHING_TIMES_LIMIT = 1_000;

const DAY_OF_WEEK: Record<string, number> = {
  SUNDAY: 0,
  MONDAY: 1,
  TUESDAY: 2,
  WEDNESDAY: 3,
  THURSDAY: 4,
  FRIDAY: 5,
  SATURDAY: 6,
};

/** One Temporal structured calendar with single values or "every" (null). */
export type CompiledCalendar = {
  timeZone: string;
  year: number | null;
  month: number | null;
  dayOfMonth: number | null;
  /** Days of week, Sunday = 0. Null matches every day. */
  daysOfWeek: ReadonlySet<number> | null;
  hour: number;
  minute: number;
  second: number;
  /**
   * An Opengeni calendar schedule, fired from each local day's wall time
   * across clock changes (see the module comment). False for the UTC
   * calendar of a run-once schedule, matched exactly as Temporal does.
   */
  clockChanges: boolean;
};

export type CompiledInterval = { everySeconds: number; phaseSeconds: number };

/** The Temporal ScheduleSpec Opengeni sends, in a computable form. */
export type CompiledScheduleSpec = {
  calendars: CompiledCalendar[];
  intervals: CompiledInterval[];
  startAtMs: number | null;
  endAtMs: number | null;
};

/**
 * A task's schedule can't be computed as saved (for example a time zone this
 * runtime's zone data doesn't know), so writing it again fails the same way
 * until the schedule changes.
 */
export class ScheduledTaskScheduleSpecInvalidError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ScheduledTaskScheduleSpecInvalidError";
  }
}

/** Throws ScheduledTaskScheduleSpecInvalidError when `schedule` can't be computed. */
export function requireComputableSchedule(
  schedule: ScheduledTaskScheduleSpec,
  nowMs: number,
): void {
  try {
    const spec = compileScheduledTaskSpec(schedule);
    if (spec) nextScheduleTimeMs(spec, nowMs);
  } catch (error) {
    throw new ScheduledTaskScheduleSpecInvalidError(error);
  }
}

/**
 * Compile an Opengeni schedule exactly as `temporalScheduleSpec` turns it into
 * a Temporal ScheduleSpec. `manual` has no spec and returns null.
 */
export function compileScheduledTaskSpec(
  schedule: ScheduledTaskScheduleSpec,
): CompiledScheduleSpec | null {
  if (schedule.type === "manual") return null;
  if (schedule.type === "interval") {
    const everySeconds = Math.max(1, Math.trunc(schedule.everySeconds));
    const startAtMs = schedule.startAt ? Date.parse(schedule.startAt) : null;
    // temporalIntervalSpec: offset = startAt (ms) mod every (ms), sent in ms;
    // the server keeps whole seconds of it.
    let phaseSeconds = 0;
    if (startAtMs !== null) {
      const everyMs = BigInt(schedule.everySeconds) * 1_000n;
      const offsetMs = ((BigInt(startAtMs) % everyMs) + everyMs) % everyMs;
      phaseSeconds = Number(offsetMs / 1_000n);
    }
    return {
      calendars: [],
      intervals: [{ everySeconds, phaseSeconds }],
      startAtMs,
      endAtMs: schedule.endAt ? Date.parse(schedule.endAt) : null,
    };
  }
  if (schedule.type === "calendar") {
    return {
      calendars: [
        {
          timeZone: schedule.timeZone,
          year: null,
          month: null,
          dayOfMonth: null,
          daysOfWeek: schedule.daysOfWeek
            ? new Set(schedule.daysOfWeek.map((day) => DAY_OF_WEEK[day]!))
            : null,
          hour: schedule.hour,
          minute: schedule.minute,
          second: 0,
          clockChanges: true,
        },
      ],
      intervals: [],
      startAtMs: null,
      endAtMs: null,
    };
  }
  const runAt = new Date(schedule.runAt);
  return {
    calendars: [
      {
        timeZone: "UTC",
        year: runAt.getUTCFullYear(),
        month: runAt.getUTCMonth() + 1,
        dayOfMonth: runAt.getUTCDate(),
        daysOfWeek: null,
        hour: runAt.getUTCHours(),
        minute: runAt.getUTCMinutes(),
        second: runAt.getUTCSeconds(),
        clockChanges: false,
      },
    ],
    intervals: [],
    startAtMs: null,
    endAtMs: null,
  };
}

/**
 * The first nominal time strictly after `afterMs` (Temporal's
 * `CompiledSpec.GetNextTime`), or null when the schedule has no more times.
 * Results are whole seconds.
 */
export function nextScheduleTimeMs(spec: CompiledScheduleSpec, afterMs: number): number | null {
  let after = afterMs;
  // Jump to right before the allowed range, so its first second can match.
  if (spec.startAtMs !== null) after = Math.max(after, spec.startAtMs - 1_000);
  const nominal = rawNextTimeSeconds(spec, after);
  if (nominal === null) return null;
  const nominalMs = nominal * 1_000;
  if (spec.endAtMs !== null && nominalMs > spec.endAtMs) return null;
  if (new Date(nominalMs).getUTCFullYear() > MAX_CALENDAR_YEAR) return null;
  return nominalMs;
}

/**
 * Every nominal time t with start < t <= end, in order, as the Temporal
 * scheduler visits them (`ListScheduleMatchingTimes` and processTimeRange),
 * at most `limit` of them (the server's cap is 1000).
 */
export function scheduleMatchingTimes(
  schedule: ScheduledTaskScheduleSpec,
  startMs: number,
  endMs: number,
  limit = SCHEDULE_MATCHING_TIMES_LIMIT,
): number[] {
  const spec = compileScheduledTaskSpec(schedule);
  if (!spec) return [];
  const times: number[] = [];
  let cursor = startMs;
  while (times.length < limit) {
    const next = nextScheduleTimeMs(spec, cursor);
    if (next === null || next > endMs) break;
    times.push(next);
    cursor = next;
  }
  return times;
}

/**
 * Like `nextScheduleTimeMs`, but always strictly after `afterMs`. Temporal's
 * GetNextTime can answer its own input forever where a calendar day does not
 * exist (Pacific/Apia on 2011-12-30); a scheduler must still make progress,
 * so such an answer is skipped by searching again from a later second: one
 * second later at first, then twice as far each time, at most 15 minutes
 * (Opengeni calendars match at most daily, so no later match is jumped).
 */
export function nextScheduleTimeAfterMs(
  spec: CompiledScheduleSpec,
  afterMs: number,
): number | null {
  let cursor = afterMs;
  let stepMs = 1_000;
  for (let attempt = 0; attempt < 512; attempt += 1) {
    const next = nextScheduleTimeMs(spec, cursor);
    if (next === null || next > afterMs) return next;
    cursor = Math.max(cursor, next) + stepMs;
    stepMs = Math.min(stepMs * 2, 15 * 60_000);
  }
  return null;
}

/**
 * Whether the schedulers would still start `schedule` after `afterMs`. False
 * for a manual schedule. Throws when the schedule can't be computed.
 */
export function scheduledTaskHasRunAfter(
  schedule: ScheduledTaskScheduleSpec,
  afterMs: number,
): boolean {
  const spec = compileScheduledTaskSpec(schedule);
  return spec !== null && nextScheduleTimeAfterMs(spec, afterMs) !== null;
}

/**
 * The id Temporal gives the workflow a schedule action starts: the action's
 * workflow id (the TypeScript SDK default `${scheduleId}-workflow`) plus the
 * nominal time in UTC, truncated to seconds, RFC 3339 (the scheduler's
 * AlwaysAppendTimestamp). Fire producer keys use it on both backends, so a
 * fire at a handover boundary is one run.
 */
export function scheduledActionWorkflowId(temporalScheduleId: string, nominalMs: number): string {
  return `${temporalScheduleId}-workflow-${rfc3339Seconds(nominalMs)}`;
}

function rfc3339Seconds(ms: number): string {
  return new Date(Math.floor(ms / 1_000) * 1_000).toISOString().replace(".000Z", "Z");
}

function rawNextTimeSeconds(spec: CompiledScheduleSpec, afterMs: number): number | null {
  let min: number | null = null;
  for (const calendar of spec.calendars) {
    const next = calendar.clockChanges
      ? localDayCalendarNext(calendar, afterMs)
      : calendarNext(calendar, afterMs);
    if (next !== null && (min === null || next < min)) min = next;
  }
  const ts = Math.floor(afterMs / 1_000);
  for (const interval of spec.intervals) {
    const next = intervalNext(interval, ts);
    if (min === null || next < min) min = next;
  }
  return min;
}

function intervalNext(interval: CompiledInterval, ts: number): number {
  const every = Math.max(1, interval.everySeconds);
  const phase = Math.max(0, interval.phaseSeconds);
  // Go int64 division truncates toward zero.
  return (Math.trunc((ts - phase) / every) + 1) * every + phase;
}

// --- Go `time` semantics for a named zone ------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let existing = formatters.get(timeZone);
  if (!existing) {
    existing = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      era: "short",
    });
    formatters.set(timeZone, existing);
  }
  return existing;
}

/** UTC offset (seconds east) of `timeZone` at the instant `unixSeconds`. */
function zoneOffsetSeconds(timeZone: string, unixSeconds: number): number {
  if (timeZone === "UTC" || timeZone === "Etc/UTC") return 0;
  const parts = formatter(timeZone).formatToParts(new Date(unixSeconds * 1_000));
  const field = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  let year = field("year");
  if (parts.find((part) => part.type === "era")?.value === "BC") year = 1 - year;
  const wall =
    Date.UTC(
      year,
      field("month") - 1,
      field("day"),
      field("hour"),
      field("minute"),
      field("second"),
    ) / 1_000;
  return wall - unixSeconds;
}

function wallSeconds(y: number, mo: number, d: number, h: number, m: number, s: number): number {
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  date.setUTCHours(h, m, s, 0);
  return date.getTime() / 1_000;
}

/**
 * Go's `time.Date(y, mo, d, h, m, s, 0, loc)`: the offset in effect at the
 * wall time read as UTC is tried first; if the resulting instant falls in
 * another zone period, the offset at that instant is used. A gap time maps
 * past the gap and an ambiguous time maps to the period the wall time lies in.
 */
function goDate(
  timeZone: string,
  y: number,
  mo: number,
  d: number,
  h: number,
  m: number,
  s: number,
): number {
  const wall = wallSeconds(y, mo, d, h, m, s);
  const first = zoneOffsetSeconds(timeZone, wall);
  return wall - zoneOffsetSeconds(timeZone, wall - first);
}

type Civil = { y: number; mo: number; d: number; h: number; m: number; s: number; dow: number };

/** Go's `t.In(loc)` broken into civil fields. */
function civil(timeZone: string, unixSeconds: number): Civil {
  const local = new Date((unixSeconds + zoneOffsetSeconds(timeZone, unixSeconds)) * 1_000);
  return {
    y: local.getUTCFullYear(),
    mo: local.getUTCMonth() + 1,
    d: local.getUTCDate(),
    h: local.getUTCHours(),
    m: local.getUTCMinutes(),
    s: local.getUTCSeconds(),
    dow: local.getUTCDay(),
  };
}

function daysInMonth(mo: number, y: number): number {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/**
 * The instant the clocks moved forward over a skipped local time, given
 * where Go's `time.Date` put that local time (past the skip east of UTC,
 * before it west of UTC). Searched within 25 hours either side: a skip is
 * at most a day long. Null when there is none.
 */
function clocksMovedForwardSeconds(timeZone: string, unixSeconds: number): number | null {
  let low = unixSeconds - 25 * HOUR_SECONDS;
  let high = unixSeconds + 25 * HOUR_SECONDS;
  const later = zoneOffsetSeconds(timeZone, high);
  if (later <= zoneOffsetSeconds(timeZone, low)) return null;
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (zoneOffsetSeconds(timeZone, middle) === later) high = middle;
    else low = middle;
  }
  return high;
}

/**
 * The instants a local day's wall time fires at: each instant the clocks
 * show it, from the one Go's `time.Date` picks (both copies west of UTC,
 * the later one east of it), or where they moved forward over it.
 */
function wallTimeFires(
  timeZone: string,
  y: number,
  mo: number,
  d: number,
  h: number,
  m: number,
  s: number,
): number[] {
  const wall = wallSeconds(y, mo, d, h, m, s);
  const shown = new Set<number>();
  for (const probe of [wall - 86_400, wall, wall + 86_400]) {
    const instant = wall - zoneOffsetSeconds(timeZone, probe);
    if (instant + zoneOffsetSeconds(timeZone, instant) === wall) shown.add(instant);
  }
  const picked = goDate(timeZone, y, mo, d, h, m, s);
  if (shown.size === 0) {
    const moved = clocksMovedForwardSeconds(timeZone, picked);
    return moved === null ? [] : [moved];
  }
  return [...shown].filter((instant) => instant >= picked || !shown.has(picked));
}

/**
 * Whether the zone's clocks show the local time of `atMs` twice: on the
 * night they go back, during the repeated hour (either copy).
 */
export function repeatedLocalTime(timeZone: string, atMs: number): boolean {
  const at = Math.floor(atMs / 1_000);
  const wall = at + zoneOffsetSeconds(timeZone, at);
  const shown = new Set<number>();
  for (const probe of [at - 86_400, at, at + 86_400]) {
    const instant = wall - zoneOffsetSeconds(timeZone, probe);
    if (instant + zoneOffsetSeconds(timeZone, instant) === wall) shown.add(instant);
  }
  return shown.size > 1;
}

/** An Opengeni calendar's first fire strictly after `afterMs` (see the module comment). */
function localDayCalendarNext(cc: CompiledCalendar, afterMs: number): number | null {
  const tsSeconds = Math.floor(afterMs / 1_000);
  const start = civil(cc.timeZone, tsSeconds);
  let best: number | null = null;
  let bestDay = 0;
  // From the local day before (a fire moved forward over a skip can lie on
  // the next local day) through a week and a day ahead (weekly schedules).
  for (let day = -1; day <= 8; day += 1) {
    if (best !== null && day > bestDay + 1) break;
    const date = new Date(Date.UTC(start.y, start.mo - 1, start.d + day));
    if (cc.daysOfWeek !== null && !cc.daysOfWeek.has(date.getUTCDay())) continue;
    const fires = wallTimeFires(
      cc.timeZone,
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      cc.hour,
      cc.minute,
      cc.second,
    );
    for (const instant of fires) {
      if (instant > tsSeconds && (best === null || instant < best)) {
        best = instant;
        bestDay = day;
      }
    }
  }
  return best;
}

/** `compiledCalendar.next`: the first matching second strictly after `afterMs`. */
function calendarNext(cc: CompiledCalendar, afterMs: number): number | null {
  const tz = cc.timeZone;
  const tsSeconds = Math.floor(afterMs / 1_000);
  const start = civil(tz, tsSeconds);
  let { y, mo, d, h, m, s } = start;
  let dstOffset = 0;
  if (civil(tz, tsSeconds - HOUR_SECONDS).h === h) {
    // In the second copy of a repeated hour.
    dstOffset = HOUR_SECONDS;
  }
  const matchYear = (value: number) => cc.year === null || cc.year === value;
  const matchMonth = (value: number) => cc.month === null || cc.month === value;
  const matchDay = (value: number) => cc.dayOfMonth === null || cc.dayOfMonth === value;
  const matchWeekday = (value: number) => cc.daysOfWeek === null || cc.daysOfWeek.has(value);
  // Go reads the weekday from the normalized instant `time.Date` returns.
  const weekdayOfDate = () => civil(tz, goDate(tz, y, mo, d, h, m, s)).dow;

  s += 1;
  outer: for (let guard = 0; guard < 10_000_000; guard += 1) {
    if (s >= 60) {
      m += 1;
      s = 0;
    }
    if (m >= 60) {
      const prev = goDate(tz, y, mo, d, h, 0, 0);
      h += 1;
      m = 0;
      const next = goDate(tz, y, mo, d, h, 0, 0);
      // Moving to the next hour skipped a repeated hour: try it again with an offset.
      if (dstOffset === 0 && next - prev > HOUR_SECONDS) {
        h -= 1;
        dstOffset = HOUR_SECONDS;
      } else {
        dstOffset = 0;
      }
    }
    if (h >= 24) {
      d += 1;
      h = 0;
    }
    if (d > daysInMonth(mo, y)) {
      mo += 1;
      d = 1;
    }
    if (mo > 12) {
      y += 1;
      mo = 1;
    }
    if (y > MAX_CALENDAR_YEAR) break;
    if (!matchYear(y)) {
      y += 1;
      mo = 1;
      d = 1;
      h = 0;
      m = 0;
      s = 0;
      dstOffset = 0;
      continue outer;
    }
    while (!matchMonth(mo)) {
      mo += 1;
      d = 1;
      h = 0;
      m = 0;
      s = 0;
      dstOffset = 0;
      if (mo > 12) continue outer;
    }
    while (!matchDay(d) || !matchWeekday(weekdayOfDate())) {
      d += 1;
      h = 0;
      m = 0;
      s = 0;
      dstOffset = 0;
      if (d > daysInMonth(mo, y)) continue outer;
    }
    while (cc.hour !== h) {
      h += 1;
      m = 0;
      s = 0;
      dstOffset = 0;
      if (h >= 24) continue outer;
    }
    while (cc.minute !== m) {
      m += 1;
      s = 0;
      if (m >= 60) continue outer;
    }
    while (cc.second !== s) {
      s += 1;
      if (s >= 60) continue outer;
    }
    const nextTs = goDate(tz, y, mo, d, h, m, s);
    // A wall time jumped over by a transition maps to another hour.
    if (civil(tz, nextTs).h !== h) {
      h += 1;
      m = 0;
      s = 0;
      continue outer;
    }
    return nextTs + dstOffset;
  }
  return null;
}
