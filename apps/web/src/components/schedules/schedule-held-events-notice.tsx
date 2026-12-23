import { Button } from "@opengeni/react/ui/button";
import { Notice } from "@opengeni/react/ui/notice";
import type { ScheduledTask } from "@opengeni/react/app/types";

import { runTimeLabel } from "./schedule-model";

type HeldEvents = NonNullable<NonNullable<ScheduledTask["events"]>["held"]>;

/** "1 event" or "3 events". */
export function eventCountLabel(count: number): string {
  return count === 1 ? "1 event" : `${count} events`;
}

function waitingText(held: HeldEvents, paused: boolean): string {
  const one = held.waiting === 1;
  const waiting = one
    ? "It couldn't be handled within 24 hours, so it isn't tried again by itself."
    : "They couldn't be handled within 24 hours, so they aren't tried again by themselves.";
  const act = paused
    ? ` Turn the automation on to run ${one ? "it" : "them"}.`
    : held.retrying > 0
      ? ` ${held.retrying} more ${held.retrying === 1 ? "is" : "are"} still being tried.`
      : "";
  return `${waiting}${act}`;
}

/**
 * Events whose run ended before it worked on them. Some are tried again by
 * themselves for a day; the rest start only when the owner runs them.
 */
export function ScheduleHeldEventsNotice({
  held,
  paused,
  now,
  busy,
  onRun,
  onDismiss,
}: {
  held: HeldEvents;
  paused: boolean;
  now: Date;
  busy: boolean;
  /** Absent when the viewer may not run or dismiss them. */
  onRun?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}) {
  const waits = held.waiting > 0;
  const next = held.nextRetryAt === null ? null : new Date(held.nextRetryAt);
  const one = held.retrying === 1;
  return (
    <Notice
      tone={waits ? "waiting" : "muted"}
      title={
        waits
          ? `${eventCountLabel(held.waiting)} ${held.waiting === 1 ? "wasn't" : "weren't"} handled`
          : `${eventCountLabel(held.retrying)} waiting to be tried again`
      }
      className="mb-4"
      actionLayout="responsive"
      action={
        onRun || onDismiss ? (
          <span className="flex gap-2">
            {onRun ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="pointer-coarse:h-11"
                disabled={busy || paused}
                onClick={onRun}
              >
                Run now
              </Button>
            ) : null}
            {onDismiss ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="pointer-coarse:h-11"
                disabled={busy}
                onClick={onDismiss}
              >
                Dismiss
              </Button>
            ) : null}
          </span>
        ) : null
      }
    >
      {waits
        ? waitingText(held, paused)
        : `No run could work on ${one ? "it" : "them"} yet. ${
            paused
              ? `Turn the automation on to try ${one ? "it" : "them"} again.`
              : `${one ? "It's" : "They're"} tried again for 24 hours after ${one ? "it" : "they"} arrived.${
                  next && next > now ? ` Next try: ${runTimeLabel(next, now)}.` : ""
                }`
          }`}
    </Notice>
  );
}
