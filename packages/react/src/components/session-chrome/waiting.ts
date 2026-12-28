import { useEffect, useState } from "react";
import type { OpenGeniText } from "../../messages/runtime";
import type { SessionChromeWait } from "./types";

export type SessionChromeWaitPresentation = {
  /** The agent's own short reason, or a neutral fallback for verbose notes. */
  headline: string;
  /** Next check as a clock time ("3:04 PM", with the date when not today). */
  clock: string;
  /** The deadline has passed; the wait resumes on the next check. */
  due: boolean;
  /** One sentence for the panel and the chip's hover text. */
  detail: string;
  /** Reason and detail as one sentence: the chip's accessible name and announcement. */
  label: string;
  /** Older agents put long internal notes here; shown only in the panel. */
  verboseReason: string | null;
};

/** Copy for the wait signal. Pure so the chip, panel and tests agree. */
export function sessionChromeWaitPresentation(
  t: OpenGeniText,
  wait: SessionChromeWait,
  now: number,
): SessionChromeWaitPresentation {
  const deadline = new Date(wait.deadlineAt);
  const valid = !Number.isNaN(deadline.getTime());
  const clock = valid
    ? deadline.toLocaleString(t.locale, {
        ...(deadline.toDateString() === new Date(now).toDateString()
          ? {}
          : { month: "short", day: "numeric" }),
        hour: "numeric",
        minute: "2-digit",
      })
    : "";
  const due = !valid || deadline.getTime() <= now;
  const reason = wait.reason.trim();
  // Older agents used this field for verbose internal notes. Keep those out of
  // the one-line status and show them only in the panel.
  const compact = reason.length <= 180 && !/[\n]|[0-9a-f]{8}-[0-9a-f-]{27,}/i.test(reason);
  const headline = compact && reason ? reason : t("sessionChrome.waitFallback");
  const detail = due
    ? t("sessionChrome.waitRecheckDue")
    : t("sessionChrome.waitChecksAgain", { clockTime: clock });
  return {
    headline,
    clock,
    due,
    detail,
    label: t("sessionChrome.waitLabel", { reason: headline.replace(/[.\s]+$/, ""), detail }),
    verboseReason: compact ? null : reason || null,
  };
}

/** Re-renders only when the wait's copy can change: at its deadline and at midnight. */
export function useWaitClock(deadlineAt: string | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (deadlineAt) setNow(Date.now());
  }, [deadlineAt]);
  useEffect(() => {
    if (!deadlineAt) return;
    const current = Date.now();
    const midnight = new Date(current);
    midnight.setHours(24, 0, 0, 0);
    const deadline = Date.parse(deadlineAt);
    const next =
      Number.isFinite(deadline) && deadline > current
        ? Math.min(deadline, midnight.getTime())
        : midnight.getTime();
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - current + 50, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [deadlineAt, now]);
  return now;
}
