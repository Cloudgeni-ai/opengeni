/**
 * Day-of-month fields callers send for a monthly schedule. No schedule runs on
 * a day of the month yet: neither the Temporal spec nor the Postgres
 * orchestrator reads one, so an unknown key would be dropped and the schedule
 * would run every day. A value that restricts the days is refused; one that
 * means every day (null, an empty list, "*", or all of 1 to 31 as numbers or
 * Temporal ranges) is what the schedule does anyway, so it is still accepted.
 */
export const SCHEDULE_DAY_OF_MONTH_FIELDS = ["daysOfMonth", "dayOfMonth"] as const;

/** Whether a day-of-month value means every day: no restriction at all. */
export function everyDayOfMonth(days: unknown): boolean {
  if (days === null || days === "*") return true;
  const items = Array.isArray(days) ? days : [days];
  if (items.length === 0) return true;
  const covered = new Set<number>();
  for (const item of items) {
    const range =
      typeof item === "number"
        ? { start: item, end: item, step: 1 }
        : item && typeof item === "object"
          ? (item as { start?: unknown; end?: unknown; step?: unknown })
          : null;
    const start = range?.start;
    const end = range?.end ?? start;
    // Temporal reads a step below 1 (or none) as 1.
    const step =
      range?.step === undefined || (Number.isInteger(range.step) && (range.step as number) < 1)
        ? 1
        : range.step;
    // Only a plain, in-range value can mean every day; anything else is refused.
    if (
      ![start, end, step].every(Number.isInteger) ||
      (start as number) < 1 ||
      (end as number) < (start as number) ||
      (end as number) > 31 ||
      (step as number) < 1
    )
      return false;
    for (let day = start as number; day <= (end as number); day += step as number) covered.add(day);
  }
  for (let day = 1; day <= 31; day += 1) if (!covered.has(day)) return false;
  return true;
}
