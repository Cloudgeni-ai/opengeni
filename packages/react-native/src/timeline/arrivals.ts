import type { TimelineItem } from "@opengeni/react/session";

/**
 * What the timeline shows, reduced to what changes when something arrives: a
 * new row, more streamed text, a step's status or output. Session events that
 * show nothing (status telemetry, bookkeeping) leave it unchanged, so they
 * don't count as something new arriving.
 */
export function timelineArrivalKey(items: readonly TimelineItem[], groupCount: number): string {
  const parts: string[] = [String(groupCount)];
  for (const item of items) {
    const fields = item as {
      text?: unknown;
      status?: unknown;
      streaming?: unknown;
      output?: unknown;
    };
    parts.push(
      `${item.kind}:${item.id}:${typeof fields.text === "string" ? fields.text.length : ""}:${
        typeof fields.status === "string" ? fields.status : ""
      }:${fields.streaming === true ? 1 : 0}:${fields.output == null ? 0 : 1}`,
    );
  }
  return parts.join("|");
}
