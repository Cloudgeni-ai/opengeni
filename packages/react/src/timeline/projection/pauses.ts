import type { SessionEvent } from "@opengeni/sdk";
import { asRecord } from "./values";

/**
 * A span in which the session's work was paused: by Pause of the chat, of
 * an ancestor, or of the workspace. An open span (no `endedAt`) is a pause
 * still in force.
 */
export type TimelinePauseSpan = { startedAt: string; endedAt?: string };

/**
 * The host's live view of the session's Pause, from its effective control.
 * `since` is when the pause in force began, when known. `resumedAt` is when
 * the host saw the pause end, for a resume whose events have not arrived.
 */
export type TimelineLivePause = {
  paused: boolean;
  since?: string | null | undefined;
  resumedAt?: string | null | undefined;
};

/** Interruption reasons that park a turn for Resume rather than end it. */
const PAUSE_INTERRUPTION_REASONS: ReadonlySet<unknown> = new Set([
  "session_pause",
  "workspace_pause",
]);

type LivePauseBlocker = { changedAt?: string | null | undefined };

/**
 * The live pause from an effective session control; undefined when it is
 * unknown. A pause in force since several blockers took hold began with the
 * earliest of them.
 */
export function timelineLivePause(
  control:
    | {
        state: string;
        primaryBlocker?: LivePauseBlocker | null | undefined;
        blockers?: readonly LivePauseBlocker[] | null | undefined;
      }
    | null
    | undefined,
): TimelineLivePause | undefined {
  if (!control) return undefined;
  if (control.state !== "paused") return { paused: false };
  let since: string | null = null;
  for (const blocker of [control.primaryBlocker, ...(control.blockers ?? [])]) {
    const changedAt = blocker?.changedAt;
    if (changedAt && (since === null || Date.parse(changedAt) < Date.parse(since)))
      since = changedAt;
  }
  return { paused: true, since };
}

/** Events that start or end a pause span. */
const PAUSE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.control.paused",
  "session.control.resumed",
  "turn.recovery.requested",
  "session.status.changed",
  "turn.started",
]);

/**
 * When the session's work was paused, from its events and (when the host
 * knows it) its live control.
 *
 * Pause parks the running turn for Resume instead of ending it, so the turn
 * stays open. A direct Pause records `session.control.paused`; a Pause of an
 * ancestor or of the workspace reaches the chat only as the interruption
 * (`turn.recovery.requested` with a pause reason) and the parked idle status.
 * Work resumes with `session.control.resumed`, or when the turn runs again.
 * A wait that a pause held without interrupting anything has no events at
 * all, so the live control decides whether a pause is in force now, and
 * `observed` carries pauses the host saw begin and end only through it.
 */
export function timelinePauseSpans(
  events: readonly SessionEvent[],
  live?: TimelineLivePause | null,
  observed: readonly TimelinePauseSpan[] = [],
): TimelinePauseSpan[] {
  let latest: SessionEvent | undefined;
  const relevant: SessionEvent[] = [];
  for (const event of events) {
    if (!latest || event.sequence > latest.sequence) latest = event;
    if (PAUSE_EVENT_TYPES.has(event.type)) relevant.push(event);
  }
  relevant.sort((left, right) => left.sequence - right.sequence);
  const spans: TimelinePauseSpan[] = [];
  let open: TimelinePauseSpan | null = null;
  // Cancel also leaves the control paused while the turn winds down; that is
  // not a pause of the work, which is ending.
  let cancelling = false;
  for (const event of relevant) {
    const payload = asRecord(event.payload);
    if (
      (event.type === "session.control.paused" && payload.terminal === true) ||
      // A parent's Cancel reaches its sub-chats as their status alone.
      (event.type === "session.status.changed" && payload.status === "cancelled")
    ) {
      cancelling = true;
      continue;
    }
    const starts =
      event.type === "session.control.paused" ||
      (event.type === "turn.recovery.requested" &&
        PAUSE_INTERRUPTION_REASONS.has(payload.reason)) ||
      (event.type === "session.status.changed" &&
        payload.status === "idle" &&
        payload.reason === "paused_recovery_settled");
    if (starts) {
      open ??= { startedAt: event.occurredAt };
      continue;
    }
    if (
      event.type === "session.control.resumed" ||
      event.type === "turn.started" ||
      (event.type === "session.status.changed" && payload.status === "running")
    ) {
      cancelling = false;
      if (open) {
        spans.push({ startedAt: open.startedAt, endedAt: event.occurredAt });
        open = null;
      }
    }
  }
  const latestAt = latest?.occurredAt;
  if (live?.paused && !cancelling) {
    const startedAt = open?.startedAt ?? live.since ?? latestAt;
    if (startedAt) spans.push({ startedAt });
  } else if (open) {
    if (live) {
      // The host already sees the session running again; its resume events
      // are still on their way. End the pause when the host saw it end.
      const endedAt = live.resumedAt ?? latestAt ?? open.startedAt;
      spans.push({
        startedAt: open.startedAt,
        endedAt: Date.parse(endedAt) > Date.parse(open.startedAt) ? endedAt : open.startedAt,
      });
    } else {
      spans.push(open);
    }
  }
  // A pause seen only through the live control, by the host's clock; skip it
  // where the events record the same pause.
  const recorded = [...spans];
  for (const span of observed) {
    if (!span.endedAt) continue;
    const start = Date.parse(span.startedAt);
    const end = Date.parse(span.endedAt);
    const overlaps = recorded.some(
      (other) =>
        Date.parse(other.startedAt) < end &&
        (other.endedAt === undefined || Date.parse(other.endedAt) > start),
    );
    if (!overlaps) spans.push(span);
  }
  return spans;
}

/** Total length of the union of intervals, each clipped to `[from, to)`. */
export function unionLength(
  intervals: ReadonlyArray<readonly [number, number]>,
  from: number,
  to: number,
): number {
  const clipped = intervals
    .map(([start, end]) => [Math.max(start, from), Math.min(end, to)] as const)
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((left, right) => left[0] - right[0]);
  let total = 0;
  let cursor = Number.NEGATIVE_INFINITY;
  for (const [start, end] of clipped) {
    const begin = Math.max(start, cursor);
    if (end > begin) total += end - begin;
    cursor = Math.max(cursor, end);
  }
  return total;
}
