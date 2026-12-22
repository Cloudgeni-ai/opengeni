import { BROWSER_WAIT_HOLD_MAX_MS } from "@opengeni/contracts";
import { hasPreservableWorkingRuntime } from "./limits";
import type { BrowserSessionReference, Runtime } from "./types";

/** A browser nobody is using that its next request can bring back: no
 * request, live view, recording, recovery or recent unanswered JavaScript
 * dialog in progress (an agent waiting on a dialog is still using the
 * browser, and releasing it would lose the dialog). A managed browser
 * needs a stopped profile its next request can relaunch. A session in the
 * person's own Chrome needs nothing kept here: its tabs live on in Chrome, and
 * its next request continues in the tab it was using. */
export function idleReleasable(runtime: Runtime, idleBefore: number, now: number): boolean {
  const transport = runtime.options.transport.kind;
  return (
    (transport === "managed" || transport === "attached_chrome") &&
    idleSince(runtime.lastUsedAt, runtime.waitHoldUntil) <= idleBefore &&
    runtime.presence.size === 0 &&
    runtime.recording?.summary().state !== "recording" &&
    runtime.recovery === null &&
    runtime.externalAuthTail === null &&
    runtime.controller.isIdle() &&
    !awaitsDialogAnswer(runtime, now) &&
    (transport === "attached_chrome"
      ? runtime.lifecycle === "active" && runtime.driver.isTerminal?.() !== true
      : hasPreservableWorkingRuntime(runtime))
  );
}

/**
 * Until when the session using a browser keeps it past the idle release
 * time: the hold's time (a wait's deadline, or far off while the session
 * works), but never more than `BROWSER_WAIT_HOLD_MAX_MS` after the browser's
 * last use, so a long turn or repeated waits cannot keep a browser nobody
 * uses. Without a hold, never (negative infinity).
 */
export function waitHoldEnds(lastUsedAt: number, waitHoldUntil: number | null): number {
  if (waitHoldUntil === null) return Number.NEGATIVE_INFINITY;
  return Math.min(waitHoldUntil, lastUsedAt + BROWSER_WAIT_HOLD_MAX_MS);
}

/** Since when a browser counts as unused for its idle release: its last use,
 * or the end of a wait hold after it, so the turn a wait resumes gets the
 * normal idle time to use its browser again. A handed-off browser's guard
 * repeats this rule in sh (`expired` in process-lease.ts); keep them alike. */
export function idleSince(lastUsedAt: number, waitHoldUntil: number | null): number {
  return Math.max(lastUsedAt, waitHoldEnds(lastUsedAt, waitHoldUntil));
}

/** A hold sent by the control plane: keep the browser until `until`. */
export type WaitHold = { until: number };

export function nextWaitHold(current: number | null, hold: WaitHold, now: number): number | null {
  if (hold.until <= now) return current;
  return current === null ? hold.until : Math.max(current, hold.until);
}

/** Whether the browser is still receiving a download. A store that cannot be
 * read counts as busy, so an idle sweep never fails a download it cannot see. */
export async function downloadInProgress(runtime: Runtime): Promise<boolean> {
  if (!runtime.downloadStore) return false;
  try {
    const downloads = await runtime.downloadStore.list();
    return downloads.some((download) => download.status === "in_progress");
  } catch {
    return true;
  }
}

/** How long an unanswered JavaScript dialog keeps its session's browser from
 * an idle release or an agent restart. A dialog nobody answered in that time
 * is taken as forgotten (or its close was never reported); losing it then is
 * better than holding the browser, and the machine's updates, indefinitely. */
const DIALOG_HOLD_MS = 30 * 60_000;

/** Whether the session has a JavaScript dialog an agent may still answer. */
function awaitsDialogAnswer(runtime: Runtime, now: number): boolean {
  const since = runtime.driver.openDialogSince?.() ?? null;
  return since !== null && now - since < DIALOG_HOLD_MS;
}

/** A restart now loses neither admitted work nor unrecoverable session state. */
export function restartPreservesRuntime(runtime: Runtime, now: number): boolean {
  if (runtime.recovery !== null || runtime.externalAuthTail !== null) return false;
  if (!runtime.controller.isIdle()) return false;
  // A session whose driver already ended has no live state left to lose.
  if (runtime.driver.isTerminal?.()) return true;
  // A restart would lose a dialog the agent has yet to answer.
  if (awaitsDialogAnswer(runtime, now)) return false;
  // Attached Chrome lives outside this controller: its tabs and pages survive
  // our restart (only the empty tabs the session opened close, and Chrome's
  // debugger is released), and the session's next request continues in the
  // tab it was using. The agent keeps the profile's placement stable across
  // the restart only for extensions that report a live-state generation. The
  // agent's own update gate refuses older ones.
  if (runtime.options.transport.kind === "attached_chrome") return runtime.lifecycle === "active";
  return hasPreservableWorkingRuntime(runtime);
}

export function binding(runtime: Runtime): BrowserSessionReference {
  return {
    browserSessionId: runtime.options.browserSessionId,
    controllerGeneration: runtime.options.controllerGeneration,
  };
}
