import type { ScheduledTaskScheduleSpec } from "./scheduled-tasks/schedule";

/**
 * How a record's dates and schedule read on an approval: the server's facts
 * about a target, and an update's old and new schedule, word them alike.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "14 Oct 2026", in UTC. */
export function targetDay(value: Date | string | null | undefined): string | undefined {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return undefined;
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** "14 Oct 2026, 07:41 UTC". */
export function targetMoment(value: Date | string | null | undefined): string | undefined {
  const day = targetDay(value);
  if (!day) return undefined;
  const date = new Date(value!);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${day}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

type CalendarSchedule = Extract<ScheduledTaskScheduleSpec, { type: "calendar" }>;
type Weekday = NonNullable<CalendarSchedule["daysOfWeek"]>[number];

/** Typed by the schedule contract, so a weekday added or renamed there fails here. */
const WEEKDAY_WORDS: Record<Lowercase<Weekday>, string> = {
  monday: "Mondays",
  tuesday: "Tuesdays",
  wednesday: "Wednesdays",
  thursday: "Thursdays",
  friday: "Fridays",
  saturday: "Saturdays",
  sunday: "Sundays",
};
const WEEKDAYS: ReadonlyMap<string, string> = new Map(Object.entries(WEEKDAY_WORDS));

/** An instant as the API takes one: a date and time with its UTC offset. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
/** An IANA zone name or offset; nothing that could pose as more of the sentence. */
const TIME_ZONE = /^[A-Za-z0-9_+\-/:]{1,64}$/;

const INTERVAL_UNITS = [
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
  ["second", 1],
] as const;

const whole = (value: unknown, min: number, max: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;

/** `targetMoment`, with the seconds when there are any: a schedule runs on them. */
function scheduleMoment(value: unknown): string | undefined {
  if (typeof value !== "string" || !INSTANT.test(value)) return undefined;
  const text = targetMoment(value);
  const seconds = new Date(value).getUTCSeconds();
  return seconds === 0 ? text : text?.replace(/ UTC$/, `:${String(seconds).padStart(2, "0")} UTC`);
}

/** "Mondays and Fridays"; undefined unless every entry is a weekday. */
function weekdayWords(value: unknown): string | undefined {
  if (value === undefined) return "Every day";
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const days = new Set<string>();
  for (const entry of value) {
    // Lowercased, not uppercased: uppercasing turns lookalikes such as "ſ"
    // into the letters of a real weekday.
    const day = typeof entry === "string" ? WEEKDAYS.get(entry.trim().toLowerCase()) : undefined;
    if (!day) return undefined;
    days.add(day);
  }
  if (days.size === WEEKDAYS.size) return "Every day";
  const words = [...days];
  const last = words.pop()!;
  return words.length > 0 ? `${words.join(", ")} and ${last}` : last;
}

/**
 * When a schedule runs, in words: "Mondays at 08:00 (Europe/Oslo)",
 * "Every 2 hours", "Only when started".
 *
 * A person approves by these words, and they are written from the request
 * before the API has checked it. So it is all or nothing: a schedule with a
 * part that can't be worded exactly (a day that is no weekday, an hour 99) is
 * undefined, and the caller shows the fields as they were sent. Only a
 * weekday's letter case and surrounding spaces are read past.
 */
export function scheduleSummary(schedule: unknown): string | undefined {
  if (!schedule || typeof schedule !== "object") return undefined;
  const spec = schedule as Record<string, unknown>;
  // No schedule runs on days of the month; the API refuses them.
  if ((spec.daysOfMonth ?? spec.dayOfMonth ?? null) !== null) return undefined;
  switch (spec.type) {
    case "manual":
      return "Only when started";
    case "once": {
      const at = scheduleMoment(spec.runAt);
      return at && `Once, ${at}`;
    }
    case "interval": {
      const seconds = spec.everySeconds;
      if (!whole(seconds, 1, Number.MAX_SAFE_INTEGER)) return undefined;
      const [unit, size] = INTERVAL_UNITS.find(([, length]) => seconds % length === 0)!;
      const count = seconds / size;
      let words = count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
      for (const [word, bound] of [
        ["from", spec.startAt],
        ["until", spec.endAt],
      ] as const) {
        if (bound === undefined) continue;
        const at = scheduleMoment(bound);
        if (!at) return undefined;
        words += ` ${word} ${at}`;
      }
      return words;
    }
    case "calendar": {
      const { hour, minute, timeZone = "UTC" } = spec;
      const days = weekdayWords(spec.daysOfWeek);
      if (!days || !whole(hour, 0, 23) || !whole(minute, 0, 59)) return undefined;
      if (typeof timeZone !== "string" || !TIME_ZONE.test(timeZone)) return undefined;
      const time = [hour, minute].map((part) => String(part).padStart(2, "0")).join(":");
      return `${days} at ${time} (${timeZone})`;
    }
    default:
      return undefined;
  }
}
