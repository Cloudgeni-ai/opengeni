const TIME = String.raw`(\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?Z?`;
const DATE = new RegExp(String.raw`^(\d{4})-(\d{2})-(\d{2})(?:[T ]${TIME})?$`, "u");
const TIME_ONLY = new RegExp(`^${TIME}$`, "u");

/** Excel counts a day that never was before this one, so earlier dates have no clear number. */
const FIRST_CLEAR_DATE = Date.UTC(1900, 2, 1);

/**
 * Reads a date, a date with a time, or a time that a cell holds in ISO form. The clock time is
 * kept as written, as a UTC date like every other cell date; a time alone is on Excel's day zero.
 * Undefined for anything else, such as a month, a duration or a time in another time zone.
 */
export function parseIsoDate(text: string): Date | undefined {
  const value = text.trim();
  // Longer than any ISO date, so not worth searching.
  if (value.length > 64) return undefined;
  const time = TIME_ONLY.exec(value);
  const [year, month, day, ...clock] = time
    ? ["1899", "12", "30", ...time.slice(1)]
    : (DATE.exec(value)?.slice(1) ?? []);
  if (year === undefined) return undefined;
  const [hours, minutes, seconds] = [clock[0], clock[1], clock[2]].map((part) => Number(part ?? 0));
  if (hours! > 23 || minutes! > 59 || seconds! > 59) return undefined;
  const midnight = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  // Date.UTC carries impossible dates over to the next month.
  if (midnight.toISOString().slice(0, 10) !== `${year}-${month}-${day}`) return undefined;
  if (!time && midnight.getTime() < FIRST_CLEAR_DATE) return undefined;
  const milliseconds = Math.round(Number(`0.${clock[3] ?? 0}`) * 1_000);
  return new Date(
    midnight.getTime() + ((hours! * 60 + minutes!) * 60 + seconds!) * 1_000 + milliseconds,
  );
}
