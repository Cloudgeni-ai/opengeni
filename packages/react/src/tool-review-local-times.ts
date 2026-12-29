import type { ToolActionReview } from "@opengeni/sdk";
import type { OpenGeniText } from "./messages/runtime";
import { formatTimeRange } from "./ui/time-format";

/** Between the parts of a line, and between a value and what it changes to. */
const PART = " · ";
const CHANGES_TO = " → ";

/**
 * Writes the exact moments a review names (`ToolActionReview.times`) in the
 * reader's own time zone, wherever its text stands as the server wrote it: a
 * whole value, a part of a line ("Ann <ann@example.com> · Mon 28 Dec 2026,
 * 09:00 (UTC)") or both sides of a change. Any other text stays as it is.
 */
export function localTimes(
  times: ToolActionReview["times"],
  t: OpenGeniText,
  timeZone?: string,
): (text: string) => string {
  if (!times?.length) return (text) => text;
  const local = new Map<string, string>();
  for (const { text, start, end, zone } of times) {
    try {
      local.set(text, formatTimeRange(start, end, { text: t, timeZone, keptIn: zone }));
    } catch {
      // A time or zone this device can't read keeps the server's own words.
    }
  }
  const write = (separator: string) => (text: string) => {
    const parts = text.split(separator);
    return parts.some((part) => local.has(part))
      ? parts.map((part) => local.get(part) ?? part).join(separator)
      : undefined;
  };
  return (text) => write(PART)(text) ?? write(CHANGES_TO)(text) ?? text;
}
