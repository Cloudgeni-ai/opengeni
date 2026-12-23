import type { OpenGeniText } from "../messages/runtime";

const clockTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function clockTimeFormatter(locale: string | undefined): Intl.DateTimeFormat {
  const key = locale ?? "";
  let formatter = clockTimeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    clockTimeFormatters.set(key, formatter);
  }
  return formatter;
}

/** Local finished-at stamp for message footers: "Aug 2, 3:42 PM" / locale-equivalent. */
export function formatClockTime(t: OpenGeniText, iso: string): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) {
    return "";
  }
  return clockTimeFormatter(t.locale).format(then);
}
