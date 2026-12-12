// Which recording work someone is waiting for. A meeting's transcript is
// waited for the moment the meeting ends; its live speaker scans and the
// compact copy of its audio are not. The processes each starts (ffmpeg, the
// speaker models) run at a lower CPU priority the less they are waited for,
// so on a busy machine they never slow the transcript down.

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";

const background = new AsyncLocalStorage<true>();

const NICE = existsSync("/usr/bin/nice") ? "/usr/bin/nice" : null;

/** Run `work`, and everything it starts, as work nobody is waiting for. */
export function inBackground<T>(work: () => Promise<T>): Promise<T> {
  return background.run(true, work);
}

/** Whether the current work is background work (`inBackground`). */
export function isBackground(): boolean {
  return background.getStore() === true;
}

/**
 * The niceness for a process the current work starts: the speaker models
 * run below the worker itself (so its workflow tasks and heartbeats come
 * first) and background work runs lowest of all.
 */
export function recordingNiceness(kind: "ffmpeg" | "speakers"): number {
  if (isBackground()) return 19;
  return kind === "speakers" ? 10 : 0;
}

/** The command prefix that starts a process at `recordingNiceness`. */
export function recordingPriorityPrefix(kind: "ffmpeg" | "speakers"): string[] {
  const niceness = recordingNiceness(kind);
  return NICE && niceness > 0 ? [NICE, "-n", String(niceness)] : [];
}
