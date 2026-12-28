import {
  BROWSER_ACTION_NAVIGATION_SETTLE_MS,
  BROWSER_ACTION_REQUEST_SETTLE_MS,
  BROWSER_ANIMATION_SETTLE_MS,
} from "@opengeni/contracts";
import type { ActionSettleBaseline, TargetState } from "./types";

// Typical exit animations take 100-300 ms. Longer finite animations are
// waited for only this long, so a slow transition cannot stall every action.
// Action request deadlines count these settle limits (BROWSER_ACTION_SETTLE_MAX_MS).
export const ANIMATION_SETTLE_LIMIT_MS = BROWSER_ANIMATION_SETTLE_MS;

// Requests an action starts usually answer in well under a second; a request
// that stays open (a stream, a stalled server) must not hold the result back.
export const ACTION_REQUEST_SETTLE_LIMIT_MS = BROWSER_ACTION_REQUEST_SETTLE_MS;

// A navigation an action starts (a form post, a followed link) is waited for
// this long to show its new document; a server slower than this leaves the
// result on the page as it is, still loading.
export const ACTION_NAVIGATION_SETTLE_LIMIT_MS = BROWSER_ACTION_NAVIGATION_SETTLE_MS;

export const ACTION_REQUEST_POLL_MS = 20;

// Input after which a page handler commonly starts a request: a click or
// key that submits, a choice, a chosen file, a click at a point, typed keys
// (a code box that submits after its last digit).
export const LATE_REQUEST_ACTIONS: ReadonlySet<string> = new Set([
  "click",
  "double_click",
  "press",
  "type",
  "select",
  "check",
  "upload",
  "pointer",
]);

/** What an action's settle had seen, to tell later requests apart. */
export function settleBaseline(state: TargetState): ActionSettleBaseline {
  return {
    open: new Set(state.inflightRequests),
    activity: state.networkActivitySequence,
    navigation: state.navigationSequence,
  };
}

/** Resolves after the next frame and the task after it, or within 50 ms when
 * the page does not animate. A hidden tab neither draws frames nor runs short
 * timers promptly, so there two message-channel tasks stand in for them. */
export const LATE_REQUEST_FRAME_EXPRESSION = `new Promise((resolve) => {
  const done = () => resolve(true);
  if (document.visibilityState === "hidden") {
    const channel = new MessageChannel();
    let turns = 0;
    channel.port1.onmessage = () => (++turns >= 2 ? done() : channel.port2.postMessage(0));
    channel.port2.postMessage(0);
    return;
  }
  setTimeout(done, 50);
  requestAnimationFrame(() => setTimeout(done, 0));
})`;

// The response handler runs after the network layer reports the load finished.
export const ACTION_RESPONSE_APPLY_MS = 50;

/** Resolves once a page's start-up code has run: its scripts and
 * DOMContentLoaded handlers, and, when the page has finished loading, its load
 * and pageshow handlers, each followed by the zero-delay timers they set. A
 * page still loading subresources resolves without waiting for its load. */
export const PAGE_STARTUP_SETTLED_EXPRESSION = `new Promise((resolve) => {
  const after = (next) => setTimeout(next, 0);
  const settle = () =>
    after(() => (document.readyState === "complete" ? after(resolve) : resolve()));
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", settle, { once: true });
  else settle();
})`;

// Waits until no finite animation is running, then lets animationend
// handlers commit their DOM removal (which can chain another animation).
export const SETTLE_FINITE_ANIMATIONS_EXPRESSION = `(async () => {
  const deadline = performance.now() + ${ANIMATION_SETTLE_LIMIT_MS};
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  const remaining = () => deadline - performance.now();
  const running = () =>
    document.getAnimations().filter((animation) => {
      if (animation.playState !== "running") return false;
      const end = animation.effect?.getComputedTiming().endTime;
      return typeof end === "number" && Number.isFinite(end);
    });
  // Hidden documents do not advance animations, so there is nothing to wait for.
  if (document.visibilityState === "hidden") return true;
  let pending = running();
  if (pending.length === 0) return true;
  while (pending.length > 0) {
    if (remaining() <= 0) return false;
    await Promise.race([
      Promise.allSettled(pending.map((animation) => animation.finished)),
      pause(remaining()),
    ]);
    await Promise.race([
      new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))),
      pause(Math.min(50, remaining())),
    ]);
    pending = running();
  }
  return true;
})()`;
