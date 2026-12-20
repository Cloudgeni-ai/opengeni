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

const DAY_NAMES: Record<string, string> = {
  MONDAY: "Mondays",
  TUESDAY: "Tuesdays",
  WEDNESDAY: "Wednesdays",
  THURSDAY: "Thursdays",
  FRIDAY: "Fridays",
  SATURDAY: "Saturdays",
  SUNDAY: "Sundays",
};

/** "Mondays at 08:00 (Europe/Oslo)", "Every 2 hours", "Only when started". */
export function scheduleSummary(schedule: unknown): string | undefined {
  if (!schedule || typeof schedule !== "object") return undefined;
  const spec = schedule as Record<string, unknown>;
  const pad = (n: unknown) => String(n).padStart(2, "0");
  switch (spec.type) {
    case "manual":
      return "Only when started";
    case "once": {
      const at = targetMoment(typeof spec.runAt === "string" ? spec.runAt : undefined);
      return at ? `Once, ${at}` : undefined;
    }
    case "interval": {
      const seconds = Number(spec.everySeconds);
      if (!Number.isInteger(seconds) || seconds <= 0) return undefined;
      const [unit, size] =
        seconds % 86_400 === 0
          ? (["day", 86_400] as const)
          : seconds % 3_600 === 0
            ? (["hour", 3_600] as const)
            : seconds % 60 === 0
              ? (["minute", 60] as const)
              : (["second", 1] as const);
      const count = seconds / size;
      return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
    }
    case "calendar": {
      if (!Number.isInteger(spec.hour) || !Number.isInteger(spec.minute)) return undefined;
      // The saved schedule uses MONDAY. An approval card is built from the
      // raw request, and a model often writes monday. Either spelling is
      // that weekday. A name that is not a weekday is still left out.
      // The same day written twice is one day, so six days plus a repeat
      // does not read as every day.
      const seen = new Set<string>();
      const days = Array.isArray(spec.daysOfWeek)
        ? spec.daysOfWeek.flatMap((day) => {
            const name = DAY_NAMES[String(day).trim().toUpperCase()];
            if (!name || seen.has(name)) return [];
            seen.add(name);
            return [name];
          })
        : [];
      const when =
        days.length === 0 || days.length === 7
          ? "Every day"
          : days.length === 1
            ? days[0]!
            : `${days.slice(0, -1).join(", ")} and ${days.at(-1)}`;
      const zone = typeof spec.timeZone === "string" ? spec.timeZone : "UTC";
      return `${when} at ${pad(spec.hour)}:${pad(spec.minute)} (${zone})`;
    }
    default:
      return undefined;
  }
}
